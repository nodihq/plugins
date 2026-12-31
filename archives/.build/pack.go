package main

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"crypto/rand"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

type packer struct {
	*job
	zip       *zip.Writer
	tar       *tar.Writer
	temporary fs.FileInfo
}

func (p *packer) add(src, name string, d fs.DirEntry) error {
	if err := p.Err(); err != nil {
		return err
	}
	original, err := d.Info()
	if err != nil {
		return err
	}
	if os.SameFile(p.temporary, original) {
		return nil
	}
	info, err := diskInfo(src, original)
	if err != nil {
		return err
	}
	if !utf8.ValidString(name) || !safe(name) {
		if err = p.emit("skip", name, "unsafe"); err != nil {
			return err
		}
		if d.IsDir() {
			return fs.SkipDir
		}
		return nil
	}
	if err = p.progress(name); err != nil {
		return err
	}
	var link string
	switch kind(info.Mode()) {
	case "link":
		link, err = os.Readlink(src)
		if err != nil {
			return err
		}
	case "dir":
		name += "/"
	case "special":
		return p.emit("skip", name, "special")
	}
	var w io.Writer
	if p.zip != nil {
		h, err := zip.FileInfoHeader(info)
		if err != nil {
			return err
		}
		h.Name = name
		h.Flags |= 0x800
		h.SetMode(info.Mode() & (fs.ModeType | 0777))
		if info.Mode().IsRegular() {
			h.Method = zip.Deflate
		}
		w, err = p.zip.CreateHeader(h)
		if err != nil {
			return err
		}
		if link != "" {
			if _, err = io.WriteString(w, link); err != nil {
				return err
			}
		}
	} else {
		h, err := tar.FileInfoHeader(info, link)
		if err != nil {
			return err
		}
		h.Name = name
		h.Mode &= 0777
		h.Uid, h.Gid = 0, 0
		h.Uname, h.Gname = "", ""
		if err = p.tar.WriteHeader(h); err != nil {
			return err
		}
		w = p.tar
	}
	if info.Mode().IsRegular() {
		f, err := os.Open(src)
		if err != nil {
			return err
		}
		defer f.Close()
		opened, err := f.Stat()
		if err != nil {
			return err
		}
		if !os.SameFile(opened, original) || os.SameFile(opened, p.temporary) {
			return changed
		}
		if err = p.copy(w, f); err != nil {
			return err
		}
	}
	if !info.IsDir() {
		p.count++
	}
	return nil
}

func (j *job) pack() error {
	if !filepath.IsAbs(j.Destination) || !safe(j.Name) || strings.Contains(j.Name, "/") || len(j.paths) == 0 {
		return invalid
	}
	if j.Format != "zip" && j.Format != "tar.gz" {
		return invalid
	}
	name := j.Name
	if !strings.HasSuffix(strings.ToLower(name), "."+j.Format) {
		name += "." + j.Format
	}
	root, err := os.OpenRoot(j.Destination)
	if err != nil {
		return err
	}
	defer root.Close()
	tmp := ".archives-" + rand.Text()
	f, err := root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(tmp)
	defer f.Close()
	p := &packer{job: j}
	p.temporary, err = f.Stat()
	if err != nil {
		return err
	}
	var gz *gzip.Writer
	if j.Format == "zip" {
		p.zip = zip.NewWriter(f)
	} else {
		gz = gzip.NewWriter(f)
		p.tar = tar.NewWriter(gz)
	}
	used := map[string]bool{}
	for _, src := range j.paths {
		base := filepath.Base(src)
		if !safe(base) {
			return invalid
		}
		top := base
		for n := 2; used[top]; n++ {
			top = numbered(base, n)
		}
		used[top] = true
		err = filepath.WalkDir(src, func(full string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			rel, err := filepath.Rel(src, full)
			if err != nil {
				return err
			}
			item := top
			if rel != "." {
				item += "/" + filepath.ToSlash(rel)
			}
			return p.add(full, item, d)
		})
		if err != nil {
			return err
		}
	}
	if p.zip != nil {
		if err = p.zip.Close(); err != nil {
			return err
		}
	} else {
		if err = p.tar.Close(); err != nil {
			return err
		}
		if err = gz.Close(); err != nil {
			return err
		}
	}
	if err = f.Close(); err != nil {
		return err
	}
	for i := 1; ; i++ {
		if err = j.Err(); err != nil {
			return err
		}
		j.current = name
		if i > 1 {
			j.current = numbered(name, i)
		}
		err = publish(root, tmp, j.current)
		if !errors.Is(err, fs.ErrExist) {
			return err
		}
	}
}
