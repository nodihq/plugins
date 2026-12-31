package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/nodihq/sdk"
)

func remove(ctx context.Context, raw json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	var req struct {
		Scan       string
		Parent, ID int
	}
	if json.Unmarshal(raw, &req) != nil || req.ID == 0 || req.ID == 1 {
		return nil, failure(nodi.CodeInvalidInput)
	}
	s, err := lookup(req.Scan)
	if err != nil {
		return nil, err
	}
	if !s.mu.TryLock() {
		return nil, failure(nodi.CodeBusy)
	}
	defer s.mu.Unlock()
	parent := s.folder(req.Parent)
	if parent == nil {
		return nil, failure(nodi.CodeNotFound)
	}
	target := findID(parent.children, req.ID)
	if target == nil {
		// A global top file may belong to its folder's Other files row.
		target = findID(s.largest[:min(largestCount, len(s.largest))], req.ID)
	}
	if target == nil || target.parent != parent {
		return nil, failure(nodi.CodeNotFound)
	}
	if target.Protected {
		return nil, failure(nodi.CodeInvalidInput)
	}

	s.failed = nil
	s.boundaries = mounts()
	dir, err := s.reopen(parent)
	if err != nil {
		s.failed = append(s.failed, issue{Path: target.path(), Reason: reason(err)})
	} else {
		defer dir.Close()
		d := deletion{session: s, ctx: ctx}
		var other *node
		if findID(parent.children, target.ID) == nil {
			other = findID(parent.children, 0)
		}
		d.erase(dir, parent, target.Name, target, other)
		for p := parent; p != nil; p = p.parent {
			p.compact()
		}
		for _, transfer := range d.transfers {
			d.transfer(transfer)
		}
		s.largest = slices.DeleteFunc(s.largest, func(f *node) bool {
			return f.Files == 0 || s.folder(f.parent.ID) == nil
		})
		if len(s.largest) < largestCount && s.folder(1).Files > int64(len(s.largest)) {
			s.refill()
		}
	}
	return json.Marshal(s.summary())
}

// Deleting a large folder can exhaust the reserve. Add candidates from
// the remaining in-memory folder rows without opening any files.
func (s *session) refill() {
	seen := make(map[int]bool)
	var candidates biggest
	for _, file := range s.largest {
		seen[file.ID] = true
		candidates.keep(file, 2*largestCount)
	}
	for _, folder := range s.folders {
		if folder == nil {
			continue
		}
		for _, file := range folder.children {
			if file.ID < 0 && !seen[file.ID] {
				candidates.keep(file, 2*largestCount)
			}
		}
	}
	slices.SortFunc(candidates, bySize)
	s.largest = candidates
}

func findID(nodes []*node, id int) *node {
	for _, n := range nodes {
		if n.ID == id {
			return n
		}
	}
	return nil
}

// Never pass a client-supplied pathname to the filesystem. Re-open every
// ancestor from the verified scan root, checking for replacements and mounts.
func (s *session) reopen(parent *node) (*os.Root, error) {
	root := s.folder(1)
	var chain []*node
	for p := parent; p != root; p = p.parent {
		if p == nil {
			return nil, changed
		}
		chain = append(chain, p)
	}
	dir, info, err := openPath(root.Name)
	if err != nil {
		return nil, err
	}
	if info.fileID != root.fileID {
		dir.Close()
		return nil, changed
	}
	for _, sub := range slices.Backward(chain) {
		if _, _, err := s.check(dir, sub.Name, sub); err != nil {
			dir.Close()
			return nil, err
		}
		next, err := openChild(dir, sub.Name, sub.fileID)
		dir.Close()
		if err != nil {
			return nil, err
		}
		dir = next
	}
	return dir, nil
}

func (s *session) check(dir *os.Root, name string, known *node) (os.FileInfo, metadata, error) {
	path := filepath.Join(dir.Name(), name)
	rel, err := filepath.Rel(s.folder(1).Name, path)
	if err != nil || rel == "." || !filepath.IsLocal(rel) || filepath.Dir(path) == path || s.boundaries[path] {
		return nil, metadata{}, changed
	}
	stat, err := dir.Lstat(name)
	if err != nil {
		return nil, metadata{}, err
	}
	if isLink(stat) {
		if known != nil {
			return nil, metadata{}, changed
		}
		return stat, metadata{}, nil
	}
	meta, err := inspect(dir, name, stat)
	if err != nil {
		return nil, metadata{}, err
	}
	if !s.includes(meta.device) || (known != nil && (meta.fileID != known.fileID || stat.IsDir() != (known.ID > 0))) {
		return nil, metadata{}, changed
	}
	if stat.IsDir() && (known == nil || meta.fileID == s.folder(1).fileID) {
		return nil, metadata{}, changed
	}
	return stat, meta, nil
}

