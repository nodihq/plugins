//go:build !wasip1

package main

import (
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/nodihq/sdk"
)

// fixture keeps the files of one device in a temporary folder.
type fixture struct {
	*host
	t      *testing.T
	dir    string
	id     string
	mu     sync.Mutex
	local  map[string]json.RawMessage
	moves  int
	onMove func(n int, to string) (skip bool, err error)
}

func newFixture(t *testing.T) *fixture {
	f := &fixture{host: startHost(), t: t, dir: t.TempDir(), local: make(map[string]json.RawMessage)}
	f.host.answer = f.answer
	f.host.read = os.ReadFile
	f.host.write = func(path string, data []byte, _ bool) error { return os.WriteFile(path, data, 0o600) }
	for _, name := range []string{"source", "backup", "target"} {
		if err := os.Mkdir(filepath.Join(f.dir, name), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return f
}

func (f *fixture) place(name string) place { return place{"d", filepath.Join(f.dir, name)} }

func (f *fixture) put(name, text string) {
	f.t.Helper()
	if err := os.WriteFile(filepath.Join(f.dir, name), []byte(text), 0o600); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) text(path string) string {
	if !filepath.IsAbs(path) {
		path = filepath.Join(f.dir, path)
	}
	data, _ := os.ReadFile(path)
	return string(data)
}

func (f *fixture) names(dir string) []string {
	entries, err := os.ReadDir(filepath.Join(f.dir, dir))
	if err != nil {
		f.t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func (f *fixture) answer(method string, params json.RawMessage) (any, error) {
	var p struct {
		Key       string
		Value     json.RawMessage
		Operation string
		Input     struct{ Path, To, After string }
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	switch method {
	case "local.get":
		if value := f.local[p.Key]; value != nil {
			return map[string]any{"value": value}, nil
		}
	case "local.set":
		f.local[p.Key] = p.Value
	case "local.remove":
		delete(f.local, p.Key)
	case "local.list":
		return map[string]any{"keys": slices.Sorted(maps.Keys(f.local))}, nil
	case "devices.list":
		return map[string]any{"devices": []nodi.Device{{ID: "d", Name: "Desk", Self: true, Online: true}}}, nil
	case "devices.call":
		return f.file(p.Operation, p.Input.Path, p.Input.To, p.Input.After)
	}
	return struct{}{}, nil
}

func (f *fixture) file(op, path, to, after string) (any, error) {
	describe := func(path string) (info, error) {
		stat, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return info{}, &nodi.Error{Code: nodi.CodeNotFound}
		}
		if err != nil {
			return info{}, err
		}
		kind := "file"
		if stat.IsDir() {
			kind = "dir"
		}
		return info{filepath.Base(path), kind, stat.Size(), stat.ModTime().UnixNano()}, nil
	}
	switch op {
	case "stat":
		item, err := describe(path)
		return map[string]any{"path": path, "info": item}, err
	case "list":
		entries, err := os.ReadDir(path)
		if err != nil {
			return nil, err
		}
		list := page{Entries: []info{}}
		for _, e := range entries {
			if e.Name() <= after {
				continue
			}
			item, err := describe(filepath.Join(path, e.Name()))
			if err != nil {
				return nil, err
			}
			list.Entries = append(list.Entries, item)
		}
		return list, nil
	case "mkdir":
		return struct{}{}, os.Mkdir(path, 0o700)
	case "remove":
		return struct{}{}, os.Remove(path)
	case "rename":
		f.moves++
		var skip bool
		var lost error
		if f.onMove != nil {
			n := f.moves
			f.mu.Unlock()
			skip, lost = f.onMove(n, to)
			f.mu.Lock()
		}
		if !skip {
			if _, err := os.Lstat(to); err == nil {
				return nil, errors.New("the name is taken")
			}
			if err := os.Rename(path, to); err != nil {
				return nil, err
			}
		}
		return struct{}{}, lost
	}
	return nil, errors.New("unknown operation " + op)
}

func (f *fixture) command(op string, in command) string {
	f.t.Helper()
	var out struct{ ID, Error string }
	if err := f.call(f.t, packet{Type: "call", Operation: op, Input: in}, &out); err != nil {
		f.t.Fatal(err)
	}
	if out.ID != "" {
		f.id = out.ID
	}
	return out.Error
}

func (f *fixture) task() task {
	f.t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	var q queue
	if err := json.Unmarshal(f.local["tasks"], &q); err != nil || len(q) != 1 {
		f.t.Fatalf("read %d tasks: %v", len(q), err)
	}
	return q[0]
}

// run queues a backup or a restore, lets the timer do it and returns its result.
func (f *fixture) run(s *selection) result {
	f.t.Helper()
	in := command{ID: f.id, Revision: f.task().Revision}
	op := "run"
	if s != nil {
		op, in.Selection = "restore", *s
	}
	if problem := f.command(op, in); problem != "" {
		f.t.Fatal(problem)
	}
	if err := f.call(f.t, packet{Type: "event", Name: "queue", Timer: true}, nil); err != nil {
		f.t.Fatal(err)
	}
	return f.last()
}

func (f *fixture) last() result {
	f.t.Helper()
	var out struct{ History []result }
	if err := f.call(f.t, packet{Type: "call", Operation: "details", Input: command{ID: f.id}}, &out); err != nil {
		f.t.Fatal(err)
	}
	return out.History[0]
}

func (f *fixture) firstBackup() {
	f.t.Helper()
	f.put("source/a.txt", "one")
	if problem := f.command("save", command{Config: config{
		Name: "Notes", From: f.place("source"), To: f.place("backup"), Plan: plan{Frequency: "manual"}, Days: 30,
	}}); problem != "" {
		f.t.Fatal(problem)
	}
	if r := f.run(nil); r.Failed != 0 || f.text("backup/a.txt") != "one" {
		f.t.Fatalf("the first backup returned %+v", r)
	}
}

func TestReplacementNeverLosesTheOldFile(t *testing.T) {
	const fail, lost = "refused", "answer lost"
	for _, test := range []struct {
		name  string
		moves map[int]string // the old file leaves, the new one arrives, the old one returns
	}{
		{"old file stays", map[int]string{1: fail}},
		{"old file leaves without an answer", map[int]string{1: lost}},
		{"new file is refused", map[int]string{2: fail}},
		{"new file arrives without an answer", map[int]string{2: lost}},
		{"new file and rollback are refused", map[int]string{2: fail, 3: fail}},
		{"rollback has no answer", map[int]string{2: fail, 3: lost}},
		{"old file leaves without an answer and cannot return", map[int]string{1: lost, 2: fail}},
	} {
		for _, kind := range []string{"backup", "restore"} {
			t.Run(kind+"/"+test.name, func(t *testing.T) {
				f := newFixture(t)
				f.firstBackup()
				old, target := "one", "backup/a.txt"
				var s *selection
				if kind == "restore" {
					old, target = "mine", "target/a.txt"
					f.put(target, old)
					s = &selection{Paths: []string{"a.txt"}, To: f.place("target"), Replace: true}
				} else {
					f.put("source/a.txt", "second version")
				}
				f.moves = 0
				f.onMove = func(n int, _ string) (bool, error) {
					if test.moves[n] == "" {
						return false, nil
					}
					return test.moves[n] == fail, &nodi.Error{Code: nodi.CodeUnavailable}
				}
				r := f.run(s)
				if r.Failed == 0 {
					t.Errorf("the failed run reports success: %+v", r)
				}
				if f.text(target) != old && (r.Recovery == "" || f.text(r.Recovery) != old) {
					t.Errorf("the old file is gone. %s holds %q and the saved path is %q", target, f.text(target), r.Recovery)
				}
				for _, name := range f.names(filepath.Dir(target)) {
					if strings.HasSuffix(name, ".tmp") {
						t.Errorf("%s stayed behind", name)
					}
				}
			})
		}
	}
}

func TestStopDoesNotInterruptReplacement(t *testing.T) {
	for _, refuse := range []bool{false, true} {
		f := newFixture(t)
		f.firstBackup()
		f.put("target/a.txt", "mine")
		f.moves = 0
		f.onMove = func(n int, _ string) (bool, error) {
			if n == 1 {
				if problem := f.command("stop", command{ID: f.id, Revision: f.task().Revision}); problem != "" {
					t.Error(problem)
				}
			}
			if n == 2 && refuse {
				return true, &nodi.Error{Code: nodi.CodeFailed}
			}
			return false, nil
		}
		r := f.run(&selection{Paths: []string{"a.txt"}, To: f.place("target"), Replace: true})
		want := "one"
		if refuse {
			want = "mine"
		}
		if got := f.text("target/a.txt"); got != want || !r.Stopped || r.Recovery != "" {
			t.Errorf("new file refused %v: the file holds %q, want %q. Result %+v", refuse, got, want, r)
		}
		if names := f.names("target"); len(names) != 1 {
			t.Errorf("new file refused %v: the folder holds %q", refuse, names)
		}
	}
}

func TestInterruptedRestoreIsReportedNotRepeated(t *testing.T) {
	f := newFixture(t)
	f.firstBackup()
	f.put("target/a.txt", "mine")
	var saved map[string]json.RawMessage
	var archive string
	f.moves = 0
	f.onMove = func(n int, to string) (bool, error) {
		if n == 1 {
			f.mu.Lock()
			saved, archive = maps.Clone(f.local), to
			f.mu.Unlock()
		}
		return false, nil
	}
	f.run(&selection{Paths: []string{"a.txt"}, To: f.place("target"), Replace: true})

	// Return to the moment after the old file moved, as after a power cut.
	f.mu.Lock()
	f.local, f.moves = saved, 0
	f.mu.Unlock()
	if err := os.Rename(filepath.Join(f.dir, "target/a.txt"), archive); err != nil {
		t.Fatal(err)
	}
	f.put(filepath.Join("target", filepath.Base(archive)), "mine")
	for range 2 {
		if err := f.call(t, packet{Type: "event", Name: "start"}, nil); err != nil {
			t.Fatal(err)
		}
	}
	if r := f.last(); !r.Restore || r.Failed == 0 || r.Recovery != archive || f.text(r.Recovery) != "mine" {
		t.Errorf("the saved path %q holds %q, want %q with the old file. Result %+v", r.Recovery, f.text(r.Recovery), archive, r)
	}
	if f.moves != 0 || f.text("target/a.txt") != "" {
		t.Errorf("the restore ran again with %d moves", f.moves)
	}
}

func TestRestore(t *testing.T) {
	f := newFixture(t)
	f.firstBackup()
	f.put("source/a.txt", "newer")
	f.put("target/a.txt", "mine")
	f.put("target/b.txt", "unrelated")

	replace := &selection{Paths: []string{"a.txt"}, To: f.place("target"), Replace: true}
	if r := f.run(replace); r.Failed != 0 || f.text("target/a.txt") != "one" || f.text("target/b.txt") != "unrelated" {
		t.Errorf("replacing returned %+v with %q", r, f.names("target"))
	}
	if names := f.names("target"); len(names) != 2 {
		t.Errorf("the folder holds %q after replacing", names)
	}

	// The source folder accepts copies beside the originals, never over them.
	if r := f.run(&selection{Paths: []string{"a.txt"}, To: f.place("source")}); r.Failed != 0 ||
		f.text("source/a.txt") != "newer" || f.text("source/a (2).txt") != "one" {
		t.Errorf("keeping both returned %+v with %q", r, f.names("source"))
	}
	for name, s := range map[string]selection{
		"over the source":     {Paths: []string{"a.txt"}, To: f.place("source"), Replace: true},
		"into the own backup": {Paths: []string{"a.txt"}, To: f.place("backup")},
	} {
		if problem := f.command("restore", command{ID: f.id, Revision: f.task().Revision, Selection: s}); problem == "" {
			t.Errorf("a restore %s was accepted", name)
		}
	}
}
