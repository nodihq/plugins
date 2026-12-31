package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/nodihq/sdk"
)

func (j *job) backup() error {
	t := j.task
	j.current = t.From.Path
	if err := t.validate(j.ctx); err != nil {
		return err
	}
	if err := j.preflight(); err != nil {
		var e *nodi.Error
		j.offline = errors.As(err, &e) && (e.Code == nodi.CodeUnavailable || e.Code == nodi.CodeTimeout)
		return errors.New("Cannot read the source folder. " + reason(err))
	}
	if err := t.To.checkFolder(j.ctx); err != nil {
		return errors.New("Cannot open the backup folder. " + reason(err))
	}
	err := j.walk(t.From, t.To, "", false)
	// Only finished version directories owned by this task are eligible for
	// expiration. Never age out a copy left behind by a failed rollback.
	if j.versionRoot.Path != "" && j.Recovery == "" {
		if saveErr := nodi.Local.Set(j.owner, j.prefix+"version."+j.stamp, t.To.Path); saveErr != nil {
			j.failure(j.stamp, saveErr)
		}
	}
	if err == nil {
		err = j.ctx.Err()
	}
	if err != nil {
		return err
	}
	// Files that failed do not stop this, or one locked file would keep every old version.
	if err = j.preflight(); err != nil {
		return err
	}
	return j.prune()
}

func (j *job) preflight() error {
	src := j.task.From
	if err := src.checkFolder(j.ctx); err != nil {
		return err
	}
	// Check every page before creating even an empty destination folder.
	return src.eachPage(j.ctx, func([]info) error { return j.ctx.Err() })
}

func (j *job) indexKey(rel string, page int) string {
	t := j.task
	digest := sha256.Sum256([]byte(strings.Join([]string{t.From.Device, t.From.Path, t.To.Path, rel}, "\x00")))
	return j.prefix + "i." + hex.EncodeToString(digest[:]) + "." + strconv.Itoa(page)
}

func (j *job) walk(src, dst place, rel string, create bool) error {
	c := cursor{dir: dst}
	number := 0
	return src.eachPage(j.ctx, func(entries []info) error {
		if err := j.check(); err != nil {
			return err
		}
		if create {
			if err := dst.mkdir(j.ctx); err != nil {
				return err
			}
			create = false
		}
		index := map[string]record{}
		key := j.indexKey(rel, number)
		number++
		if !j.Restore {
			if err := readLocal(j.ctx, key, &index); err != nil {
				return err
			}
		}
		dirty := false
		kept := make(map[string]record)
		for _, i := range entries {
			if err := j.check(); err != nil {
				return err
			}
			name, ok := i.Name.(string)
			path := relative(rel, displayName(i.Name))
			j.current = path
			switch {
			case i.Kind == "link":
				j.record(path, "Symbolic link", true)
				continue
			case i.Kind != "file" && i.Kind != "dir":
				j.record(path, "Special file", true)
				continue
			case ok && reserved(name):
				j.record(path, "Backup metadata", true)
				continue
			case !ok || !src.accepts(name) || !dst.accepts(name):
				j.failure(path, invalidName)
				continue
			}
			old, err := c.lookup(j.ctx, name)
			if err != nil {
				return err
			}
			if i.Kind == "dir" {
				if old.Kind != "" && old.Kind != "dir" {
					err = conflict
				} else {
					err = j.walk(src.child(name), dst.child(name), path, old.Kind == "")
				}
			} else {
				before, exists := index[name]
				err = j.copyFile(src.child(name), dst, path, name, i, old, index)
				if rec, ok := index[name]; ok {
					kept[name] = rec
				}
				if !j.Restore && err == nil && (!exists || before != index[name]) {
					dirty = true
				}
			}
			if err != nil {
				if j.Recovery != "" {
					return err
				}
				j.failure(path, err)
				if stop := j.check(); stop != nil {
					return stop
				}
			}
		}
		if dirty || len(index) != len(kept) {
			if err := nodi.Local.Set(j.owner, key, kept); err != nil {
				j.failure(rel, err)
			}
		}
		return nil
	})
}