type deletion struct {
	*session
	ctx       context.Context
	transfers []reassign
}

type reassign struct {
	info metadata
	file *node
}

// Another name for a deleted file can still occupy space in the scan.
// Wait until the entire deletion has finished before choosing a surviving name.
func (d *deletion) transfer(move reassign) {
	owner := d.links[move.info.fileID].next
	d.links[move.info.fileID] = owner
	if owner == nil {
		return
	}
	parent := d.folder(owner.folder)
	if parent == nil {
		return
	}
	if move.file != nil {
		f := move.file
		f.Files, f.Name, f.parent = 1, owner.name, parent
		parent.children = append(parent.children, f)
	} else {
		group := findID(parent.children, 0)
		if group == nil {
			group = &node{Name: "Other files"}
			parent.children = append(parent.children, group)
		}
		group.Files++
		group.Size += move.info.allocated
	}
	for p := parent; p != nil; p = p.parent {
		p.compact()
	}
}

func (d *deletion) canceled() error {
	if err := d.ctx.Err(); err != nil {
		return err
	}
	return d.session.ctx.Err()
}

func (d *deletion) erase(dir *os.Root, parent *node, name string, known, other *node) {
	path := filepath.Join(dir.Name(), name)
	if known != nil && known.Protected {
		d.failed = append(d.failed, issue{Path: path, Reason: "Disk root"})
		return
	}
	stat, info, err := d.check(dir, name, known)
	if err == nil && !isLink(stat) && stat.IsDir() {
		child, openErr := openChild(dir, name, known.fileID)
		if openErr != nil {
			err = openErr
		} else {
			err = d.contents(child, known)
			child.Close()
		}
	}
	if err == nil && d.canceled() == nil {
		err = dir.Remove(name)
	}
	if err != nil {
		d.failed = append(d.failed, issue{Path: path, Reason: reason(err)})
		return
	}
	if d.canceled() != nil || isLink(stat) {
		return
	}
	if stat.IsDir() {
		d.folders[known.ID-1] = nil
		d.skipped = slices.DeleteFunc(d.skipped, func(item issue) bool {
			return item.Path == path || strings.HasPrefix(item.Path, path+string(os.PathSeparator))
		})
		known.parent = nil
		return
	}
	if owner := d.links[info.fileID]; owner != nil {
		for prev, link := (*linkOwner)(nil), owner; link != nil; prev, link = link, link.next {
			if link.folder != parent.ID || link.name != name {
				continue
			}
			if prev != nil {
				prev.next = link.next
				return
			}
			// Keep a sentinel until all other names in the subtree have
			// been removed so we only deduct the original owner's bytes.
			owner.folder = 0
			if link.next != nil {
				d.transfers = append(d.transfers, reassign{info, known})
			}
			break
		}
	}
	if known != nil {
		known.Files = 0
	}
	if other != nil && other.Files > 0 && stat.Mode().IsRegular() {
		other.Files--
		other.Size = max(0, other.Size-info.allocated)
	}
}

func (d *deletion) contents(dir *os.Root, folder *node) error {
	known := make(map[string]*node, len(folder.children))
	other := findID(folder.children, 0)
	grouped := make(map[string]*node)
	if other != nil {
		for _, file := range d.largest {
			if file.parent == folder {
				grouped[file.Name] = file
			}
		}
	}
	for _, child := range folder.children {
		if child.ID != 0 {
			known[child.Name] = child
		}
	}
	before := len(d.failed)
	err := eachName(dir, func(name string) error {
		if err := d.canceled(); err != nil {
			return err
		}
		if item := known[name]; item != nil {
			d.erase(dir, folder, name, item, nil)
		} else {
			d.erase(dir, folder, name, grouped[name], other)
		}
		return nil
	})
	folder.compact()
	if err == nil && len(d.failed) != before {
		return errors.New("folder is not empty")
	}
	return err
}

// Recompute only touched folders from surviving cached entries. A failed
// recursive deletion can leave some of its children in place.
func (folder *node) compact() {
	folder.children = slices.DeleteFunc(folder.children, func(n *node) bool {
		if n.ID > 0 {
			return n.parent == nil
		}
		return n.Files == 0
	})
	folder.Files, folder.Size = 0, 0
	for _, child := range folder.children {
		folder.Files += child.Files
		folder.Size += child.Size
	}
	slices.SortFunc(folder.children, bySize)
}
