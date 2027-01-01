package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/nodihq/sdk"
)

// downloaded returns a queue with one job that owns the named files.
func downloaded(t *testing.T, state string, names ...string) (*queue, *job) {
	t.Helper()
	j := &job{record: record{status: status{ID: "one", Name: "one", State: state}, Folder: filepath.Join(t.TempDir(), "downloads")}}
	if err := os.Mkdir(j.Folder, 0o700); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(j.Folder)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	for _, name := range names {
		o, f, err := create(root, name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString("downloaded"); err != nil {
			t.Fatal(err)
		}
		f.Close()
		if state == "completed" {
			if o, err = publish(root, o, name+".done"); err != nil {
				t.Fatal(err)
			}
			j.Files = append(j.Files, o)
		} else {
			j.Part = o
		}
	}
	return &queue{loaded: true, jobs: []*job{j}}, j
}

func deleteJob(t *testing.T, m *queue, files bool) error {
	t.Helper()
	input, _ := json.Marshal(map[string]any{"id": "one", "action": "delete", "files": files})
	_, err := m.change(t.Context(), input, nodi.Invocation{})
	return err
}

func left(t *testing.T, folder string) map[string]string {
	t.Helper()
	entries, err := os.ReadDir(folder)
	if err != nil {
		t.Fatal(err)
	}
	files := make(map[string]string)
	for _, e := range entries {
		data, err := os.ReadFile(filepath.Join(folder, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		files[e.Name()] = string(data)
	}
	return files
}

func accept(string, json.RawMessage) (any, error) { return struct{}{}, nil }

func TestDeleteRemovesFilesOnlyWhenAsked(t *testing.T) {
	startHost().answer = accept
	for _, files := range []bool{false, true} {
		m, j := downloaded(t, "completed", "a", "b")
		if err := deleteJob(t, m, files); err != nil {
			t.Fatal(err)
		}
		if got := left(t, j.Folder); (len(got) == 0) != files || len(m.jobs) != 0 {
			t.Errorf("with files %v the folder holds %v and %d jobs remain", files, got, len(m.jobs))
		}
	}
}

func TestDeleteSparesFilesThatAreNoLongerTheDownload(t *testing.T) {
	startHost().answer = accept
	m, j := downloaded(t, "completed", "changed", "replaced", "linked", "same")
	path := func(name string) string { return filepath.Join(j.Folder, name) }
	put := func(name, text string) {
		if err := os.WriteFile(path(name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	put("changed.done", "edited by the user")
	later := time.Now().Add(time.Hour)
	if err := os.Chtimes(path("changed.done"), later, later); err != nil {
		t.Fatal(err)
	}
	put("new", "other file")
	// The same time and size do not make it the downloaded file.
	same := time.Unix(0, j.Files[1].Modified)
	if err := os.Chtimes(path("new"), same, same); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path("new"), path("replaced.done")); err != nil {
		t.Fatal(err)
	}
	put("target", "outside the download")
	if err := os.Remove(path("linked.done")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("target", path("linked.done")); err != nil {
		t.Fatal(err)
	}
	if err := deleteJob(t, m, true); err != nil {
		t.Fatal(err)
	}
	got := left(t, j.Folder)
	for name, want := range map[string]string{
		"changed.done": "edited by the user", "replaced.done": "other file",
		"linked.done": "outside the download", "target": "outside the download",
	} {
		if got[name] != want {
			t.Errorf("%s holds %q, want %q", name, got[name], want)
		}
	}
	if len(got) != 4 {
		t.Errorf("the folder holds %v", got)
	}
}

func TestDeleteWaitsForTheRunningDownload(t *testing.T) {
	startHost().answer = accept
	m, j := downloaded(t, "active", "a.part")
	canceled := make(chan struct{})
	j.cancel, j.stopped = func() { close(canceled) }, make(chan struct{})
	go func() {
		<-canceled
		// The worker still holds the file when it learns of the deletion.
		_, err := os.Stat(filepath.Join(j.Folder, "a.part"))
		if err != nil {
			t.Errorf("the file went away under the running download: %v", err)
		}
		m.Lock()
		j.cancel = nil
		close(j.stopped)
		m.Unlock()
	}()
	if err := deleteJob(t, m, true); err != nil {
		t.Fatal(err)
	}
	if got := left(t, j.Folder); len(got) != 0 {
		t.Errorf("the folder holds %v", got)
	}
}

func TestFailedDeleteCanBeTriedAgain(t *testing.T) {
	h := startHost()
	h.answer = accept
	m, j := downloaded(t, "completed", "a")
	// The folder is out of reach for a while.
	away := j.Folder + "-away"
	if err := os.Rename(j.Folder, away); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(j.Folder, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := deleteJob(t, m, true); err == nil || len(m.jobs) != 1 {
		t.Fatalf("a folder out of reach returned %v with %d jobs left", err, len(m.jobs))
	}
	if err := os.Remove(j.Folder); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(away, j.Folder); err != nil {
		t.Fatal(err)
	}
	h.answer = func(string, json.RawMessage) (any, error) { return nil, errors.New("disk full") }
	if err := deleteJob(t, m, false); err == nil || len(m.jobs) != 1 || len(left(t, j.Folder)) != 1 {
		t.Fatalf("a failed write returned %v with %d jobs left", err, len(m.jobs))
	}
	h.answer = accept
	if err := deleteJob(t, m, true); err != nil || len(m.jobs) != 0 || len(left(t, j.Folder)) != 0 {
		t.Errorf("the second try returned %v with %d jobs left", err, len(m.jobs))
	}
}
