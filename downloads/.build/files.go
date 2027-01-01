package main

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/nodihq/sdk"
)

var changed = errors.New("The download file has been replaced.")
var network = errors.New("The connection was interrupted.")
var reserved = regexp.MustCompile(`(?i)^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)`)

func pathError(err error) error {
	switch {
	case errors.Is(err, os.ErrNotExist):
		return missing
	case errors.Is(err, os.ErrPermission):
		return &nodi.Error{Code: nodi.CodeDenied, Message: "Permission denied."}
	default:
		return errors.New("Could not access the download folder.")
	}
}

func describe(err error) string {
	var response *httpFailure
	switch {
	case errors.Is(err, os.ErrNotExist):
		return "The file or folder is missing."
	case errors.Is(err, os.ErrPermission):
		return "Permission denied. Check the download folder."
	case err == network || err == storageFailure || err == changed || err == badTorrent || err == peerFailure:
		return err.Error()
	case errors.As(err, &response):
		return response.Error()
	default:
		return "Could not save the file. Check the folder and free space."
	}
}

func cleanName(name string) string {
	name = path.Base(strings.ReplaceAll(name, "\\", "/"))
	windows := runtime.GOOS == "windows"
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf) || r == '/' || windows && strings.ContainsRune(`<>:"|?*`, r) {
			return -1
		}
		return r
	}, name)
	for len(name) > 220 {
		_, n := utf8.DecodeLastRuneInString(name)
		name = name[:len(name)-n]
	}
	name = strings.TrimLeft(name, " .")
	if windows {
		name = strings.TrimRight(name, " .")
	}
	if name == "" {
		return "Download"
	}
	if windows && reserved.MatchString(name) {
		return "_" + name
	}
	return name
}

func urlName(u *url.URL) string {
	if strings.HasSuffix(u.Path, "/") {
		return "Download"
	}
	return cleanName(u.Path)
}

func numbered(name string, n int) string {
	if n == 0 {
		return name
	}
	ext := filepath.Ext(name)
	return fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(name, ext), n, ext)
}

// Never reclaim an existing path just because it has the right name.
type ownedFile struct {
	Path     string `json:"path"`
	Key      string `json:"key"`
	Modified int64  `json:"modified"`
}

func (o ownedFile) open(root *os.Root, flag int) (*os.File, error) {
	st, err := root.Lstat(o.Path)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() || (o.Modified != 0 && o.Modified != st.ModTime().UnixNano()) {
		return nil, changed
	}
	f, err := root.OpenFile(o.Path, flag, 0)
	if err != nil {
		return nil, err
	}
	key, err := identity(f)
	if err != nil || key != o.Key {
		f.Close()
		return nil, changed
	}
	return f, nil
}

func (o ownedFile) remove(root *os.Root) error {
	if o.Path == "" {
		return nil
	}
	f, err := o.open(root, os.O_RDONLY)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, changed) {
		return nil
	}
	if err != nil {
		return pathError(err)
	}
	f.Close()
	if err := root.Remove(o.Path); err != nil {
		return pathError(err)
	}
	return nil
}

func (j *job) removeFiles() error {
	root, err := os.OpenRoot(j.Folder)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return pathError(err)
	}
	defer root.Close()
	for _, o := range j.Files {
		if err := o.remove(root); err != nil {
			return err
		}
	}
	return j.Part.remove(root)
}

func create(root *os.Root, name string) (ownedFile, *os.File, error) {
	f, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return ownedFile{}, nil, err
	}
	key, err := identity(f)
	if err != nil {
		f.Close()
		return ownedFile{}, nil, err
	}
	return ownedFile{Path: name, Key: key}, f, nil
}

func (t *transfer) part() (*os.File, error) {
	if t.Part.Path != "" {
		f, err := t.Part.open(t.root, os.O_RDWR)
		if err == nil || !errors.Is(err, os.ErrNotExist) {
			return f, err
		}
		t.Part = ownedFile{}
		t.Done = 0
		t.Validator = ""
	}
	for i := 0; ; i++ {
		name := numbered(t.Name, i)
		if _, err := t.root.Lstat(name); err == nil {
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		o, f, err := create(t.root, name+".part")
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		t.Part = o
		t.Name = name
		if err = t.save(context.Background()); err != nil {
			f.Close()
			o.remove(t.root)
			return nil, err
		}
		return f, nil
	}
}

// Reserve the destination exclusively before renaming, including on volumes without hard links.
func publish(root *os.Root, o ownedFile, name string) (ownedFile, error) {
	f, err := o.open(root, os.O_RDONLY)
	if err != nil {
		return o, err
	}
	st, err := f.Stat()
	f.Close()
	if err != nil {
		return o, err
	}
	for i := 0; ; i++ {
		dest := numbered(name, i)
		reservation, h, err := create(root, dest)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return o, err
		}
		h.Close()
		if err = root.Rename(o.Path, dest); err != nil {
			reservation.remove(root)
			return o, err
		}
		o.Path = dest
		o.Modified = st.ModTime().UnixNano()
		return o, nil
	}
}
