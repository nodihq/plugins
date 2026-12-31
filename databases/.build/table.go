package main

import (
	"context"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/microsoft/go-mssqldb"
)

func (p profile) parameter(col *column, text string) (any, error) {
	if p.Kind == "sqlserver" && strings.EqualFold(col.Type, "uniqueidentifier") {
		var id mssql.UniqueIdentifier
		if err := id.Scan(text); err != nil {
			return nil, err
		}
		return id, nil
	}
	return text, nil
}

func (c *call) selectSQL(s shape, paged bool) (string, []any, error) {
	p := c.p
	var cols, where, order []string
	var args []any
	for _, col := range s.Columns {
		name := p.quote(col.Name)
		if p.Kind == "sqlite" && sqliteDate(col.Type) {
			name = "+" + name + " AS " + name
		}
		cols = append(cols, name)
	}
	for _, f := range c.Filters {
		col := s.find(f.Column)
		if col == nil {
			return "", nil, invalid
		}
		name := p.quote(col.Name)
		if f.Op == "null" {
			where = append(where, name+" IS NULL")
			continue
		}
		param := p.bind(len(args) + 1)
		value := f.Value
		if f.Op == "contains" {
			value = "%" + strings.NewReplacer("!", "!!", "%", "!%", "_", "!_").Replace(value) + "%"
			switch p.Kind {
			case "clickhouse":
				where = append(where, "position(toString("+name+"), "+param+") > 0")
				value = f.Value
			case "sqlserver":
				value = strings.ReplaceAll(value, "[", "![")
				where = append(where, "CAST("+name+" AS nvarchar(max)) LIKE "+param+" ESCAPE '!'")
			case "postgres", "sqlite":
				where = append(where, "CAST("+name+" AS TEXT) LIKE "+param+" ESCAPE '!'")
			default:
				where = append(where, name+" LIKE "+param+" ESCAPE '!'")
			}
		} else {
			cmp := map[string]string{"eq": "=", "gt": ">", "lt": "<"}[f.Op]
			if cmp == "" {
				return "", nil, invalid
			}
			if p.Kind == "clickhouse" {
				param = "CAST(" + param + ", toTypeName(" + name + "))"
			}
			where = append(where, name+" "+cmp+" "+param)
			bound, err := p.parameter(col, value)
			if err != nil {
				return "", nil, err
			}
			args = append(args, bound)
			continue
		}
		args = append(args, value)
	}
	orderName := func(name string) string {
		if p.Kind == "sqlite" {
			// Sort on the stored column so its index remains usable.
			return p.quote(c.Table) + "." + p.quote(name)
		}
		return p.quote(name)
	}
	if c.Sort != "" {
		if s.find(c.Sort) == nil || (c.Direction != "asc" && c.Direction != "desc") {
			return "", nil, invalid
		}
		order = append(order, orderName(c.Sort)+" "+strings.ToUpper(c.Direction))
	}
	for _, name := range s.keys() {
		if name != c.Sort {
			order = append(order, orderName(name))
		}
	}
	q := "SELECT " + strings.Join(cols, ", ") + " FROM " + c.target()
	if len(where) > 0 {
		q += " WHERE " + strings.Join(where, " AND ")
	}
	if len(order) > 0 {
		q += " ORDER BY " + strings.Join(order, ", ")
	} else if paged && p.Kind == "sqlserver" {
		q += " ORDER BY (SELECT NULL)"
	}
	if paged {
		if c.Page < 0 || c.Page > 1<<45 {
			return "", nil, invalid
		}
		if p.Kind == "oracle" || p.Kind == "sqlserver" {
			q += fmt.Sprintf(" OFFSET %d ROWS FETCH NEXT 201 ROWS ONLY", c.Page*200)
		} else {
			q += fmt.Sprintf(" LIMIT 201 OFFSET %d", c.Page*200)
		}
	}
	return q, args, nil
}

