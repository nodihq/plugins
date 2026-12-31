package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/nodihq/sdk"
)

func hasParent(name string) bool {
	for part := range strings.SplitSeq(name, "/") {
		if part == ".." {
			return true
		}
	}
	return false
}

func drive(s string) bool {
	return len(s) >= 2 && s[1] == ':' && ((s[0] >= 'A' && s[0] <= 'Z') || (s[0] >= 'a' && s[0] <= 'z'))
}

func safe(name string) bool {
	if name == "." || !fs.ValidPath(name) || strings.ContainsAny(name, "\\\x00") {
		return false
	}
	for part := range strings.SplitSeq(name, "/") {
		if drive(part) {
			return false
		}
	}
	return true
}

func validWindows(name string) bool {
	for part := range strings.SplitSeq(name, "/") {
		if strings.ContainsAny(part, "<>:\"|?*") || strings.TrimRight(part, ". ") != part {
			return false
		}
		for _, r := range part {
			if r < 32 {
				return false
			}
		}
		stem, _, _ := strings.Cut(strings.ToUpper(part), ".")
		stem = strings.TrimRight(stem, " ")
		switch stem {
		case "CON", "AUX", "PRN", "NUL", "CONIN$", "CONOUT$":
			return false
		}
		if strings.HasPrefix(stem, "COM") || strings.HasPrefix(stem, "LPT") {
			if strings.Contains(" 1 2 3 4 5 6 7 8 9 ¹ ² ³ ", " "+stem[3:]+" ") {
				return false
			}
		}
	}
	return true
}

func numbered(name string, n int) string {
	ext := path.Ext(name)
	if strings.HasSuffix(strings.ToLower(name), ".tar.gz") {
		ext = name[len(name)-7:]
	}
	if ext == path.Base(name) {
		ext = ""
	}
	return strings.TrimSuffix(name, ext) + " (" + strconv.Itoa(n) + ")" + ext
}

var blocked = errors.New("not a directory")

type target struct {
	*job
	root    *os.Root
	windows bool
	dirs    map[string]bool
}

func (t *target) full(name string) string {
	base := strings.TrimRight(t.Destination, "/")
	if t.windows {
		return strings.TrimRight(base, "\\") + "\\" + strings.ReplaceAll(name, "/", "\\")
	}
	return base + "/" + name
}

func (t *target) call(op string, input any, data any) error {
	b, err := nodi.Devices.Call(t.Context, nodi.DeviceCall{Device: t.Remote, Capability: "system.files", Version: 1, Operation: op, Input: input})
	if err != nil || data == nil {
		return err
	}
	return json.Unmarshal(b, data)
}

func (t *target) existing(name string) (string, error) {
	if t.root != nil {
		info, err := t.root.Lstat(filepath.FromSlash(name))
		if errors.Is(err, fs.ErrNotExist) {
			return "", nil
		}
		if err != nil {
			return "", err
		}
		if info.Mode().Type() == fs.ModeIrregular {
			info, err = diskInfo(t.full(name), info)
			if err != nil {
				return "", err
			}
		}
		return kind(info.Mode()), nil
	}
	var result struct{ Info struct{ Kind string } }
	err := t.call("stat", map[string]string{"path": t.full(name)}, &result)
	if code(err) == nodi.CodeNotFound {
		return "", nil
	}
	return result.Info.Kind, err
}

// stat follows symlinks. Inspect the parent listing before reusing any
// existing remote directory. A link is never accepted as a directory.
func (t *target) remoteDir(name string) error {
	err := t.call("mkdir", map[string]string{"path": t.full(name)}, nil)
	if err == nil {
		return nil
	}
	if code(err) != nodi.CodeFailed && code(err) != nodi.CodeInvalidInput {
		return err
	}
	parent := t.Destination
	if path.Dir(name) != "." {
		parent = t.full(path.Dir(name))
	}
	input := map[string]any{"path": parent}
	for {
		var out struct {
			Entries []struct {
				Name any
				Kind string
			}
			More bool
		}
		if e := t.call("list", input, &out); e != nil {
			return e
		}
		for _, item := range out.Entries {
			if item.Name == path.Base(name) {
				if item.Kind == "dir" {
					return nil
				}
				return blocked
			}
			input["after"] = item.Name
		}
		if !out.More || len(out.Entries) == 0 {
			return err
		}
	}
}

func (t *target) ensure(name string) error {
	if name == "." || t.dirs[name] {
		return nil
	}
	if err := t.ensure(path.Dir(name)); err != nil {
		return err
	}
	if t.root == nil {
		if err := t.remoteDir(name); err != nil {
			return err
		}
	} else {
		n := filepath.FromSlash(name)
		if err := t.root.Mkdir(n, 0755); err != nil {
			if !errors.Is(err, fs.ErrExist) {
				return err
			}
			info, err := t.root.Lstat(n)
			if err != nil {
				return err
			}
			if !info.IsDir() || info.Mode()&fs.ModeSymlink != 0 {
				return blocked
			}
		}
	}
	t.dirs[name] = true
	return nil
}

