package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/microsoft/go-mssqldb"
	"github.com/nodihq/sdk"
	"modernc.org/sqlite"
)

// SQLite unary plus preserves the stored value but removes the declared
// type that makes modernc.org/sqlite reformat date text before Scan.
func sqliteDate(typ string) bool {
	switch strings.ToUpper(typ) {
	case "DATE", "DATETIME", "TIMESTAMP":
		return true
	}
	return false
}

// Inspect SELECT metadata without executing the statement. Project only when
// needed, using positional aliases so duplicate result names survive intact.
func (s *session) sqliteSelect(query string) (string, error) {
	var cols []sqlite.ColumnInfo
	err := s.conn.Raw(func(driver any) error {
		var err error
		cols, err = driver.(interface {
			ColumnInfo(string) ([]sqlite.ColumnInfo, error)
		}).ColumnInfo(query)
		return err
	})
	if err != nil {
		return "", err
	}
	for _, col := range cols {
		if !sqliteDate(col.DeclType) {
			continue
		}
		names, fields := make([]string, len(cols)), make([]string, len(cols))
		for i, info := range cols {
			names[i] = fmt.Sprintf("c%d", i)
			fields[i] = names[i] + " AS " + s.p.quote(info.Name)
			if sqliteDate(info.DeclType) {
				fields[i] = "+" + fields[i]
			}
		}
		alias := "result_" + token()
		return "WITH " + alias + "(" + strings.Join(names, ",") + ") AS (\n" + query +
			"\n) SELECT " + strings.Join(fields, ",") + " FROM " + alias, nil
	}
	return query, nil
}

func isBinary(typ, kind string) bool {
	t := strings.ToUpper(typ)
	return strings.Contains(t, "BINARY") || strings.Contains(t, "BLOB") || t == "BYTEA" || t == "IMAGE" || t == "RAW" || t == "LONG RAW" || (kind == "sqlserver" && (t == "ROWVERSION" || t == "TIMESTAMP"))
}

func field(v any, typ, kind string) (string, bool) {
	switch x := v.(type) {
	case []byte:
		if isBinary(typ, kind) || kind == "sqlite" || !utf8.Valid(x) {
			return hex.EncodeToString(x), true
		}
		return string(x), false
	case string:
		return x, false
	case time.Time:
		if kind == "oracle" {
			// go-ora reports both the database names and its internal DTY names.
			switch strings.ToUpper(typ) {
			case "DATE":
				return x.Format("2006-01-02 15:04:05"), false
			case "TIMESTAMP", "TIMESTAMPDTY", "TIMESTAMPLTZ_DTY", "TIMESTAMPELTZ":
				return x.Format("2006-01-02 15:04:05.000000000"), false
			case "TIMESTAMPTZ", "TIMESTAMPTZ_DTY":
				return x.Format("2006-01-02 15:04:05.000000000 -07:00"), false
			}
		}
		switch strings.ToUpper(typ) {
		case "DATE":
			return x.Format("2006-01-02"), false
		case "TIME":
			return x.Format("15:04:05.999999999"), false
		case "TIMESTAMP", "DATETIME", "DATETIME2", "SMALLDATETIME":
			return x.Format("2006-01-02 15:04:05.999999999"), false
		}
		return x.Format(time.RFC3339Nano), false
	default:
		return fmt.Sprint(v), false
	}
}

type dataRow struct {
	fields       []string
	null, binary []bool
}

func scan(rows *sql.Rows, types []*sql.ColumnType, kind string) (dataRow, error) {
	n := len(types)
	vals := make([]any, n)
	ptr := make([]any, n)
	for i := range ptr {
		ptr[i] = &vals[i]
	}
	var data dataRow
	if err := rows.Scan(ptr...); err != nil {
		return data, err
	}
	data = dataRow{make([]string, n), make([]bool, n), make([]bool, n)}
	for i, v := range vals {
		if v == nil {
			data.null[i] = true
			continue
		}
		typ := types[i].DatabaseTypeName()
		if kind == "sqlserver" && strings.EqualFold(typ, "uniqueidentifier") {
			var id mssql.UniqueIdentifier
			if err := id.Scan(v); err != nil {
				return data, err
			}
			data.fields[i] = id.String()
			continue
		}
		data.fields[i], data.binary[i] = field(v, typ, kind)
	}
	return data, nil
}

