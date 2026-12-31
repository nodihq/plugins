package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync/atomic"

	"github.com/nodihq/sdk"
)

var current atomic.Pointer[session]

func main() {
	for name, handler := range map[string]nodi.Handler{"scan": scan, "page": page, "delete": remove} {
		if err := nodi.On(name, handler); err != nil {
			log.Fatal(err)
		}
	}
	if err := nodi.Main(); err != nil {
		log.Fatal(err)
	}
}

const (
	codeHomeUnknown  = "HOME_UNKNOWN"
	codeRelativePath = "RELATIVE_PATH"
	codeNotFolder    = "NOT_FOLDER"
	codeHomeMissing  = "HOME_MISSING"
)

func failure(code string) error {
	return &nodi.Error{Code: code, Message: "Disk Usage could not complete the operation."}
}

func scan(ctx context.Context, raw json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
	var req struct{ Path string }
	if !call.TwoWay || json.Unmarshal(raw, &req) != nil {
		return nil, failure(nodi.CodeBadRequest)
	}
	out := json.NewEncoder(call.Write)
	pathError := func(code string) (json.RawMessage, error) {
		return nil, out.Encode(map[string]string{"pathError": code})
	}
	path := req.Path
	homePath := path == "~" || len(path) > 1 && path[0] == '~' && os.IsPathSeparator(path[1])
	if homePath {
		home, err := os.UserHomeDir()
		if err != nil || !filepath.IsAbs(home) {
			return pathError(codeHomeUnknown)
		}
		path = filepath.Join(home, path[1:])
	}
	if !filepath.IsAbs(path) {
		return pathError(codeRelativePath)
	}
	path = filepath.Clean(path)
	dir, info, err := openPath(path)
	if err != nil {
		switch {
		case errors.Is(err, notFolder):
			return pathError(codeNotFolder)
		case homePath && errors.Is(err, os.ErrNotExist):
			return pathError(codeHomeMissing)
		case errors.Is(err, os.ErrNotExist):
			return nil, failure(nodi.CodeNotFound)
		case errors.Is(err, os.ErrPermission):
			return nil, failure(nodi.CodeDenied)
		default:
			return nil, failure(nodi.CodeInvalidInput)
		}
	}
	if virtual(path) {
		dir.Close()
		return nil, failure(nodi.CodeInvalidInput)
	}
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	s := &session{
		ctx: ctx, stop: stop, token: rand.Text(), device: info.device,
		folders: []*node{{ID: 1, Name: path, fileID: info.fileID}},
		links:   make(map[fileID]*linkOwner), boundaries: mounts(),
	}
	if previous := current.Swap(s); previous != nil {
		previous.stop()
	}
	defer current.CompareAndSwap(s, nil)
	err = func() error {
		defer dir.Close()
		s.mu.Lock()
		defer s.mu.Unlock()
		w := scanner{session: s, out: out, space: diskSpace(path)}
		if err := w.report(path); err != nil {
			return err
		}
		if runtime.GOOS == "darwin" && path == "/" {
			w.includeDataVolume(dir)
		}
		if err := w.walk(dir, s.folder(1)); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			w.skip(path, err, true)
		}
		if w.backing != nil {
			w.walkBacking()
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		slices.SortFunc(s.largest, bySize)
		return out.Encode(s.summary())
	}()
	if err != nil {
		return nil, err
	}
	// Keep the snapshot only for the lifetime of this connection. Closing
	// the window closes the stream even when no further pages are requested.
	<-ctx.Done()
	return nil, nil
}

func lookup(token string) (*session, error) {
	s := current.Load()
	if s == nil || token != s.token || s.ctx.Err() != nil {
		return nil, failure(nodi.CodeNotFound)
	}
	return s, nil
}

type located struct {
	*node
	Path   string `json:"path"`
	Parent int    `json:"parent"`
}

func page(_ context.Context, raw json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	var req struct {
		Scan, View     string
		Folder, Offset int
	}
	if json.Unmarshal(raw, &req) != nil || req.Offset < 0 {
		return nil, failure(nodi.CodeBadRequest)
	}
	s, err := lookup(req.Scan)
	if err != nil {
		return nil, err
	}
	if !s.mu.TryRLock() {
		return nil, failure(nodi.CodeBusy)
	}
	defer s.mu.RUnlock()
	var length int
	var at func(int) any
	switch req.View {
	case "folder":
		f := s.folder(req.Folder)
		if f == nil {
			return nil, failure(nodi.CodeNotFound)
		}
		length = len(f.children)
		at = func(i int) any { return f.children[i] }
	case "largest":
		length = min(len(s.largest), largestCount)
		at = func(i int) any {
			n := s.largest[i]
			return located{n, n.path(), n.parent.ID}
		}
	case "skipped", "failed":
		issues := s.skipped
		if req.View == "failed" {
			issues = s.failed
		}
		length = len(issues)
		at = func(i int) any { return issues[i] }
	default:
		return nil, failure(nodi.CodeBadRequest)
	}

	items := make([]json.RawMessage, 0)
	size := 0
	for i := req.Offset; i < length && len(items) < 512; i++ {
		entry, err := json.Marshal(at(i))
		if err != nil {
			return nil, err
		}
		if size+len(entry) > 900<<10 {
			if len(items) == 0 {
				return nil, failure(nodi.CodeTooLarge)
			}
			break
		}
		items = append(items, entry)
		size += len(entry) + 1
	}
	return json.Marshal(map[string]any{"items": items, "more": req.Offset+len(items) < length})
}