func (t *target) choose(name string) (dest string, replace bool, err error) {
	typ, err := t.existing(name)
	if err != nil || typ == "" {
		return name, false, err
	}
	if typ == "dir" || typ == "special" {
		return "", false, t.emit("skip", name, "occupied")
	}
	if t.policy == "" {
		if err = t.emit("conflict", name, ""); err != nil {
			return "", false, err
		}
		select {
		case t.policy = <-t.choices:
		case <-t.Done():
			return "", false, t.Err()
		}
	}
	switch t.policy {
	case "replace":
		return name, true, nil
	case "skip":
		return "", false, t.emit("skip", name, "exists")
	}
	for i := 2; ; i++ {
		if err := t.Err(); err != nil {
			return "", false, err
		}
		other := numbered(name, i)
		typ, err := t.existing(other)
		if err != nil || typ == "" {
			return other, false, err
		}
	}
}

func (t *target) write(name string, replace bool, e entry) error {
	src, err := e.open()
	if err != nil {
		return err
	}
	defer src.Close()
	if t.root == nil {
		// The SDK writes to a partial on the destination and commits on Close.
		// Canceling without Close discards that partial even on a checksum error.
		ctx, cancel := context.WithCancel(t.Context)
		defer cancel()
		w, err := nodi.Files.Write(ctx, t.Remote, t.full(name), replace)
		if err != nil {
			return err
		}
		if err = t.copy(w, src); err != nil {
			return err
		}
		if err = t.Err(); err != nil {
			return err
		}
		return w.Close()
	}
	dest := filepath.FromSlash(name)
	tmp := filepath.Join(filepath.Dir(dest), ".archives-"+rand.Text())
	f, err := t.root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer t.root.Remove(tmp)
	defer f.Close()
	if err = t.copy(f, src); err != nil {
		return err
	}
	if err = f.Chmod(0644 | e.mode&0111); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	if !e.mod.IsZero() {
		if err = t.root.Chtimes(tmp, e.mod, e.mod); err != nil {
			return err
		}
	}
	if err = t.Err(); err != nil {
		return err
	}
	if replace {
		return t.root.Rename(tmp, dest)
	}
	// Link and unlink give an atomic no-replace commit, even in a race.
	return publish(t.root, tmp, dest)
}

func publish(root *os.Root, tmp, name string) error {
	err := root.Link(tmp, name)
	if err == nil || errors.Is(err, fs.ErrExist) {
		return err
	}
	// Some filesystems cannot create hard links. Reserve the name first.
	reserve, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	reserve.Close()
	if err = root.Rename(tmp, name); err != nil {
		root.Remove(name)
	}
	return err
}

