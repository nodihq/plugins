//go:build !wasip1

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/nodihq/sdk"
)

func diskHost() *host {
	h := startHost()
	h.read = os.ReadFile
	h.write = func(path string, data []byte, replace bool) error {
		if _, err := os.Lstat(path); err == nil && !replace {
			return errors.New("the file exists")
		}
		return os.WriteFile(path, data, 0o600)
	}
	h.answer = func(_ string, params json.RawMessage) (any, error) {
		var call struct{ Input struct{ Path string } }
		if err := json.Unmarshal(params, &call); err != nil {
			return nil, err
		}
		stat, err := os.Stat(call.Input.Path)
		if errors.Is(err, os.ErrNotExist) {
			return nil, &nodi.Error{Code: nodi.CodeNotFound}
		}
		if err != nil {
			return nil, err
		}
		return map[string]any{"info": map[string]any{
			"kind": "file", "size": stat.Size(), "time": stat.ModTime().UnixNano(),
		}}, nil
	}
	return h
}

// put writes a file with its own modification time, even within one clock tick.
func put(t *testing.T, path, text string, at int64) *version {
	t.Helper()
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	when := time.Unix(at, 0)
	if err := os.Chtimes(path, when, when); err != nil {
		t.Fatal(err)
	}
	return &version{Size: int64(len(text)), Time: when.UnixNano()}
}

func TestWriteKeepsChangesMadeElsewhere(t *testing.T) {
	const upload = "my edit"
	for _, test := range []struct {
		name     string
		before   string // the file the window opened, or empty for a new one
		early    string // saved by someone else before this save
		late     string // saved by someone else during the upload
		sent     string
		cancel   bool
		want     string
		conflict bool
	}{
		{name: "unchanged", before: "base", sent: upload, want: upload},
		{name: "new file", sent: upload, want: upload},
		{name: "changed before saving", before: "base", early: "theirs", want: "theirs", conflict: true},
		{name: "changed during the upload", before: "base", late: "late", sent: upload, want: "late", conflict: true},
		{name: "created during the upload", late: "late", sent: upload, want: "late", conflict: true},
		{name: "short upload", before: "base", sent: "my", want: "base"},
		{name: "canceled", before: "base", sent: "my", cancel: true, want: "base"},
	} {
		t.Run(test.name, func(t *testing.T) {
			h := diskHost()
			path := filepath.Join(t.TempDir(), "note.txt")
			var expected *version
			if test.before != "" {
				expected = put(t, path, test.before, 1000)
			}
			if test.early != "" {
				put(t, path, test.early, 2000)
			}
			id, c := h.start(packet{Type: "call", Operation: "write", TwoWay: true, Input: map[string]any{
				"path": path, "expected": expected, "length": len(upload),
			}})
			type message struct {
				Ready    bool
				Saved    *version
				Conflict *version
			}
			var got message
			stream := fmt.Sprintf("c%d", id)
			for line := range c.lines {
				got = message{}
				if err := json.Unmarshal(line, &got); err != nil {
					t.Fatal(err)
				}
				if !got.Ready {
					continue
				}
				h.send(packet{Type: "bytes", Stream: stream, Data: []byte(test.sent)})
				if test.late != "" {
					put(t, path, test.late, 3000)
				}
				if test.cancel {
					// Nodi takes a canceled call back without an answer.
					h.send(packet{Type: "cancel", Call: id})
					break
				}
				h.send(packet{Type: "end", Stream: stream})
			}
			if !test.cancel {
				<-c.done
			}
			data, err := os.ReadFile(path)
			if err != nil || string(data) != test.want {
				t.Fatalf("the file holds %q (%v), want %q", data, err, test.want)
			}
			if (got.Conflict != nil) != test.conflict {
				t.Fatalf("conflict %v, want %v", got.Conflict, test.conflict)
			}
			if (got.Saved != nil) != (test.want == upload) {
				t.Fatalf("saved %v", got.Saved)
			}
		})
	}
}
