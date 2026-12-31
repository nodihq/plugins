package main

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

type fileID struct {
	device, inode uint64
}

type metadata struct {
	fileID
	allocated int64
	multiple  bool
}

type capacity struct {
	Total uint64 `json:"total"`
	Free  uint64 `json:"free"`
}

var changed = errors.New("entry changed")
var notFolder = errors.New("path contains a file")

// Walk one component at a time so even a link in the chosen path is rejected.
// Every subsequent operation is relative to an open directory handle.
func openPath(path string) (*os.Root, metadata, error) {
	volume := filepath.VolumeName(path)
	if !filepath.IsAbs(path) || len(volume) > 2 || strings.IndexByte(path, 0) >= 0 {
		return nil, metadata{}, changed
	}
	base := volume + string(os.PathSeparator)
	dir, err := os.OpenRoot(base)
	if err != nil {
		return nil, metadata{}, err
	}
	for _, part := range strings.Split(strings.TrimPrefix(path, base), string(os.PathSeparator)) {
		if part == "" {
			continue
		}
		stat, err := dir.Lstat(part)
		if err == nil && isLink(stat) {
			err = changed
		} else if err == nil && !stat.IsDir() {
			err = notFolder
		}
		if err != nil {
			dir.Close()
			return nil, metadata{}, err
		}
		next, err := dir.OpenRoot(part)
		dir.Close()
		if err != nil {
			return nil, metadata{}, err
		}
		dir = next
	}
	info, err := directoryInfo(dir)
	if err != nil {
		dir.Close()
		return nil, metadata{}, err
	}
	return dir, info, nil
}

func directoryInfo(dir *os.Root) (metadata, error) {
	stat, err := dir.Lstat(".")
	if err != nil {
		return metadata{}, err
	}
	return inspect(dir, ".", stat)
}

func openChild(parent *os.Root, name string, expected fileID) (*os.Root, error) {
	child, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	actual, err := directoryInfo(child)
	if err != nil || actual.fileID != expected {
		child.Close()
		return nil, changed
	}
	return child, nil
}

// Read batches instead of allocating an entire directory listing.
func eachName(dir *os.Root, visit func(string) error) error {
	f, err := dir.Open(".")
	if err != nil {
		return err
	}
	defer f.Close()
	for {
		names, err := f.Readdirnames(128)
		for _, name := range names {
			if err := visit(name); err != nil {
				return err
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}
