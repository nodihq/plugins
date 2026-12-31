package main

import (
	"context"
	"database/sql"
	"strings"
	"time"
)

const expired = problem("The cursor closed after five minutes of inactivity.")
const idle = 5 * time.Minute

type session struct {
	*call
	conn   *connection
	input  <-chan command
	sets   []*result
	loaded int
}

func (s *session) clear() {
	for _, r := range s.sets {
		r.close()
	}
	s.sets = nil
	s.loaded = 0
}
func (s *session) disconnect() {
	if s.conn != nil {
		s.conn.Close()
		s.conn = nil
	}
}
func (c *call) query() error {
	s := session{call: c, input: commands(c, c.Read)}
	defer s.disconnect()
	defer s.clear()
	for {
		select {
		case <-c.Done():
			return c.Err()
		case <-time.After(idle):
			s.disconnect()
			if err := s.send(object{"idle": true}); err != nil {
				return err
			}
		case cmd, ok := <-s.input:
			if !ok {
				return nil
			}
			if strings.TrimSpace(cmd.SQL) == "" {
				continue
			}
			s.clear()
			if s.conn != nil && s.conn.PingContext(c) != nil {
				s.disconnect()
			}
			if s.conn == nil {
				conn, err := c.p.connect(c, false)
				if err != nil {
					return err
				}
				s.conn = conn
			}
			statements := split(cmd.SQL, c.p.Kind)
			for i, stmt := range statements {
				if err := s.send(object{"statement": i + 1, "verb": stmt.verb}); err != nil {
					return err
				}
				if err := s.execute(stmt); err != nil {
					if c.Err() != nil {
						return c.Err()
					}
					if err == expired {
						s.disconnect()
					}
					if err = s.send(object{"failure": explain(err, c.p)}); err != nil {
						return err
					}
					for j := i + 1; j < len(statements); j++ {
						if err := s.send(object{"statement": j + 1, "verb": statements[j].verb, "notRun": true}); err != nil {
							return err
						}
					}
					break
				}
			}
			if err := s.send(object{"done": true}); err != nil {
				return err
			}
		}
	}
}

func (s *session) execute(stmt statement) error {
	if s.p.Kind == "clickhouse" {
		switch stmt.verb {
		case "SELECT", "WITH", "SHOW", "DESCRIBE", "DESC", "EXPLAIN":
		default:
			return problem("ClickHouse is read-only.")
		}
	}
	ctx, cancel := context.WithCancel(s)
	defer cancel()
	if s.p.Kind == "mysql" {
		defer s.p.watchMySQL(ctx, s.conn)()
	}
	if !stmt.returnsRows {
		res, err := s.conn.ExecContext(ctx, stmt.text)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil || n < 0 {
			return s.send(object{"executed": true})
		}
		return s.send(object{"affected": n})
	}
	if s.p.Kind == "sqlite" && stmt.verb == "SELECT" {
		query, err := s.sqliteSelect(stmt.text)
		if err != nil {
			return err
		}
		stmt.text = query
	}
	rows, err := s.conn.QueryContext(ctx, stmt.text)
	if err != nil {
		return err
	}
	defer rows.Close()
	for {
		r, err := s.newResult(rows, true)
		if err != nil {
			return err
		}
		s.sets = append(s.sets, r)
		if err = s.receive(ctx, cancel, r, rows); err != nil {
			return err
		}
		if !rows.NextResultSet() {
			return rows.Err()
		}
	}
}

func (s *session) receive(ctx context.Context, cancel context.CancelFunc, r *result, rows *sql.Rows) error {
	remaining := min(1000, 10000-s.loaded)
	for rows.Next() {
		if remaining == 0 {
			if err := r.mark(true); err != nil {
				return err
			}
			if err := s.send(object{"more": true, "limit": s.loaded >= 10000, "result": r.id}); err != nil {
				return err
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(idle):
				cancel()
				return expired
			case x := <-r.tail:
				r.mu.Lock()
				r.paused = false
				r.mu.Unlock()
				stop := context.AfterFunc(x.ctx, cancel)
				err := r.remaining(s.call, rows, x)
				stop()
				if err != nil {
					return err
				}
				return s.finish(r)
			case cmd, ok := <-s.input:
				if !ok {
					return context.Canceled
				}
				if cmd.Skip {
					// Keep the current session usable for later statements.
					if err := rows.Close(); err != nil {
						return err
					}
					r.mu.Lock()
					r.paused = false
					r.mu.Unlock()
					return s.send(object{"skipped": true})
				}
				if !cmd.More || s.loaded >= 10000 {
					cancel()
					return problem("Stopped before the next statement.")
				}
				r.mu.Lock()
				r.paused = false
				r.mu.Unlock()
				remaining = min(1000, 10000-s.loaded)
			}
		}
		if err := r.row(s.call, rows); err != nil {
			return err
		}
		remaining--
		s.loaded++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return s.finish(r)
}
func (s *session) finish(r *result) error {
	if err := r.mark(false); err != nil {
		return err
	}
	return s.send(object{"complete": true, "result": r.id, "count": r.count})
}