func (j *job) extract() error {
	if !j.All && len(j.selected) == 0 {
		return invalid
	}
	if j.Folder != "" && (!safe(j.Folder) || strings.Contains(j.Folder, "/")) {
		return invalid
	}
	t := &target{job: j, dirs: map[string]bool{}, windows: drive(j.Destination)}
	if j.Remote == "" {
		if !filepath.IsAbs(j.Destination) {
			return invalid
		}
		t.windows = runtime.GOOS == "windows"
		root, err := os.OpenRoot(j.Destination)
		if err != nil {
			return err
		}
		defer root.Close()
		t.root = root
	} else if !t.windows && !strings.HasPrefix(j.Destination, "/") {
		return invalid
	}
	if t.windows && j.Folder != "" && !validWindows(j.Folder) {
		return invalid
	}

	var links, dirs []entry
	written := make(map[string]string)
	visit := func(e entry) error {
		if !j.All && !j.wanted(e.name) {
			return nil
		}
		if err := j.progress(e.name); err != nil {
			return err
		}
		if e.kind == "unsafe" || !safe(e.name) {
			return j.emit("skip", e.name, "unsafe")
		}
		if t.windows && !validWindows(e.name) {
			return j.emit("failure", e.name, "windows")
		}
		if e.kind == "special" {
			return j.emit("skip", e.name, "special")
		}
		if e.kind == "link" || e.kind == "hardlink" {
			if t.root == nil {
				return j.emit("skip", e.name, "remote")
			}
			if e.target == "" {
				r, err := e.open()
				if err != nil {
					return err
				}
				b, err := io.ReadAll(io.LimitReader(r, 32769))
				r.Close()
				if err != nil {
					return err
				}
				e.target = string(b)
			}
			e.open = nil
			links = append(links, e)
			return nil
		}
		name := path.Join(j.Folder, e.name)
		dir := path.Dir(name)
		if e.kind == "dir" {
			dir = name
		}
		if err := t.ensure(dir); err != nil {
			if err == blocked {
				return j.emit("skip", e.name, "occupied")
			}
			return err
		}
		if e.kind == "dir" {
			if t.root != nil && !e.mod.IsZero() {
				e.open = nil
				dirs = append(dirs, e)
			}
			return nil
		}
		dest, replace, err := t.choose(name)
		if err != nil || dest == "" {
			return err
		}
		start := j.bytes
		if err = t.write(dest, replace, e); err != nil {
			j.bytes = start
			return err
		}
		if t.root != nil {
			written[e.name] = dest
		}
		j.count++
		return nil
	}
	// A wrong key may only be detected at the end of a solid stream.
	// Reopen at the first unfinished entry, preserving the conflict policy.
	completed := 0
	for {
		index := 0
		err := walk(j.Context, j.source, false, func(string, string) {}, func(e entry) error {
			index++
			if index <= completed {
				return nil
			}
			if err := visit(e); err != nil {
				return err
			}
			completed = index
			return nil
		})
		if !errors.Is(err, locked) {
			if err != nil {
				return err
			}
			break
		}
		reason := ""
		if j.Pass != "" {
			reason = "incorrect"
		}
		if err = j.emit("unlock", j.current, reason); err != nil {
			return err
		}
		select {
		case j.Pass = <-j.secrets:
		case <-j.Done():
			return j.Err()
		}
	}
	for _, e := range links {
		if err := t.makeLink(e, written); err != nil {
			return err
		}
	}
	for _, e := range dirs {
		if err := j.Err(); err != nil {
			return err
		}
		if err := t.root.Chtimes(filepath.FromSlash(path.Join(j.Folder, e.name)), e.mod, e.mod); err != nil {
			return err
		}
	}
	return nil
}

func (j *job) wanted(name string) bool {
	for {
		if j.selected[name] {
			return true
		}
		parent := path.Dir(name)
		if parent == name || parent == "." {
			return false
		}
		name = parent
	}
}

// Only create links after all data is in place. Resolve the target inside
// the archive's own namespace before applying the optional outer folder.
func (t *target) makeLink(e entry, written map[string]string) error {
	if err := t.progress(e.name); err != nil {
		return err
	}
	skip := func() error { return t.emit("skip", e.name, "link") }
	if e.target == "" || len(e.target) > 32768 || strings.ContainsAny(e.target, "\\\x00") || strings.HasPrefix(e.target, "/") || drive(e.target) {
		return skip()
	}
	name := path.Join(t.Folder, e.name)
	ref := path.Clean(e.target)
	if e.kind == "link" {
		ref = path.Join(path.Dir(e.name), ref)
	}
	if ref != "." && (!safe(ref) || t.windows && !validWindows(ref)) {
		return skip()
	}
	actual, ok := written[ref]
	if !ok {
		if e.kind == "hardlink" {
			return skip()
		}
		actual = path.Join(t.Folder, ref)
		// Never let an existing link in the destination redirect a target.
		// Missing paths may be filled by another deferred link.
		for part := actual; part != "."; part = path.Dir(part) {
			info, err := t.root.Lstat(filepath.FromSlash(part))
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if err != nil {
				return skip()
			}
			if info.Mode()&fs.ModeSymlink != 0 {
				if _, err = t.root.Stat(filepath.FromSlash(part)); err != nil {
					return skip()
				}
			}
		}
	}
	if err := t.ensure(path.Dir(name)); err != nil {
		if err == blocked {
			return skip()
		}
		return err
	}
	dest, replace, err := t.choose(name)
	if err != nil || dest == "" {
		return err
	}
	dest = filepath.FromSlash(dest)
	tmp := dest
	if replace {
		tmp = filepath.Join(filepath.Dir(dest), ".archives-"+rand.Text())
	}
	actual = filepath.FromSlash(actual)
	if e.kind == "hardlink" {
		info, err := t.root.Lstat(actual)
		if err != nil || !info.Mode().IsRegular() {
			return skip()
		}
		err = t.root.Link(actual, tmp)
		if err != nil {
			return skip()
		}
	} else {
		relative, err := filepath.Rel(filepath.Dir(dest), actual)
		if err != nil {
			return skip()
		}
		if err = t.root.Symlink(relative, tmp); err != nil {
			return skip()
		}
	}
	if replace {
		if err = t.root.Rename(tmp, dest); err != nil {
			t.root.Remove(tmp)
			return err
		}
	}
	t.count++
	return nil
}
