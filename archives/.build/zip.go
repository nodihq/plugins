package main

import (
	"archive/zip"
	"compress/flate"
	"context"
	"errors"
	"io"
	"io/fs"
	"strings"
	"unicode/utf8"

	securezip "github.com/yeka/zip"
	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

type readerAt struct {
	ctx context.Context
	io.ReaderAt
}

func (r readerAt) ReadAt(p []byte, off int64) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.ReaderAt.ReadAt(p, off)
}

func zipReader(ctx context.Context, f io.ReaderAt, size int64) (*zip.Reader, error) {
	z, err := zip.NewReader(readerAt{ctx, f}, size)
	if errors.Is(err, zip.ErrInsecurePath) {
		err = nil
	}
	return z, err
}

func decodeName(name, charset string, marked bool) string {
	if marked || charset == "utf8" || (charset == "auto" || charset == "") && utf8.ValidString(name) {
		return strings.ToValidUTF8(name, "�")
	}
	var enc encoding.Encoding = simplifiedchinese.GBK
	switch charset {
	case "big5":
		enc = traditionalchinese.Big5
	case "sjis":
		enc = japanese.ShiftJIS
	case "cp437":
		enc = charmap.CodePage437
	case "cp850":
		enc = charmap.CodePage850
	}
	result, _ := enc.NewDecoder().String(name)
	return result
}

func walkZip(ctx context.Context, f io.ReaderAt, size int64, s source, visit visitor) error {
	z, err := zipReader(ctx, f, size)
	if err != nil {
		return damaged
	}
	var aes *securezip.Reader
	for i, item := range z.File {
		name := decodeName(item.Name, s.Encoding, item.Flags&0x800 != 0)
		// Decode first, since a backslash byte can belong to a multibyte character.
		name = strings.ReplaceAll(name, "\\", "/")
		mode := item.Mode()
		if mode.IsRegular() && strings.HasSuffix(name, "/") {
			mode |= fs.ModeDir
		}
		e := entry{name: name, kind: kind(mode), mode: mode, mod: item.Modified, size: int64(item.UncompressedSize64), open: item.Open}
		if item.Flags&1 != 0 {
			e.open = func() (io.ReadCloser, error) {
				if s.Pass == "" {
					return nil, locked
				}
				if item.Method != 99 {
					return openLegacy(item, s.Pass)
				}
				if aes == nil {
					aes, err = securezip.NewReader(readerAt{ctx, f}, size)
					if err != nil {
						return nil, damaged
					}
				}
				if i >= len(aes.File) || aes.File[i].Name != item.Name {
					return nil, damaged
				}
				return openAES(aes.File[i], s.Pass)
			}
		}
		if err := visit(e); err != nil {
			return err
		}
	}
	return nil
}

// The library's incremental decoder keeps legacy entries out of memory.
type legacyReader struct {
	io.Reader
	cipher *securezip.ZipCrypto
}

func (r legacyReader) Read(p []byte) (int, error) {
	n, err := r.Reader.Read(p)
	copy(p, r.cipher.Decrypt(p[:n]))
	return n, err
}

func openLegacy(f *zip.File, pass string) (io.ReadCloser, error) {
	raw, err := f.OpenRaw()
	if err != nil {
		return nil, err
	}
	decrypted := legacyReader{raw, securezip.NewZipCrypto([]byte(pass))}
	var header [12]byte
	if _, err = io.ReadFull(decrypted, header[:]); err != nil {
		return nil, damaged
	}
	check := byte(f.CRC32 >> 24)
	if f.Flags&8 != 0 {
		check = byte(f.ModifiedTime >> 8)
	}
	if header[11] != check {
		return nil, locked
	}
	var r io.ReadCloser
	switch f.Method {
	case zip.Store:
		r = io.NopCloser(decrypted)
	case zip.Deflate:
		r = flate.NewReader(decrypted)
	default:
		return nil, unsupported
	}
	return &checked{ReadCloser: r, left: int64(f.UncompressedSize64), want: f.CRC32, encrypted: true}, nil
}

// Drain AES entries even if the deflater stops earlier. Authentication must finish
// before the file is committed.
type deflated struct {
	io.ReadCloser
	raw io.Reader
}

func (d deflated) Read(p []byte) (int, error) {
	n, err := d.ReadCloser.Read(p)
	if err == io.EOF {
		if _, e := io.Copy(io.Discard, d.raw); e != nil {
			return n, e
		}
	}
	return n, err
}

// Use a private method number for this wrapper. The library reserves the
// standard deflate method for its built-in decompressor.
const streamingDeflate = 0xffff

func init() {
	securezip.RegisterDecompressor(streamingDeflate, func(src io.Reader) io.ReadCloser {
		return deflated{flate.NewReader(src), src}
	})
}

func openAES(item *securezip.File, pass string) (io.ReadCloser, error) {
	f := *item
	f.SetPassword(pass)
	f.DeferAuth = true
	switch f.Method {
	case zip.Deflate:
		f.Method = streamingDeflate
	case zip.Store:
	default:
		return nil, unsupported
	}
	r, err := f.Open()
	if err != nil {
		return nil, locked
	}
	return &checked{ReadCloser: r, left: int64(f.UncompressedSize64), want: f.CRC32, encrypted: true}, nil
}
