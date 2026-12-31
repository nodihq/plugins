package main

import (
	"cmp"
	"container/heap"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

const (
	perFolder    = 16
	largestCount = 200
)

// Positive IDs index folders, negative IDs identify files and zero groups
// the files omitted from a folder. Paths are assembled only on demand.
type node struct {
	ID        int    `json:"id"`
	Name      string `json:"name"`
	Size      int64  `json:"size"`
	Files     int64  `json:"files"`
	Modified  int64  `json:"modified,omitempty"`
	Protected bool   `json:"protected,omitempty"`
	fileID
	parent   *node
	children []*node
}

func (n *node) path() string {
	var parts []string
	for ; n != nil; n = n.parent {
		parts = append(parts, n.Name)
	}
	slices.Reverse(parts)
	return filepath.Join(parts...)
}

func bySize(a, b *node) int {
	if order := cmp.Compare(b.Size, a.Size); order != 0 {
		return order
	}
	return cmp.Compare(a.Name, b.Name)
}

type biggest []*node

func (h biggest) Len() int           { return len(h) }
func (h biggest) Less(i, j int) bool { return bySize(h[i], h[j]) > 0 }
func (h biggest) Swap(i, j int)      { h[i], h[j] = h[j], h[i] }
func (h *biggest) Push(x any)        { *h = append(*h, x.(*node)) }
func (h *biggest) Pop() any {
	last := len(*h) - 1
	v := (*h)[last]
	*h = (*h)[:last]
	return v
}

func (h *biggest) keep(file *node, limit int) {
	if len(*h) < limit {
		heap.Push(h, file)
	} else if bySize(file, (*h)[0]) < 0 {
		(*h)[0] = file
		heap.Fix(h, 0)
	}
}

type issue struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
	folder bool
}

type linkOwner struct {
	folder int
	name   string
	next   *linkOwner
}

type session struct {
	mu              sync.RWMutex
	ctx             context.Context
	stop            context.CancelFunc
	token           string
	device          uint64
	dataRoot        *fileID
	folders         []*node
	largest         biggest
	links           map[fileID]*linkOwner
	skipped, failed []issue
	boundaries      map[string]bool
}

func (s *session) folder(id int) *node {
	if id < 1 || id > len(s.folders) {
		return nil
	}
	return s.folders[id-1]
}

type progress struct {
	Scan           string   `json:"scan"`
	Root           *node    `json:"root"`
	Space          capacity `json:"space"`
	Skipped        int      `json:"skipped"`
	SkippedFolders int      `json:"skippedFolders"`
	Failed         int      `json:"failed"`
}

func (s *session) summary() progress {
	p := progress{Scan: s.token, Root: s.folder(1), Space: diskSpace(s.folder(1).Name), Skipped: len(s.skipped), Failed: len(s.failed)}
	for _, item := range s.skipped {
		if item.folder {
			p.SkippedFolders++
		}
	}
	return p
}

type scanner struct {
	*session
	out      *json.Encoder
	next     time.Time
	visited  int64
	size     int64
	space    capacity
	backing  *node
	seenData map[uint64]bool
}

const dataVolume = "/System/Volumes/Data"

// macOS exposes parts of its writable startup volume through firmlinks at
// familiar locations such as /Users. Only a scan of / includes both volumes.
func (w *scanner) includeDataVolume(root *os.Root) {
	// Identifying the volume only needs metadata, even if its mount point
	// cannot be listed by the current user.
	name := dataVolume[1:]
	stat, err := root.Lstat(name)
	if err != nil {
		w.skip(dataVolume, err, true)
		return
	}
	if !stat.IsDir() || isLink(stat) {
		return
	}
	info, err := inspect(root, name, stat)
	if err != nil {
		w.skip(dataVolume, err, true)
		return
	}
	w.dataRoot = &info.fileID
	w.seenData = make(map[uint64]bool)
}

