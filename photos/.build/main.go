// Photos keeps each device's folder selection and derived media catalog local.
package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"

	"github.com/nodihq/sdk"
)

type folder struct {
	ID   string `json:"id"`
	Path string `json:"path"`
}

type item struct {
	ID    string `json:"id"`
	Taken string `json:"taken"`
	Kind  string `json:"kind"`
	Ext   string `json:"ext"`
}

type detail struct {
	item
	Path        string `json:"path"`
	Size        int64  `json:"size"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	Camera      string `json:"camera"`
	Lens        string `json:"lens"`
	Aperture    string `json:"aperture"`
	Shutter     string `json:"shutter"`
	ISO         string `json:"iso"`
	GPS         string `json:"gps"`
	Orientation int    `json:"orientation"`
	Cloud       bool   `json:"cloud,omitempty"`
}

type record struct {
	detail
	Modified int64 `json:"modified"`
}

type month struct {
	Month string `json:"month"`
	Count int    `json:"count"`
}

type request struct {
	ID, Path, Month, Folder string
	IDs                     []string
	Offset                  int
}

type library struct {
	mu      sync.RWMutex
	cache   string
	folders []folder
	// Folder membership is independent of the device-wide file and thumbnail IDs.
	indexes map[string]map[string]*record
	files   map[string]*record
	// Empty folder ID selects the combined view.
	pages    map[string]map[string][]item
	totals   map[string][]month
	scanLock sync.Mutex
	cancel   context.CancelFunc
}

func main() {
	runtime.GOMAXPROCS(min(2, runtime.GOMAXPROCS(0)))
	var lib library
	for _, op := range []string{"folders", "add", "remove", "scan", "months", "page", "detail", "thumbnails", "preview"} {
		err := nodi.On(op, func(ctx context.Context, raw json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
			var req request
			if json.Unmarshal(raw, &req) != nil || req.Offset < 0 {
				return nil, failure(nodi.CodeInvalidInput)
			}
			if err := lib.load(ctx); err != nil {
				return nil, err
			}
			switch op {
			case "add", "remove":
				return lib.configure(ctx, op, req)
			case "scan":
				return nil, lib.scan(ctx, call)
			case "thumbnails":
				return nil, lib.thumbnails(ctx, req.IDs, call.Write)
			case "preview", "detail":
				lib.mu.RLock()
				photo := lib.files[req.ID]
				lib.mu.RUnlock()
				if photo == nil {
					return nil, failure(nodi.CodeNotFound)
				}
				if err := checkPath(photo.Path, false); err != nil {
					return nil, err
				}
				if op == "preview" {
					return nil, preview(ctx, photo, call.Write)
				}
				return json.Marshal(photo.detail)
			}
			lib.mu.RLock()
			defer lib.mu.RUnlock()
			switch op {
			case "folders":
				return page("folders", lib.folders, req.Offset, 4)
			case "months":
				return page("months", lib.totals[req.Folder], req.Offset, 1024)
			default:
				return page("items", lib.pages[req.Folder][req.Month], req.Offset, 1024)
			}
		})
		if err != nil {
			panic(err)
		}
	}
	if nodi.Main() != nil {
		os.Exit(1)
	}
}

func failure(code string) error {
	return &nodi.Error{Code: code, Message: "Photos could not complete this request."}
}

func page[T any](key string, data []T, offset, limit int) (json.RawMessage, error) {
	if data == nil {
		data = []T{}
	}
	offset = min(offset, len(data))
	end := min(offset+limit, len(data))
	return json.Marshal(map[string]any{key: data[offset:end], "more": end < len(data)})
}

// Reject links in the selected root and in any parent of a file being opened.
func checkPath(path string, dir bool) error {
	if !filepath.IsAbs(path) || len(path) > 32768 || strings.HasPrefix(filepath.ToSlash(path), "//") {
		return failure(nodi.CodeInvalidInput)
	}
	for {
		info, err := os.Lstat(path)
		if errors.Is(err, fs.ErrNotExist) {
			return failure(nodi.CodeNotFound)
		}
		if err != nil {
			return failure(nodi.CodeDenied)
		}
		if info.Mode()&fs.ModeSymlink != 0 || (dir && !info.IsDir()) || (!dir && !mediaFile(path, info.Mode())) {
			return failure(nodi.CodeInvalidInput)
		}
		parent := filepath.Dir(path)
		if parent == path {
			return nil
		}
		path, dir = parent, true
	}
}

func (l *library) load(ctx context.Context) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.files != nil {
		return nil
	}
	raw, err := nodi.Local.Get(ctx, "folders")
	if err != nil {
		return err
	}
	if raw != nil {
		if err = json.Unmarshal(raw, &l.folders); err != nil {
			return err
		}
	}
	l.cache = os.Getenv("NODI_PLUGIN_DATA_DIR")
	if !filepath.IsAbs(l.cache) {
		return errors.New("NODI_PLUGIN_DATA_DIR must be an absolute path")
	}
	l.indexes = make(map[string]map[string]*record)
	for _, f := range l.folders {
		index, err := os.Open(filepath.Join(l.cache, f.ID, "index.json"))
		if err != nil {
			continue
		}
		var records []*record
		err = json.NewDecoder(index).Decode(&records)
		index.Close()
		if err != nil {
			continue
		}
		l.indexes[f.ID] = make(map[string]*record, len(records))
		for _, p := range records {
			if p == nil || !validRecord(p, f.Path) {
				continue
			}
			l.indexes[f.ID][pathKey(p.Path)] = p
		}
	}
	l.reindex()
	return nil
}

func validRecord(p *record, root string) bool {
	rel, err := filepath.Rel(root, p.Path)
	return err == nil && filepath.IsLocal(rel) && filepath.Clean(p.Path) == p.Path &&
		len(p.Taken) >= 19 && len(p.Taken) <= 32 && p.ID == fileID(p) && supported(p.Ext)
}

// Published records stay immutable while a new scan is in progress.
func (l *library) reindex() {
	l.files = make(map[string]*record)
	l.pages = make(map[string]map[string][]item)
	l.totals = make(map[string][]month)
	seen := make(map[string]bool)
	l.pages[""] = make(map[string][]item)
	for _, f := range l.folders {
		l.pages[f.ID] = make(map[string][]item)
		for path, p := range l.indexes[f.ID] {
			l.files[p.ID] = p
			key := p.Taken[:7]
			l.pages[f.ID][key] = append(l.pages[f.ID][key], p.item)
			if !seen[path] {
				seen[path] = true
				l.pages[""][key] = append(l.pages[""][key], p.item)
			}
		}
	}
	for id, months := range l.pages {
		for key, list := range months {
			slices.SortFunc(list, func(a, b item) int {
				if c := strings.Compare(b.Taken[:19], a.Taken[:19]); c != 0 {
					return c
				}
				return strings.Compare(a.ID, b.ID)
			})
			l.totals[id] = append(l.totals[id], month{key, len(list)})
		}
		slices.SortFunc(l.totals[id], func(a, b month) int { return strings.Compare(b.Month, a.Month) })
	}
}

func (l *library) configure(ctx context.Context, op string, r request) (json.RawMessage, error) {
	if op == "add" {
		r.Path = filepath.Clean(r.Path)
		if err := checkPath(r.Path, true); err != nil {
			return nil, err
		}
		rel, _ := filepath.Rel(l.cache, r.Path)
		if strings.HasPrefix(filepath.Base(r.Path), ".") || filepath.IsLocal(rel) {
			return nil, failure(nodi.CodeInvalidInput)
		}
	}
	// No scanner may write a thumbnail after its folder has been forgotten.
	l.mu.Lock()
	if l.cancel != nil {
		l.cancel()
	}
	l.mu.Unlock()
	l.scanLock.Lock()
	defer l.scanLock.Unlock()
	folders := slices.Clone(l.folders)
	if op == "add" {
		for _, f := range folders {
			if f.Path == r.Path || runtime.GOOS == "windows" && strings.EqualFold(f.Path, r.Path) {
				return json.Marshal(map[string]string{"id": f.ID})
			}
		}
		r.ID = rand.Text()
		folders = append(folders, folder{r.ID, r.Path})
	} else {
		i := slices.IndexFunc(folders, func(f folder) bool { return f.ID == r.ID })
		if i < 0 {
			return nil, failure(nodi.CodeNotFound)
		}
		folders = slices.Delete(folders, i, i+1)
	}
	if err := nodi.Local.Set(ctx, "folders", folders); err != nil {
		return nil, err
	}
	l.mu.Lock()
	l.folders = folders
	if op == "add" {
		l.mu.Unlock()
		return json.Marshal(map[string]string{"id": r.ID})
	}
	old := l.replaceIndex(r.ID, nil)
	l.mu.Unlock()
	l.clearUnused(old)
	return nil, os.RemoveAll(filepath.Join(l.cache, r.ID))
}

// The caller holds mu to publish the index and its views together.
func (l *library) replaceIndex(folderID string, next map[string]*record) map[string]*record {
	old := l.indexes[folderID]
	if next == nil {
		delete(l.indexes, folderID)
	} else {
		l.indexes[folderID] = next
	}
	l.reindex()
	return old
}

// Hold scanLock through cleanup so another scan cannot recreate a retired
// thumbnail in between the reference check and removal.
func (l *library) clearUnused(old map[string]*record) {
	for _, p := range old {
		if p.Kind == "image" && l.files[p.ID] == nil {
			os.Remove(l.thumbPath(p))
		}
	}
}

func (l *library) thumbPath(p *record) string {
	return filepath.Join(l.cache, "thumbnails", p.ID+".jpg")
}

// Each requested ID has a big-endian length followed by exactly that many bytes.
// A missing cache entry has length zero. SDK chunks need not align with frames.
func (l *library) thumbnails(ctx context.Context, ids []string, w io.Writer) error {
	for _, id := range ids {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		l.mu.RLock()
		p := l.files[id]
		l.mu.RUnlock()
		var data []byte
		if p != nil && p.Kind == "image" {
			data, _ = os.ReadFile(l.thumbPath(p))
		}
		if err := binary.Write(w, binary.BigEndian, uint32(len(data))); err != nil {
			return err
		}
		if _, err := w.Write(data); err != nil {
			return err
		}
	}
	return nil
}
