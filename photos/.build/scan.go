package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/nodihq/sdk"
)

const codeCache = "CACHE"

func pathKey(path string) string {
	if runtime.GOOS == "windows" {
		return strings.ToLower(path)
	}
	return path
}

func fileID(p *record) string {
	h := sha256.Sum256([]byte(strings.Join([]string{pathKey(p.Path), strconv.FormatInt(p.Size, 10), strconv.FormatInt(p.Modified, 10)}, "\x00")))
	return hex.EncodeToString(h[:16])
}

func atomicWrite(path string, write func(io.Writer) error) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".partial-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = write(f)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}

type progress struct {
	seen, done, bad, unreadable atomic.Int64
	updated                     atomic.Int64 // Times the visible index changed.
	issue                       atomic.Value
	counted                     map[string]bool
}

func (p *progress) report(w *json.Encoder) error {
	return w.Encode(map[string]any{
		"found": p.seen.Load(), "done": p.done.Load(), "bad": p.bad.Load(),
		"unreadable": p.unreadable.Load(), "issue": p.issue.Load(), "updated": p.updated.Load(),
	})
}

func (l *library) scan(parent context.Context, call nodi.Invocation) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	// Stop with a single byte. Keep the output open until the partial index is committed.
	go func() {
		var b [1]byte
		if n, _ := call.Read.Read(b[:]); n > 0 {
			cancel()
		}
	}()
	l.scanLock.Lock()
	defer l.scanLock.Unlock()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	l.mu.Lock()
	l.cancel = cancel
	l.mu.Unlock()
	defer func() {
		l.mu.Lock()
		l.cancel = nil
		l.mu.Unlock()
	}()
	stats := progress{counted: make(map[string]bool)}
	finished := make(chan error, 1)
	go func() {
		for _, f := range l.folders {
			if ctx.Err() != nil {
				break
			}
			if err := l.scanFolder(ctx, f, &stats); err != nil {
				finished <- err
				return
			}
		}
		finished <- nil
	}()
	tick := time.NewTicker(300 * time.Millisecond)
	defer tick.Stop()
	out := json.NewEncoder(call.Write)
	for {
		select {
		case err := <-finished:
			if err != nil {
				stats.issue.Store(codeCache)
			}
			return stats.report(out)
		case <-tick.C:
		}
		if err := stats.report(out); err != nil {
			cancel()
			<-finished
			return err
		}
	}
}

func (p *progress) skipped(err error) {
	p.unreadable.Add(1)
	var e *nodi.Error
	if errors.Is(err, fs.ErrNotExist) || errors.As(err, &e) && e.Code == nodi.CodeNotFound {
		p.issue.Store(nodi.CodeNotFound)
	} else {
		p.issue.Store(nodi.CodeDenied)
	}
}

