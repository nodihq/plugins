package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"hash/crc32"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/bodgit/sevenzip"
	"github.com/klauspost/compress/zstd"
	rar "github.com/nwaples/rardecode/v2"
	"github.com/ulikunitz/xz"
)

type entry struct {
	name, kind, target string
	size               int64
	mod                time.Time
	mode               fs.FileMode
	open               func() (io.ReadCloser, error)
}

func kind(m fs.FileMode) string {
	switch {
	case m&fs.ModeSymlink != 0:
		return "link"
	case m.IsDir():
		return "dir"
	case m.IsRegular():
		return "file"
	default:
		return "special"
	}
}

type visitor func(entry) error
type reader struct {
	ctx context.Context
	r   io.Reader
}

func (r reader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func stream(r io.Reader) func() (io.ReadCloser, error) {
	return func() (io.ReadCloser, error) { return io.NopCloser(r), nil }
}

// A verified reader reports failures before the destination commits a file.
type checked struct {
	io.ReadCloser
	left      int64
	sum, want uint32
	encrypted bool
}

func (c *checked) Read(p []byte) (int, error) {
	n, err := c.ReadCloser.Read(p)
	c.left -= int64(n)
	c.sum = crc32.Update(c.sum, crc32.IEEETable, p[:n])
	if c.left < 0 || err == io.EOF && (c.left != 0 || c.want != 0 && c.sum != c.want) {
		err = damaged
	}
	if c.encrypted && err != nil && err != io.EOF {
		return n, locked
	}
	return n, err
}

func walk(ctx context.Context, s source, listing bool, begin func(string, string), visit visitor) error {
	if !filepath.IsAbs(s.Path) {
		return invalid
	}
	info, err := os.Stat(s.Path)
	if err != nil {
		return err
	}
	info, err = diskInfo(s.Path, info)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return invalid
	}
	f, err := os.Open(s.Path)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err = f.Stat()
	if err != nil {
		return err
	}
	stamp := strconv.FormatInt(info.ModTime().UnixNano(), 10) + "/" + strconv.FormatInt(info.Size(), 10)
	if !listing && stamp != s.Stamp {
		return changed
	}
	yield := func(e entry) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !utf8.ValidString(e.name) || len(e.name) > 32768 {
			e.name = strings.ToValidUTF8(e.name[:min(len(e.name), 32768)], "�")
			e.kind = "unsafe"
		}
		if !strings.HasPrefix(e.name, "/") && !strings.Contains(e.name, "\\") && !hasParent(e.name) {
			e.name = path.Clean(e.name)
			if e.name == "." && e.kind == "dir" {
				return nil
			}
		}
		return visit(e)
	}
	b := bufio.NewReader(reader{ctx, f})
	sig, _ := b.Peek(8)
	prefix := func(magic string) bool { return bytes.HasPrefix(sig, []byte(magic)) }
	var format string
	var raw io.Reader = b
	var singleName string
	mod := info.ModTime()
	switch {
	case prefix("PK\x03\x04"), prefix("PK\x05\x06"), prefix("PK\x06\x06"):
		begin("zip", stamp)
		return walkZip(ctx, f, info.Size(), s, yield)
	case prefix("7z\xbc\xaf\x27\x1c"):
		begin("7z", stamp)
		err = walkSeven(s, yield)
		var re *sevenzip.ReadError
		if errors.As(err, &re) && re.Encrypted {
			return locked
		}
		return err
	case prefix("Rar!\x1a\x07"):
		begin("rar", stamp)
		err = walkRAR(s, yield)
		if s.Pass != "" && (errors.Is(err, rar.ErrBadHeaderCRC) || errors.Is(err, rar.ErrCorruptBlockHeader)) {
			return locked
		}
		if errors.Is(err, rar.ErrArchiveEncrypted) || errors.Is(err, rar.ErrArchivedFileEncrypted) || errors.Is(err, rar.ErrBadPassword) {
			return locked
		}
		return err
	case prefix("\x1f\x8b"):
		format = "gz"
		g, err := gzip.NewReader(b)
		if err != nil {
			return damaged
		}
		defer g.Close()
		raw = g
		singleName = g.Name
		if !g.ModTime.IsZero() {
			mod = g.ModTime
		}
	case prefix("\xfd7zXZ\x00"):
		format = "xz"
		raw, err = xz.NewReader(b)
		if err != nil {
			return damaged
		}
	case prefix("\x28\xb5\x2f\xfd"):
		format = "zst"
		d, err := zstd.NewReader(b, zstd.WithDecoderConcurrency(1))
		if err != nil {
			return damaged
		}
		defer d.Close()
		raw = d
	}
	payload := bufio.NewReader(reader{ctx, raw})
	head, _ := payload.Peek(1024)
	if isTar(head) {
		if format != "" {
			format = "tar." + format
		} else {
			format = "tar"
		}
		begin(format, stamp)
		return walkTar(payload, yield)
	}
	if format == "" {
		// A ZIP may have a self-extracting stub before its first local header.
		if _, err := zipReader(ctx, f, info.Size()); err == nil {
			begin("zip", stamp)
			return walkZip(ctx, f, info.Size(), s, yield)
		}
		return unsupported
	}
	begin(format, stamp)
	if singleName == "" {
		name := filepath.Base(s.Path)
		singleName = strings.TrimSuffix(name, filepath.Ext(name))
		if singleName == "" {
			singleName = name + ".out"
		}
	}
	size := int64(-1)
	if listing {
		size, err = io.Copy(io.Discard, payload)
		if err != nil {
			return damaged
		}
	}
	return yield(entry{name: singleName, kind: "file", size: size, mod: mod, open: stream(payload)})
}