// Visit the backing mount last, so a firmlink always wins regardless of
// directory iteration order. Only directories on the Data volume need a set.
func (w *scanner) walkBacking() {
	dir, info, err := openPath(dataVolume)
	if err == nil {
		defer dir.Close()
		if info.fileID != w.backing.fileID {
			err = changed
		} else {
			err = w.walk(dir, w.backing)
		}
	}
	if err != nil {
		w.skip(dataVolume, err, true)
	}
	for parent := w.backing.parent; parent != nil; parent = parent.parent {
		parent.compact()
	}
}

func (s *session) includes(device uint64) bool {
	return device == s.device || s.dataRoot != nil && device == s.dataRoot.device
}

func (w *scanner) report(path string) error {
	w.next = time.Now().Add(250 * time.Millisecond)
	return w.out.Encode(map[string]any{
		"path": path, "size": w.size, "files": w.visited,
		"space": w.space, "skipped": len(w.skipped),
	})
}

func (w *scanner) walk(dir *os.Root, folder *node) error {
	var files biggest
	var other node
	other.Name = "Other files"
	err := eachName(dir, func(name string) error {
		if err := w.ctx.Err(); err != nil {
			return err
		}
		if time.Now().After(w.next) {
			if err := w.report(dir.Name()); err != nil {
				return err
			}
		}
		stat, err := dir.Lstat(name)
		if err != nil {
			w.skip(filepath.Join(dir.Name(), name), err, false)
			return nil
		}
		if isLink(stat) || (!stat.IsDir() && !stat.Mode().IsRegular()) {
			return nil
		}
		info, err := inspect(dir, name, stat)
		if err != nil {
			w.skip(filepath.Join(dir.Name(), name), err, stat.IsDir())
			return nil
		}
		if !w.includes(info.device) {
			return nil
		}
		if stat.IsDir() {
			path := filepath.Join(dir.Name(), name)
			if w.boundaries[path] {
				return nil
			}
			if w.dataRoot != nil && info.device == w.dataRoot.device {
				if w.seenData[info.inode] {
					return nil
				}
				w.seenData[info.inode] = true
			}
			child := &node{ID: len(w.folders) + 1, Name: name, fileID: info.fileID, parent: folder}
			w.folders = append(w.folders, child)
			folder.children = append(folder.children, child)
			if w.dataRoot != nil && info.fileID == *w.dataRoot {
				child.Protected = true
				w.backing = child
				return nil
			}
			sub, err := openChild(dir, name, info.fileID)
			if err == nil {
				err = w.walk(sub, child)
				sub.Close()
			}
			if err != nil {
				if w.ctx.Err() != nil {
					return w.ctx.Err()
				}
				w.skip(path, err, true)
			}
			folder.Size += child.Size
			folder.Files += child.Files
			return nil
		}

		if info.multiple {
			if first := w.links[info.fileID]; first != nil {
				first.next = &linkOwner{folder.ID, name, first.next}
				return nil
			}
			w.links[info.fileID] = &linkOwner{folder.ID, name, nil}
		}
		w.visited++
		w.size += info.allocated
		other.Files++
		other.Size += info.allocated
		file := &node{ID: -int(w.visited), Name: name, Size: info.allocated, Files: 1,
			Modified: stat.ModTime().UnixMilli(), fileID: info.fileID, parent: folder}
		files.keep(file, perFolder)
		// Keep a reserve so deleting entries can promote the next largest.
		w.largest.keep(file, 2*largestCount)
		return nil
	})
	folder.Size += other.Size
	folder.Files += other.Files
	folder.children = append(folder.children, files...)
	for _, f := range files {
		other.Files--
		other.Size -= f.Size
	}
	if other.Files > 0 {
		folder.children = append(folder.children, &other)
	}
	slices.SortFunc(folder.children, bySize)
	return err
}

func (w *scanner) skip(path string, err error, folder bool) {
	if !errors.Is(err, os.ErrNotExist) {
		w.skipped = append(w.skipped, issue{path, reason(err), folder})
	}
}

func reason(err error) string {
	switch {
	case errors.Is(err, os.ErrPermission):
		return "Permission denied"
	case errors.Is(err, os.ErrNotExist):
		return "No longer exists"
	case errors.Is(err, changed):
		return "Changed since the scan"
	default:
		return "Access failed"
	}
}