func (c *call) page(conn *connection, s shape) error {
	q, args, err := c.selectSQL(s, true)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(c)
	defer cancel()
	rows, err := c.read(ctx, conn, q, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	r, err := c.newResult(rows, false)
	if err != nil {
		return err
	}
	defer r.close()
	more := false
	for rows.Next() {
		if r.count == 200 {
			more = true
			break
		}
		if err = r.row(c, rows); err != nil {
			return err
		}
	}
	if err = rows.Err(); err != nil {
		return err
	}
	rows.Close()
	cancel()
	conn.Close()
	if err = c.send(object{"page": c.Page, "more": more, "result": r.id}); err != nil {
		return err
	}
	// The stream owns the full values. A new page or closing the tab releases them.
	if len(r.long) > 0 {
		<-c.Done()
	}
	return nil
}

type change struct {
	Row          int
	Action       string
	Keys, Values map[string]*string
}

func (c *call) save(conn *connection) error {
	if c.p.Kind == "clickhouse" || c.p.Direct {
		return problem("This connection is read-only.")
	}
	s, err := c.describe(conn, false)
	if err != nil {
		return err
	}
	if s.View || len(s.keys()) == 0 {
		return problem("Editing requires a table with a primary key.")
	}
	decoder := json.NewDecoder(c.Read)
	tx, err := conn.BeginTx(c, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for {
		var ch change
		err = decoder.Decode(&ch)
		if err != nil {
			return invalid
		}
		if ch.Action == "prepare" {
			break
		}
		if err = c.apply(tx, s, ch); err != nil {
			return problem(fmt.Sprintf("Row %d. %s", ch.Row, explain(err, c.p)))
		}
	}
	// Do not queue a commit behind a blocked update. Only a window that
	// is still waiting for the save can acknowledge this point.
	if err := c.send(object{"ready": true}); err != nil {
		return err
	}
	var final change
	if err := decoder.Decode(&final); err != nil || final.Action != "commit" {
		return invalid
	}
	if err := c.Err(); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	return c.send(object{"saved": true})
}
func (c *call) apply(tx *sql.Tx, s shape, ch change) error {
	p := c.p
	var cols, values, sets, where []string
	var args []any
	bind := func(col *column, value *string) (string, error) {
		var v any
		if value != nil {
			if isBinary(col.Type, p.Kind) {
				b, err := hex.DecodeString(*value)
				if err != nil {
					return "", problem("Enter binary data as hexadecimal pairs.")
				}
				v = b
			} else {
				var err error
				v, err = p.parameter(col, *value)
				if err != nil {
					return "", err
				}
			}
		}
		args = append(args, v)
		return p.bind(len(args)), nil
	}
	if ch.Action != "delete" {
		for name, v := range ch.Values {
			col := s.find(name)
			if col == nil {
				return invalid
			}
			b, err := bind(col, v)
			if err != nil {
				return err
			}
			cols = append(cols, p.quote(name))
			values = append(values, b)
			sets = append(sets, p.quote(name)+" = "+b)
		}
	}
	if ch.Action != "insert" {
		for _, name := range s.keys() {
			v, ok := ch.Keys[name]
			if !ok || v == nil {
				return problem("The original primary key is missing.")
			}
			b, err := bind(s.find(name), v)
			if err != nil {
				return err
			}
			where = append(where, p.quote(name)+" = "+b)
		}
	}
	target := c.target()
	var q string
	switch ch.Action {
	case "insert":
		q = "INSERT INTO " + target + " (" + strings.Join(cols, ", ") + ") VALUES (" + strings.Join(values, ", ") + ")"
		if len(cols) == 0 && p.Kind != "mysql" {
			if p.Kind == "oracle" {
				q = "INSERT INTO " + target + " (" + p.quote(s.Columns[0].Name) + ") VALUES (DEFAULT)"
			} else {
				q = "INSERT INTO " + target + " DEFAULT VALUES"
			}
		}
	case "update":
		if len(sets) == 0 {
			return invalid
		}
		q = "UPDATE " + target + " SET " + strings.Join(sets, ", ") + " WHERE " + strings.Join(where, " AND ")
	case "delete":
		q = "DELETE FROM " + target + " WHERE " + strings.Join(where, " AND ")
	default:
		return invalid
	}
	res, err := tx.ExecContext(c, q, args...)
	if err != nil {
		return err
	}
	if ch.Action != "insert" {
		n, err := res.RowsAffected()
		if err != nil || n != 1 {
			return problem("Someone else changed or deleted this row. Reload the table.")
		}
	}
	return nil
}