func (l *library) scanFolder(ctx context.Context, f folder, stats *progress) error {
	if err := checkPath(f.Path, true); err != nil {
		stats.skipped(err)
		return nil
	}
	root, err := os.OpenRoot(f.Path)
	if err != nil {
		stats.skipped(err)
		return nil
	}
	defer root.Close()
	dir := filepath.Join(l.cache, f.ID)
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Join(l.cache, "thumbnails"), 0700); err != nil {
		return err
	}

	// Only workers touch new records. The previous snapshot remains readable.
	old := l.indexes[f.ID]
	next := make(map[string]*record, len(old))
	var mu sync.Mutex
	jobs := make(chan *record, 2)
	var workers sync.WaitGroup
	var cacheError atomic.Bool
	var fresh atomic.Int64
	for range 2 {
		workers.Go(func() {
			// Linux niceness applies to the current OS thread.
			runtime.LockOSThread()
			defer runtime.UnlockOSThread()
			lowPriority()
			for p := range jobs {
				if ctx.Err() != nil {
					return
				}
				if err := makePhoto(ctx, root, p, l.thumbPath(p)); err != nil {
					if ctx.Err() != nil {
						return
					}
					if errors.Is(err, errCache) {
						cacheError.Store(true)
						continue
					}
					if errors.Is(err, fs.ErrPermission) || errors.Is(err, fs.ErrNotExist) {
						stats.skipped(err)
						continue
					}
					p.Kind = "bad"
					stats.bad.Add(1)
				}
				mu.Lock()
				next[pathKey(p.Path)] = p
				mu.Unlock()
				fresh.Add(1)
				stats.done.Add(1)
			}
		})
	}
	// Show a long import as it grows, at doubling intervals since every update
	// redraws the grid.
	wait, shown, last := 2*time.Second, int64(0), time.Now()
	err = fs.WalkDir(root.FS(), ".", func(name string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if n := fresh.Load(); n > shown && time.Since(last) > wait {
			partial := make(map[string]*record, len(old)+int(n))
			maps.Copy(partial, old)
			mu.Lock()
			maps.Copy(partial, next)
			mu.Unlock()
			l.mu.Lock()
			l.replaceIndex(f.ID, partial)
			l.mu.Unlock()
			stats.updated.Add(1)
			wait, shown, last = wait*2, n, time.Now()
		}
		if err != nil {
			stats.skipped(err)
			return nil
		}
		path := filepath.Join(f.Path, filepath.FromSlash(name))
		if d.IsDir() {
			if name != "." && (strings.HasPrefix(d.Name(), ".") || path == l.cache || !utf8.ValidString(name)) {
				return fs.SkipDir
			}
			return nil
		}
		ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(name), "."))
		if !supported(ext) || !utf8.ValidString(name) {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			stats.skipped(err)
			return nil
		}
		if !mediaFile(path, info.Mode()) {
			return nil
		}
		key := pathKey(path)
		p := &record{Modified: info.ModTime().UnixNano()}
		p.Cloud = info.Mode()&fs.ModeIrregular != 0
		p.Path, p.Ext, p.Size = path, ext, info.Size()
		p.Taken = info.ModTime().Format(time.RFC3339)
		p.ID = fileID(p)
		// A previous folder may already have published this exact file version.
		if cached := l.files[p.ID]; cached != nil {
			var missing error
			if cached.Kind == "image" {
				_, missing = os.Stat(l.thumbPath(cached))
			}
			if missing == nil {
				if cached.Cloud != p.Cloud {
					copy := *cached
					copy.Cloud = p.Cloud
					cached = &copy
				}
				mu.Lock()
				next[key] = cached
				mu.Unlock()
				if !stats.counted[key] {
					stats.counted[key] = true
					stats.seen.Add(1)
					if cached.Kind == "bad" {
						stats.bad.Add(1)
					}
					stats.done.Add(1)
				}
				return nil
			}
		}
		stats.counted[key] = true
		stats.seen.Add(1)
		select {
		case jobs <- p:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	close(jobs)
	workers.Wait()
	if cacheError.Load() {
		return errCache
	}
	if err != nil || ctx.Err() != nil {
		// A canceled walk says nothing about files we haven't reached.
		for path, p := range old {
			if next[path] == nil {
				next[path] = p
			}
		}
	}
	changed := fresh.Load() > 0 || len(next) != len(old)
	records := make([]*record, 0, len(next))
	for path, p := range next {
		if old[path] == nil || *old[path] != *p {
			changed = true
		}
		records = append(records, p)
	}
	if !changed {
		if _, err := os.Stat(filepath.Join(dir, "index.json")); err == nil {
			return nil
		}
	}
	if err := atomicWrite(filepath.Join(dir, "index.json"), func(w io.Writer) error {
		return json.NewEncoder(w).Encode(records)
	}); err != nil {
		return err
	}
	l.mu.Lock()
	l.replaceIndex(f.ID, next)
	l.mu.Unlock()
	stats.updated.Add(1)
	l.clearUnused(old)
	return nil
}