// Keep the bytes already fetched for CSV export. A request for the remaining rows
// continues the original cursor, even if the statement would have side effects.
type result struct {
	id, owner                string
	types                    []*sql.ColumnType
	count                    int
	mu                       sync.RWMutex
	long                     map[[2]int]string
	file                     *os.File
	linked                   bool
	buffer                   *bufio.Writer
	paused, complete, closed bool
	tail                     chan *continuation
}
type continuation struct {
	ctx  context.Context
	out  io.Writer
	done chan error
}

var results sync.Map

func (c *call) newResult(rows *sql.Rows, query bool) (*result, error) {
	names, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	types, err := rows.ColumnTypes()
	if err != nil {
		return nil, err
	}
	r := &result{id: token(), owner: c.Caller.Device, types: types, long: make(map[[2]int]string), tail: make(chan *continuation)}
	if query {
		r.file, err = os.CreateTemp("", "nodi-result-*")
		if err != nil {
			return nil, problem("Could not cache the result on this device.")
		}
		// On systems that allow unlinking open files, the last close removes it even after a crash.
		r.linked = os.Remove(r.file.Name()) != nil
		r.buffer = bufio.NewWriterSize(r.file, 65536)
		if err = csvRow(r.buffer, names); err != nil {
			r.close()
			return nil, err
		}
	}
	results.Store(r.id, r)
	if err = c.send(object{"result": r.id, "columns": names}); err != nil {
		r.close()
		return nil, err
	}
	return r, nil
}
func (r *result) close() {
	results.Delete(r.id)
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = true
	if r.file != nil {
		r.file.Close()
		if r.linked {
			os.Remove(r.file.Name())
		}
	}
}
func (c *call) find() (*result, error) {
	entry, ok := results.Load(c.Result)
	if !ok || entry.(*result).owner != c.Caller.Device {
		return nil, problem("This result is no longer available.")
	}
	return entry.(*result), nil
}

func (r *result) row(c *call, rows *sql.Rows) error {
	data, err := scan(rows, r.types, c.p.Kind)
	if err != nil {
		return err
	}
	if r.buffer != nil {
		if err = csvRow(r.buffer, data.fields); err != nil {
			return err
		}
	}
	cells := make([]any, len(data.fields))
	for i, v := range data.fields {
		if data.null[i] {
			continue
		}
		if data.binary[i] || len(v) > 512 {
			r.mu.Lock()
			r.long[[2]int{r.count, i}] = v
			r.mu.Unlock()
			if data.binary[i] {
				cells[i] = object{"bytes": len(v) / 2, "text": v[:min(len(v), 24)]}
			} else {
				n := 512
				for n > 0 && !utf8.RuneStart(v[n]) {
					n--
				}
				cells[i] = object{"text": v[:n]}
			}
		} else {
			cells[i] = v
		}
	}
	r.count++
	return c.send(object{"row": cells})
}

func (c *call) value() error {
	r, err := c.find()
	if err != nil {
		return err
	}
	r.mu.RLock()
	v, ok := r.long[[2]int{c.Row, c.Column}]
	r.mu.RUnlock()
	if !ok {
		return problem("This value is no longer available.")
	}
	for len(v) > 0 {
		n := min(len(v), 65536)
		for n < len(v) && !utf8.RuneStart(v[n]) {
			n--
		}
		if err = c.send(object{"part": v[:n]}); err != nil {
			return err
		}
		v = v[n:]
	}
	return nil
}

// Quote every field so embedded quotes and either kind of line ending round-trip unchanged.
func csvRow(out io.Writer, fields []string) error {
	var line strings.Builder
	for i, v := range fields {
		if i != 0 {
			line.WriteByte(',')
		}
		line.WriteByte('"')
		line.WriteString(strings.ReplaceAll(v, `"`, `""`))
		line.WriteByte('"')
	}
	line.WriteString("\r\n")
	_, err := io.WriteString(out, line.String())
	return err
}

