package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/nodihq/sdk"
)

const rowsBefore = "1/x=one 1/y=two 2/x=three"

// opened returns a call to a SQLite file with a composite primary key. The
// lines are what the window sends before it closes its side.
func opened(t *testing.T, lines ...any) (*call, *bytes.Buffer) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "test.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE t (a INTEGER, b TEXT, v TEXT, PRIMARY KEY (a, b));
		INSERT INTO t VALUES (1, 'x', 'one'), (1, 'y', 'two'), (2, 'x', 'three')`); err != nil {
		t.Fatal(err)
	}
	var in, out bytes.Buffer
	for _, line := range lines {
		if err := json.NewEncoder(&in).Encode(line); err != nil {
			t.Fatal(err)
		}
	}
	return &call{
		Context: t.Context(), Invocation: nodi.Invocation{TwoWay: true, Read: &in, Write: &out},
		request: request{Schema: "main", Table: "t"}, p: profile{Kind: "sqlite", Path: path}, out: json.NewEncoder(&out),
	}, &out
}

func rowsAfter(t *testing.T, c *call) string {
	t.Helper()
	db, err := sql.Open("sqlite", c.p.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query("SELECT a, b, v FROM t ORDER BY a, b")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var all []string
	for rows.Next() {
		var a, b, v string
		if err := rows.Scan(&a, &b, &v); err != nil {
			t.Fatal(err)
		}
		all = append(all, fmt.Sprintf("%s/%s=%s", a, b, v))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return strings.Join(all, " ")
}

func TestSaveChangesExactlyTheChosenRows(t *testing.T) {
	key := func(a, b string) object { return object{"a": a, "b": b} }
	update := object{"row": 1, "action": "update", "keys": key("1", "x"), "values": object{"b": "z", "v": "ONE"}}
	prepare, commit := object{"action": "prepare"}, object{"action": "commit"}
	for _, test := range []struct {
		name  string
		lines []any
		want  string
		saved bool
	}{
		{"new key and a deletion", []any{update, object{"action": "delete", "keys": key("2", "x")}, prepare, commit},
			"1/y=two 1/z=ONE", true},
		{"second change breaks the key", []any{update,
			object{"action": "update", "keys": key("1", "y"), "values": object{"b": "z"}}, prepare, commit}, rowsBefore, false},
		{"second row is gone", []any{update, object{"action": "delete", "keys": key("9", "x")}, prepare, commit}, rowsBefore, false},
		{"half of the key is missing", []any{object{"action": "delete", "keys": object{"b": "y"}}, prepare, commit}, rowsBefore, false},
		{"window closes before the commit", []any{update, prepare}, rowsBefore, false},
		{"window closes before the last change", []any{update}, rowsBefore, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			c, out := opened(t, test.lines...)
			conn, err := c.p.connect(c, false)
			if err != nil {
				t.Fatal(err)
			}
			err = c.save(conn)
			conn.Close()
			if saved := strings.Contains(out.String(), `"saved":true`); saved != test.saved || (err == nil) != test.saved {
				t.Errorf("saved %v, want %v. Error: %v", saved, test.saved, err)
			}
			if got := rowsAfter(t, c); got != test.want {
				t.Errorf("the table holds %s, want %s", got, test.want)
			}
		})
	}
}

func TestCanceledSaveChangesNothing(t *testing.T) {
	c, out := opened(t, object{"action": "delete", "keys": object{"a": "1", "b": "x"}},
		object{"action": "prepare"}, object{"action": "commit"})
	conn, err := c.p.connect(c, false)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	ctx, cancel := context.WithCancel(t.Context())
	c.Context = ctx
	// The user cancels at the moment the device is ready to commit.
	c.out = json.NewEncoder(writer(func(data []byte) (int, error) {
		cancel()
		return out.Write(data)
	}))
	if err := c.save(conn); err == nil || strings.Contains(out.String(), "saved") {
		t.Errorf("a canceled save returned %v and sent %s", err, out)
	}
	if got := rowsAfter(t, c); got != rowsBefore {
		t.Errorf("the table holds %s, want %s", got, rowsBefore)
	}
}

type writer func([]byte) (int, error)

func (w writer) Write(data []byte) (int, error) { return w(data) }

func TestQueryStopsAtTheFirstError(t *testing.T) {
	c, out := opened(t, object{"sql": "UPDATE t SET v = 'TWO' WHERE b = 'y'; DELETE FROM missing; DELETE FROM t"})
	if err := c.query(); err != nil {
		t.Fatal(err)
	}
	if got, want := rowsAfter(t, c), "1/x=one 1/y=TWO 2/x=three"; got != want {
		t.Errorf("the table holds %s, want %s", got, want)
	}
	if !strings.Contains(out.String(), `"notRun":true`) {
		t.Errorf("the window does not learn that the last statement was skipped: %s", out)
	}
}
