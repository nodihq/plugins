package main

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/nodihq/sdk"
)

func write(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

// replace puts a new file at path. Both files exist for a moment, so they
// cannot share an inode.
func replace(t *testing.T, path, text string) {
	t.Helper()
	write(t, path+".new", text)
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
}

// scanned lists dir like the window does and keeps the scan open.
func scanned(t *testing.T, dir string) progress {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	r, w := io.Pipe()
	done := make(chan error, 1)
	go func() {
		input, _ := json.Marshal(map[string]string{"path": dir})
		_, err := scan(ctx, input, nodi.Invocation{TwoWay: true, Write: w})
		w.CloseWithError(err)
		done <- err
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	for d := json.NewDecoder(r); ; {
		var p progress
		if err := d.Decode(&p); err != nil {
			t.Fatal(err)
		}
		if p.Scan != "" {
			return p
		}
	}
}

// erase confirms the deletion of an entry of the scanned folder.
func erase(t *testing.T, p progress, name string) progress {
	t.Helper()
	s, err := lookup(p.Scan)
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range s.folder(1).children {
		if n.Name != name {
			continue
		}
		input, _ := json.Marshal(map[string]any{"scan": p.Scan, "parent": 1, "id": n.ID})
		out, err := remove(t.Context(), input, nodi.Invocation{})
		if err != nil {
			t.Fatal(err)
		}
		var after progress
		if err := json.Unmarshal(out, &after); err != nil {
			t.Fatal(err)
		}
		return after
	}
	t.Fatalf("the scan does not list %s", name)
	return progress{}
}

func TestDeleteSparesWhatChangedSinceTheScan(t *testing.T) {
	for _, test := range []struct {
		name   string
		target string
		change func(t *testing.T, dir string)
		kept   map[string]string // files that must survive, with their contents
	}{
		{"a file replaced under the same name", "folder", func(t *testing.T, dir string) {
			replace(t, filepath.Join(dir, "folder/a"), "new")
		}, map[string]string{"folder/a": "new"}},
		{"the chosen file replaced", "file", func(t *testing.T, dir string) {
			replace(t, filepath.Join(dir, "file"), "new")
		}, map[string]string{"file": "new"}},
		{"a folder added later", "folder", func(t *testing.T, dir string) {
			write(t, filepath.Join(dir, "folder/later/b"), "new")
		}, map[string]string{"folder/later/b": "new"}},
		{"the chosen folder replaced", "folder", func(t *testing.T, dir string) {
			rename(t, dir, "folder", "moved")
			write(t, filepath.Join(dir, "folder/b"), "new")
		}, map[string]string{"folder/b": "new", "moved/a": "old"}},
		{"the scanned folder replaced", "folder", func(t *testing.T, dir string) {
			rename(t, filepath.Dir(dir), filepath.Base(dir), "moved")
			write(t, filepath.Join(dir, "folder/a"), "new")
		}, map[string]string{"folder/a": "new", "../moved/folder/a": "old"}},
		{"the chosen folder became a link", "folder", func(t *testing.T, dir string) {
			rename(t, dir, "folder", "moved")
			link(t, filepath.Join(dir, "moved"), filepath.Join(dir, "folder"))
		}, map[string]string{"folder/a": "old", "moved/a": "old"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "scan")
			write(t, filepath.Join(dir, "folder/a"), "old")
			write(t, filepath.Join(dir, "file"), "old")
			p := scanned(t, dir)
			test.change(t, dir)
			if after := erase(t, p, test.target); after.Failed == 0 {
				t.Error("the deletion reports no failure")
			}
			for name, want := range test.kept {
				if data, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(data) != want {
					t.Errorf("%s holds %q (%v), want %q", name, data, err, want)
				}
			}
		})
	}
}

func TestDeleteRemovesOnlyTheChosenFolder(t *testing.T) {
	dir := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside")
	write(t, filepath.Join(outside, "a"), "outside")
	write(t, filepath.Join(dir, "folder/sub/a"), "old")
	write(t, filepath.Join(dir, "other/a"), "old")
	p := scanned(t, dir)
	// Links go away with the folder. What they point to does not.
	link(t, outside, filepath.Join(dir, "folder/link"))
	link(t, filepath.Join(outside, "a"), filepath.Join(dir, "folder/sub/link"))
	if after := erase(t, p, "folder"); after.Failed != 0 || after.Root.Files != 1 {
		t.Errorf("%d failures and %d files left", after.Failed, after.Root.Files)
	}
	if _, err := os.Lstat(filepath.Join(dir, "folder")); !os.IsNotExist(err) {
		t.Errorf("the folder is still there: %v", err)
	}
	for _, path := range []string{filepath.Join(outside, "a"), filepath.Join(dir, "other/a")} {
		if _, err := os.Stat(path); err != nil {
			t.Error(err)
		}
	}
}

func rename(t *testing.T, dir, from, to string) {
	t.Helper()
	if err := os.Rename(filepath.Join(dir, from), filepath.Join(dir, to)); err != nil {
		t.Fatal(err)
	}
}

func link(t *testing.T, to, path string) {
	t.Helper()
	if err := os.Symlink(to, path); err != nil {
		t.Fatal(err)
	}
}