// Probe the checksum too, since old TAR files need not have a ustar marker.
func isTar(b []byte) bool {
	if len(b) < 512 {
		return false
	}
	if len(b) >= 1024 && bytes.Equal(b[:1024], make([]byte, 1024)) {
		return true
	}
	want, err := strconv.ParseInt(strings.Trim(string(b[148:156]), " \x00"), 8, 64)
	if err != nil {
		return false
	}
	var sum, signed int64
	for i, x := range b[:512] {
		if i >= 148 && i < 156 {
			x = ' '
		}
		sum += int64(x)
		signed += int64(int8(x))
	}
	return sum == want || signed == want
}

func walkTar(r io.Reader, visit visitor) error {
	t := tar.NewReader(r)
	for {
		h, err := t.Next()
		if err == io.EOF {
			// Drain the compressor trailer to catch a truncated stream.
			_, err = io.Copy(io.Discard, r)
			return err
		}
		if err != nil && !errors.Is(err, tar.ErrInsecurePath) {
			return damaged
		}
		if h.Typeflag == tar.TypeXGlobalHeader {
			continue
		}
		e := entry{name: h.Name, size: h.Size, mode: h.FileInfo().Mode(), mod: h.ModTime, target: h.Linkname, open: stream(t)}
		switch h.Typeflag {
		case tar.TypeReg, tar.TypeRegA, tar.TypeGNUSparse:
			e.kind = "file"
		case tar.TypeDir:
			e.kind = "dir"
		case tar.TypeSymlink:
			e.kind = "link"
		case tar.TypeLink:
			e.kind = "hardlink"
		default:
			e.kind = "special"
		}
		if err := visit(e); err != nil {
			return err
		}
	}
}

func walkSeven(s source, visit visitor) error {
	z, err := sevenzip.OpenReaderWithPassword(s.Path, s.Pass)
	if err != nil {
		return err
	}
	defer z.Close()
	for _, item := range z.File {
		e := entry{name: item.Name, kind: kind(item.Mode()), size: int64(item.UncompressedSize), mod: item.Modified, mode: item.Mode()}
		e.open = func() (io.ReadCloser, error) {
			r, err := item.Open()
			if err != nil {
				return nil, err
			}
			return &checked{ReadCloser: r, left: e.size, want: item.CRC32}, nil
		}
		if err := visit(e); err != nil {
			if err == damaged {
				return locked
			}
			return err
		}
	}
	return nil
}

func walkRAR(s source, visit visitor) error {
	var opts []rar.Option
	if s.Pass != "" {
		opts = append(opts, rar.Password(s.Pass))
	}
	r, err := rar.OpenReader(s.Path, opts...)
	if err != nil {
		return err
	}
	defer r.Close()
	for {
		h, err := r.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		e := entry{name: h.Name, kind: kind(h.Mode()), mod: h.ModificationTime, mode: h.Mode(), size: h.UnPackedSize, open: stream(r), target: h.LinkTarget}
		if h.Encrypted && s.Pass == "" {
			return locked
		}
		if h.HostOS == rar.HostOSUnix {
			switch h.Attributes & 0xf000 {
			case 0x1000, 0x2000, 0x6000, 0xc000:
				e.kind = "special"
			}
		}
		switch h.LinkType {
		case rar.LinkTypeHardLink, rar.LinkTypeFileCopy:
			e.kind = "hardlink"
		case rar.LinkTypeUnixSymlink, rar.LinkTypeWindowsSymlink:
			e.kind = "link"
		case rar.LinkTypeWindowsJunction:
			e.kind = "special"
		}
		if h.Encrypted && !h.UnKnownSize {
			e.open = func() (io.ReadCloser, error) {
				return &checked{ReadCloser: io.NopCloser(r), left: e.size, encrypted: true}, nil
			}
		}
		if err := visit(e); err != nil {
			return err
		}
	}
}