// CSV chunks share the JSON stream with errors. Encode bytes so a chunk can
// end anywhere, including in the middle of a UTF-8 character.
type csvStream struct{ c *call }

func (s csvStream) Write(p []byte) (int, error) {
	written := 0
	for len(p) > 0 {
		n := min(len(p), 65536)
		if err := s.c.send(object{"chunk": p[:n]}); err != nil {
			return written, err
		}
		written += n
		p = p[n:]
	}
	return written, nil
}

func (c *call) writeCSV(produce func(io.Writer) error) error {
	if c.Download {
		if err := renderCSV(csvStream{c}, produce); err != nil {
			return err
		}
		return c.send(object{"ready": true})
	}
	if c.Destination == "" || c.Path == "" {
		return invalid
	}
	ctx, cancel := context.WithCancel(c)
	defer cancel()
	file, err := nodi.Files.Write(ctx, c.Destination, c.Path, false)
	if err != nil {
		return err
	}
	if err = renderCSV(file, produce); err != nil {
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	return c.send(object{"saved": true})
}

func renderCSV(dest io.Writer, produce func(io.Writer) error) error {
	out := bufio.NewWriterSize(dest, 65536)
	if _, err := out.WriteString("\ufeff"); err != nil {
		return err
	}
	if err := produce(out); err != nil {
		return err
	}
	return out.Flush()
}

func (c *call) exportTable(conn *connection) error {
	s, err := c.describe(conn, false)
	if err != nil {
		return err
	}
	q, args, err := c.selectSQL(s, false)
	if err != nil {
		return err
	}
	rows, err := c.read(c, conn, q, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	return c.writeCSV(func(out io.Writer) error {
		names, err := rows.Columns()
		if err != nil {
			return err
		}
		if err = csvRow(out, names); err != nil {
			return err
		}
		types, err := rows.ColumnTypes()
		if err != nil {
			return err
		}
		for rows.Next() {
			data, err := scan(rows, types, c.p.Kind)
			if err != nil {
				return err
			}
			if err = csvRow(out, data.fields); err != nil {
				return err
			}
		}
		return rows.Err()
	})
}
func (c *call) exportResult() error {
	r, err := c.find()
	if err != nil {
		return err
	}
	return c.writeCSV(func(out io.Writer) error {
		r.mu.RLock()
		if r.closed || r.file == nil || (!r.complete && !r.paused) {
			r.mu.RUnlock()
			return problem("Wait for this page to finish loading.")
		}
		paused := r.paused
		info, err := r.file.Stat()
		if err == nil {
			_, err = io.Copy(out, io.NewSectionReader(r.file, 0, info.Size()))
		}
		r.mu.RUnlock()
		if err != nil || !paused {
			return err
		}
		x := &continuation{c, out, make(chan error, 1)}
		select {
		case r.tail <- x:
		case <-c.Done():
			return c.Err()
		case <-time.After(3 * time.Second):
			return problem("The result changed. Export it again.")
		}
		select {
		case err := <-x.done:
			return err
		case <-c.Done():
			return c.Err()
		}
	})
}
func (r *result) mark(paused bool) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.buffer.Flush(); err != nil {
		return err
	}
	r.paused, r.complete = paused, !paused
	return nil
}

func (r *result) remaining(c *call, rows *sql.Rows, x *continuation) (err error) {
	defer func() { x.done <- err }()
	for {
		if err = x.ctx.Err(); err != nil {
			return err
		}
		data, e := scan(rows, r.types, c.p.Kind)
		if e != nil {
			return e
		}
		if err = csvRow(x.out, data.fields); err != nil {
			return err
		}
		if err = csvRow(r.buffer, data.fields); err != nil {
			return err
		}
		r.count++
		if !rows.Next() {
			return rows.Err()
		}
	}
}

type command struct {
	Skip bool
	SQL  string
	More bool
}

func commands(ctx context.Context, in io.Reader) <-chan command {
	ch := make(chan command)
	go func() {
		defer close(ch)
		d := json.NewDecoder(in)
		for {
			var cmd command
			if d.Decode(&cmd) != nil {
				return
			}
			select {
			case ch <- cmd:
			case <-ctx.Done():
				return
			}
		}
	}()
	return ch
}
