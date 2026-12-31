package main

import (
	"context"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"

	"github.com/gen2brain/gav1d/avif"
	"github.com/gen2brain/h265/heic"
	"github.com/nodihq/sdk"
	"golang.org/x/image/bmp"
	"golang.org/x/image/draw"
	"golang.org/x/image/webp"
)

const maxPixels = 100_000_000

var errCache = errors.New("could not save thumbnail")
var errImage = errors.New("invalid image")
var slots = make(chan struct{}, 2)

type codec struct {
	header func(io.Reader) (image.Config, error)
	decode func(io.Reader) (image.Image, error)
}

var formats = map[string]codec{
	"jpg":  {jpeg.DecodeConfig, jpeg.Decode},
	"jpeg": {jpeg.DecodeConfig, jpeg.Decode},
	"png":  {png.DecodeConfig, png.Decode},
	"gif":  {gif.DecodeConfig, gif.Decode},
	"webp": {webp.DecodeConfig, webp.Decode},
	"bmp":  {bmp.DecodeConfig, bmp.Decode},
	"avif": {header: avif.DecodeConfig},
	"heic": {header: heic.DecodeConfig},
}

func supported(ext string) bool {
	switch ext {
	case "mp4", "m4v", "webm", "mov", "mkv":
		return true
	}
	_, ok := formats[ext]
	return ok
}

func decode(f *os.File, p *record) (image.Image, error) {
	if _, err := f.Seek(0, 0); err != nil {
		return nil, err
	}
	// Some files carry the same rotation in both EXIF and the container.
	rotate := p.Orientation <= 1
	switch p.Ext {
	case "avif":
		return avif.Decode(f, avif.Options{AutoRotate: rotate, FrameSizeLimit: maxPixels})
	case "heic":
		return heic.Decode(f, heic.Options{AutoRotate: rotate, FrameSizeLimit: maxPixels, Threads: 1})
	default:
		return formats[p.Ext].decode(f)
	}
}

func makePhoto(ctx context.Context, root *os.Root, p *record, path string) (err error) {
	format, ok := formats[p.Ext]
	if !ok {
		p.Kind = "video"
		return nil
	}
	select {
	case slots <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() {
		<-slots
		if recover() != nil {
			err = errImage
		}
	}()
	rel, err := filepath.Rel(root.Name(), p.Path)
	if err != nil {
		return err
	}
	f, err := root.Open(rel)
	if err != nil && p.Cloud {
		// Root.Open can refuse a reparse point even for a cloud placeholder.
		if err = checkPath(p.Path, false); err != nil {
			return err
		}
		f, err = os.Open(p.Path)
	}
	if err != nil {
		return err
	}
	defer f.Close()
	cfg, err := format.header(f)
	if err != nil {
		return err
	}
	if cfg.Width <= 0 || cfg.Height <= 0 {
		return errImage
	}
	p.Width, p.Height = cfg.Width, cfg.Height
	readMetadata(f, p)
	if cfg.Width > maxPixels/cfg.Height {
		p.Kind = "large"
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	img, err := decode(f, p)
	if err != nil {
		return err
	}
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	p.Width, p.Height = w, h
	if p.Orientation >= 5 {
		p.Width, p.Height = h, w
	}
	// Scale first so a rotated photo never needs a second full-sized buffer.
	side := max(w, h)
	bound := min(320, side)
	thumb := image.NewRGBA(image.Rect(0, 0, max(1, w*bound/side), max(1, h*bound/side)))
	draw.Draw(thumb, thumb.Bounds(), image.White, image.Point{}, draw.Src)
	draw.ApproxBiLinear.Scale(thumb, thumb.Bounds(), img, img.Bounds(), draw.Over, nil)
	err = atomicWrite(path, func(w io.Writer) error {
		return jpeg.Encode(w, orient(thumb, p.Orientation), &jpeg.Options{Quality: 82})
	})
	if err != nil {
		return errCache
	}
	p.Kind = "image"
	return nil
}

// Cloud reparse points may be rejected by the panel's regular-file check.
func preview(ctx context.Context, p *record, w io.Writer) error {
	if p.Kind != "image" || (!p.Cloud && p.Ext != "heic" && p.Ext != "avif") {
		return failure(nodi.CodeInvalidInput)
	}
	select {
	case slots <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-slots }()
	f, err := os.Open(p.Path)
	if err != nil {
		return failure(nodi.CodeNotFound)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !mediaFile(p.Path, info.Mode()) || info.Size() != p.Size || info.ModTime().UnixNano() != p.Modified {
		return failure(nodi.CodeNotFound)
	}
	img, err := decode(f, p)
	if err != nil {
		return err
	}
	return jpeg.Encode(w, orient(img, p.Orientation), &jpeg.Options{Quality: 93})
}

type oriented struct {
	image.Image
	code int
}

func orient(src image.Image, code int) image.Image {
	if code <= 1 || code > 8 {
		return src
	}
	return oriented{src, code}
}

func (o oriented) Bounds() image.Rectangle {
	r := o.Image.Bounds()
	if o.code >= 5 {
		return image.Rect(0, 0, r.Dy(), r.Dx())
	}
	return image.Rect(0, 0, r.Dx(), r.Dy())
}

func (o oriented) At(x, y int) color.Color {
	r := o.Image.Bounds()
	if o.code >= 5 {
		x, y = y, x
	}
	switch o.code {
	case 2, 3, 7, 8:
		x = r.Dx() - 1 - x
	}
	switch o.code {
	case 3, 4, 6, 7:
		y = r.Dy() - 1 - y
	}
	return o.Image.At(r.Min.X+x, r.Min.Y+y)
}