func (j *job) prune() error {
	t := j.task
	i, err := t.To.lookup(j.ctx, versions)
	if err != nil || i.Kind == "" {
		return err
	}
	if i.Kind != "dir" {
		return unsafePath
	}
	root := t.To.child(versions)
	now := time.Now().UTC()
	return root.eachPage(j.ctx, func(items []info) error {
		for _, i := range items {
			name, ok := i.Name.(string)
			if !ok || i.Kind != "dir" || !validStamp(name) {
				continue
			}
			at, _ := time.Parse(stampLayout, name)
			if now.Sub(at)/(24*time.Hour) < time.Duration(t.Days) {
				continue
			}
			key := j.prefix + "version." + name
			var owner string
			if err := readLocal(j.ctx, key, &owner); err != nil {
				return err
			}
			if owner != t.To.Path {
				continue
			}
			j.current = relative(versions, name)
			if err := expire(j.ctx, root.child(name)); err != nil {
				j.failure(j.current, err)
				continue
			}
			if err := nodi.Local.Remove(j.ctx, key); err != nil {
				return err
			}
		}
		return nil
	})
}

// system.files.remove only removes files and empty directories. Descend
// through real directories and leave any unexpected link or special file.
func expire(ctx context.Context, dir place) error {
	err := dir.eachPage(ctx, func(items []info) error {
		for _, i := range items {
			name, ok := i.Name.(string)
			if !ok || !dir.accepts(name) {
				return invalidName
			}
			p := dir.child(name)
			var err error
			switch i.Kind {
			case "dir":
				err = expire(ctx, p)
			case "file":
				err = p.remove(ctx)
			default:
				return unsafePath
			}
			if err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	return dir.remove(ctx)
}

func (j *job) restore() error {
	t := j.task
	s := t.Restore
	if err := s.validate(t); err != nil {
		return err
	}
	root := t.To
	if err := root.checkFolder(j.ctx); err != nil {
		return err
	}
	if s.Version != "" {
		for _, name := range []string{versions, s.Version} {
			item, err := root.lookup(j.ctx, name)
			if err != nil {
				return err
			}
			if item.Kind != "dir" {
				return missing
			}
			root = root.child(name)
		}
	}
	if err := s.To.checkFolder(j.ctx); err != nil {
		return err
	}
	for _, rel := range s.Paths {
		if err := j.check(); err != nil {
			return err
		}
		j.current = rel
		if err := j.restoreOne(root, rel, *s); err != nil {
			if j.Recovery != "" {
				return err
			}
			j.failure(rel, err)
		}
	}
	return nil
}

func (j *job) restoreOne(src place, rel string, s selection) error {
	var item info
	parts := strings.Split(rel, "/")
	for n, name := range parts {
		var err error
		item, err = src.lookup(j.ctx, name)
		if err != nil {
			return err
		}
		if item.Kind == "" {
			return missing
		}
		if item.Kind == "link" || item.Kind == "other" {
			j.record(rel, "Link or special file", true)
			return nil
		}
		if n < len(parts)-1 && item.Kind != "dir" {
			return unsafePath
		}
		src = src.child(name)
	}
	name := parts[len(parts)-1]
	if !s.To.accepts(name) {
		return invalidName
	}
	target := name
	var old info
	for n := 2; ; n++ {
		var err error
		old, err = s.To.lookup(j.ctx, target)
		if err != nil {
			return err
		}
		if old.Kind == "" {
			// A case-insensitive target may already have another spelling.
			_, err = s.To.child(target).stat(j.ctx)
			var e *nodi.Error
			if errors.As(err, &e) && e.Code == nodi.CodeNotFound {
				break
			}
			if err != nil {
				return err
			}
			if s.Replace {
				return conflict
			}
		} else if s.Replace {
			break
		}
		stem, ext := name, ""
		if dot := strings.LastIndex(name, "."); dot > 0 && item.Kind == "file" {
			stem, ext = name[:dot], name[dot:]
		}
		target = stem + " (" + strconv.Itoa(n) + ")" + ext
	}
	if item.Kind == "dir" {
		if old.Kind != "" && old.Kind != "dir" {
			return conflict
		}
		return j.walk(src, s.To.child(target), rel, old.Kind == "")
	}
	if item.Kind != "file" {
		return unsafePath
	}
	return j.copyFile(src, s.To, rel, target, item, old, nil)
}
