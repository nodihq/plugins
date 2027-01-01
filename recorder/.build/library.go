package main

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"unicode/utf8"

	"github.com/mewkiz/flac"
	"github.com/nodihq/sdk"
)

var folderMu sync.Mutex
var folderVersion = token()

func folder(ctx context.Context) (string, error) {
	b, err := nodi.Local.Get(ctx, "folder")
	if err != nil {
		return "", err
	}
	var dir string
	if json.Unmarshal(b, &dir) == nil && filepath.IsAbs(dir) {
		return dir, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", errors.New("The home folder is unavailable.")
	}
	return filepath.Join(home, "Recordings"), nil
}
func setFolder(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
	var req struct{ Path string }
	if parse(raw, &req) != nil || !filepath.IsAbs(req.Path) || strings.HasPrefix(req.Path, `\\`) {
		return nil, invalid
	}
	dir, err := filepath.EvalSymlinks(req.Path)
	if err != nil {
		return nil, fileError(err)
	}
	info, err := os.Stat(dir)
	if err != nil {
		return nil, fileError(err)
	}
	if !info.IsDir() {
		return nil, fail(nodi.CodeInvalidInput, "Choose a folder.")
	}
	folderMu.Lock()
	defer folderMu.Unlock()
	if err = nodi.Local.Set(ctx, "folder", dir); err != nil {
		return nil, err
	}
	folderVersion = token()
	recMu.Lock()
	activityFeed.send(object{"refresh": true})
	recMu.Unlock()
	return nil, nil
}
func fileError(err error) error {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return fail(nodi.CodeNotFound, "The file or folder no longer exists.")
	case errors.Is(err, fs.ErrExist):
		return errors.New("That name is already in use.")
	case errors.Is(err, fs.ErrPermission):
		return errors.New("Access to the recordings folder was denied.")
	}
	return errors.New("Could not access this recording.")
}
func localName(s string) bool {
	return filepath.IsLocal(s) && utf8.ValidString(s) && !strings.ContainsAny(s, "/\x00") &&
		(filepath.Separator == '/' || !strings.ContainsAny(s, `\:`))
}
func validName(s string) bool {
	ext := strings.ToLower(filepath.Ext(s))
	return (ext == ".flac" || ext == ".wav") && localName(s)
}

func renameFile(root *os.Root, info fs.FileInfo, from, to string) error {
	badName := fail(nodi.CodeInvalidInput, "The file name contains characters that are not allowed.")
	if !localName(to) || (filepath.Separator == '\\' && (strings.ContainsAny(to, `<>"|?*`) ||
		strings.IndexFunc(to, func(r rune) bool { return r < 32 }) >= 0)) {
		return badName
	}
	if !strings.EqualFold(filepath.Ext(from), filepath.Ext(to)) {
		return fail(nodi.CodeInvalidInput, "Keep the original file extension.")
	}
	target, err := root.Lstat(to)
	if err == nil && !os.SameFile(info, target) {
		return fileError(fs.ErrExist)
	}
	if err == nil || errors.Is(err, fs.ErrNotExist) {
		err = root.Rename(from, to)
	}
	if errors.Is(err, syscall.EINVAL) {
		return badName
	}
	if err != nil {
		return fileError(err)
	}
	return nil
}
func active(info fs.FileInfo) bool {
	recMu.Lock()
	defer recMu.Unlock()
	for _, r := range recordings {
		f, err := os.Stat(filepath.Join(r.Folder, r.Name))
		if err == nil && os.SameFile(info, f) {
			return true
		}
	}
	return false
}
func fileEdit(remove bool) handler {
	return func(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
		var req struct{ Name, To, Version string }
		if parse(raw, &req) != nil || !validName(req.Name) {
			return nil, invalid
		}
		folderMu.Lock()
		defer folderMu.Unlock()
		if req.Version != folderVersion {
			return nil, errors.New("The recordings folder changed. Refresh the list.")
		}
		dir, err := folder(ctx)
		if err != nil {
			return nil, err
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			return nil, fileError(err)
		}
		defer root.Close()
		info, err := root.Lstat(req.Name)
		if err != nil {
			return nil, fileError(err)
		}
		if !info.Mode().IsRegular() {
			return nil, invalid
		}
		if active(info) {
			return nil, fail(nodi.CodeBusy, "Stop recording first.")
		}
		if remove {
			if err = root.Remove(req.Name); err != nil {
				return nil, fileError(err)
			}
		} else if err = renameFile(root, info, req.Name, req.To); err != nil {
			return nil, err
		}
		recMu.Lock()
		activityFeed.send(object{"refresh": true})
		recMu.Unlock()
		return nil, nil
	}
}

func duration(root *os.Root, name string) float64 {
	f, err := root.Open(name)
	if err != nil {
		return 0
	}
	defer f.Close()
	if strings.EqualFold(filepath.Ext(name), ".flac") {
		s, err := flac.New(f)
		if err == nil && s.Info.SampleRate > 0 {
			return float64(s.Info.NSamples) / float64(s.Info.SampleRate)
		}
	} else if data, err := waveHeader(f); err == nil {
		return float64(data.size) / float64(data.align*data.rate)
	}
	return 0
}

func listFiles(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
	var req struct{ Offset int }
	if parse(raw, &req) != nil || req.Offset < 0 {
		return nil, invalid
	}
	folderMu.Lock()
	dir, err := folder(ctx)
	version := folderVersion
	folderMu.Unlock()
	if err != nil {
		return nil, err
	}
	result := object{"folder": dir, "version": version, "entries": []object{}, "more": false}
	root, err := os.OpenRoot(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return result, nil
	}
	if err != nil {
		return nil, fileError(err)
	}
	defer root.Close()
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return nil, fileError(err)
	}
	files := []fs.FileInfo{}
	for _, entry := range entries {
		if !validName(entry.Name()) || !entry.Type().IsRegular() {
			continue
		}
		info, err := entry.Info()
		if err == nil && info.Mode().IsRegular() {
			files = append(files, info)
		}
	}
	sort.SliceStable(files, func(i, j int) bool { return files[i].ModTime().After(files[j].ModTime()) })
	start := min(len(files), req.Offset)
	end := min(start+40, len(files))
	page := []object{}
	for _, f := range files[start:end] {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		page = append(page, object{"name": f.Name(), "time": f.ModTime().UnixMilli(), "size": f.Size(), "duration": duration(root, f.Name()), "active": active(f)})
	}
	result["entries"] = page
	result["more"] = end < len(files)
	return result, nil
}
