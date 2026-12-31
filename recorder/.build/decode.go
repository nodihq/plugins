package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math"

	mp3 "github.com/hajimehoshi/go-mp3"
	"github.com/jfreymuth/oggvorbis"
	"github.com/mewkiz/flac/frame"
	"github.com/nodihq/sdk"
)

var unsupported = errors.New("This format cannot play on this device.")
var be = binary.BigEndian

type item struct {
	Device string `json:"device"`
	Path   string `json:"path"`
}
type remoteFile struct {
	context.Context
	item
	cancel    context.CancelFunc
	stream    io.Reader
	size, pos int64
	failure   error
}

func (f *remoteFile) open() error {
	if f.cancel != nil {
		f.cancel()
	}
	ctx, cancel := context.WithCancel(f.Context)
	f.cancel = cancel
	var size uint64
	var err error
	if f.pos == 0 {
		f.stream, size, err = nodi.Files.Read(ctx, f.Device, f.Path)
	} else {
		f.stream, size, err = nodi.Files.ReadRange(ctx, f.Device, f.Path, f.pos, -1)
	}
	f.size = int64(size)
	f.failure = err
	return err
}
func (f *remoteFile) Read(p []byte) (int, error) {
	if f.pos >= f.size {
		return 0, io.EOF
	}
	if f.stream == nil {
		if err := f.open(); err != nil {
			return 0, err
		}
	}
	n, err := f.stream.Read(p)
	f.pos += int64(n)
	if err != nil && err != io.EOF {
		f.failure = err
	}
	return n, err
}
func (f *remoteFile) Seek(n int64, whence int) (int64, error) {
	switch whence {
	case io.SeekCurrent:
		n += f.pos
	case io.SeekEnd:
		n += f.size
	}
	if n < 0 {
		return 0, unsupported
	}
	if n != f.pos {
		f.pos = n
		f.stream = nil
		f.cancel()
	}
	return n, nil
}

func clamp(v float64) int16 {
	if math.IsNaN(v) {
		return 0
	}
	return int16(max(-32768, min(32767, v)))
}

// Retain the previous frame and fractional phase across decoder boundaries.
type converter struct {
	format
	prev   [2]float64
	phase  int
	primed bool
}

func (c *converter) convert(p []int16) []int16 {
	if c.format == standard {
		return p
	}
	out := make([]int16, 0, len(p)/c.Channels*96000/c.Rate+4)
	for len(p) >= c.Channels {
		l, r := float64(p[0]), float64(p[min(1, c.Channels-1)])
		if c.Channels > 2 {
			for i, s := range p[2:c.Channels] {
				if i == 0 {
					l += float64(s) * .7
					r += float64(s) * .7
				} else if i%2 == 1 {
					l += float64(s) * .5
				} else {
					r += float64(s) * .5
				}
			}
			gain := 1 + .4*float64(c.Channels-2)
			l /= gain
			r /= gain
		}
		p = p[c.Channels:]
		if !c.primed {
			c.prev = [2]float64{l, r}
			c.primed = true
		}
		for c.phase < 48000 {
			v := float64(c.phase) / 48000
			out = append(out, clamp(c.prev[0]+(l-c.prev[0])*v), clamp(c.prev[1]+(r-c.prev[1])*v))
			c.phase += c.Rate
		}
		c.phase -= 48000
		c.prev = [2]float64{l, r}
	}
	return out
}

type decoder struct {
	format
	duration float64
	next     func() ([]int16, error)
}

func (f *remoteFile) decoder(position float64) (decoder, error) {
	if err := f.open(); err != nil {
		return decoder{}, err
	}
	signature := make([]byte, min(f.size, 512))
	if _, err := io.ReadFull(f, signature); err != nil {
		return decoder{}, err
	}
	f.Seek(0, 0)
	switch {
	case bytes.HasPrefix(signature, []byte("RIFF")):
		return waveDecoder(f, position)
	case bytes.HasPrefix(signature, []byte("fLaC")):
		return flacDecoder(f, position)
	case bytes.HasPrefix(signature, []byte("OggS")):
		if bytes.Contains(signature, []byte("OpusHead")) {
			return opusDecoder(f, position)
		}
		v, err := oggvorbis.NewReader(f)
		if err != nil {
			return decoder{}, err
		}
		rate, ch := v.SampleRate(), v.Channels()
		if position > 0 {
			if err = v.SetPosition(int64(position * float64(rate))); err != nil {
				return decoder{}, err
			}
		}
		buf := make([]float32, 2048*ch)
		return decoder{format{rate, ch}, float64(v.Length()) / float64(rate), func() ([]int16, error) {
			n, err := v.Read(buf)
			p := make([]int16, n)
			for i := range p {
				p[i] = clamp(float64(buf[i]) * 32768)
			}
			return p, err
		}}, nil
	default:
		return mp3Decoder(f, position)
	}
}

type wave struct {
	rate, channels, bits, align, kind int
	size, offset                      int64
}

func waveHeader(f io.ReadSeeker) (wave, error) {
	var w wave
	b := make([]byte, 40)
	if _, err := io.ReadFull(f, b[:12]); err != nil || string(b[:4]) != "RIFF" || string(b[8:12]) != "WAVE" {
		return w, unsupported
	}
	for {
		if _, err := io.ReadFull(f, b[:8]); err != nil {
			return w, err
		}
		n := int64(le.Uint32(b[4:]))
		off, _ := f.Seek(0, 1)
		switch string(b[:4]) {
		case "fmt ":
			if n < 16 {
				return w, unsupported
			}
			if _, err := io.ReadFull(f, b[:min(n, 40)]); err != nil {
				return w, err
			}
			w.kind = int(le.Uint16(b))
			w.channels = int(le.Uint16(b[2:]))
			w.rate = int(le.Uint32(b[4:]))
			w.align = int(le.Uint16(b[12:]))
			w.bits = int(le.Uint16(b[14:]))
			if w.kind == 65534 && n >= 40 {
				w.kind = int(le.Uint16(b[24:]))
			}
		case "data":
			if w.channels < 1 || w.channels > 32 || w.rate < 1 || w.align != w.channels*w.bits/8 {
				return w, unsupported
			}
			if !(w.kind == 1 && (w.bits == 8 || w.bits == 16 || w.bits == 24 || w.bits == 32) || w.kind == 3 && (w.bits == 32 || w.bits == 64)) {
				return w, unsupported
			}
			w.offset = off
			w.size = n
			return w, nil
		}
		if _, err := f.Seek(off+n+n%2, 0); err != nil {
			return w, err
		}
	}
}
func waveDecoder(f *remoteFile, pos float64) (decoder, error) {
	w, err := waveHeader(f)
	if err != nil {
		return decoder{}, err
	}
	duration := float64(w.size) / float64(w.align*w.rate)
	f.Seek(w.offset+int64(min(pos, duration)*float64(w.rate))*int64(w.align), 0)
	buf := make([]byte, w.align*2048)
	return decoder{format{w.rate, w.channels}, duration, func() ([]int16, error) {
		n := min(int64(len(buf)), w.offset+w.size-f.pos)
		if n <= 0 {
			return nil, io.EOF
		}
		_, err := io.ReadFull(f, buf[:n])
		if err != nil {
			return nil, err
		}
		step := w.bits / 8
		p := make([]int16, int(n)/step)
		for i := range p {
			s := buf[i*step:]
			switch {
			case w.kind == 3 && w.bits == 64:
				p[i] = clamp(math.Float64frombits(le.Uint64(s)) * 32768)
			case w.kind == 3:
				p[i] = clamp(float64(math.Float32frombits(le.Uint32(s))) * 32768)
			case w.bits == 8:
				p[i] = (int16(s[0]) - 128) << 8
			default:
				p[i] = int16(le.Uint16(s[step-2:]))
			}
		}
		return p, nil
	}}, nil
}

// Locate the first verified frame at or before the target without building a
// seek table by downloading every frame of a remote FLAC.
func flacDecoder(f *remoteFile, pos float64) (decoder, error) {
	b := make([]byte, 42)
	if _, err := io.ReadFull(f, b); err != nil || b[4]&127 != 0 || be.Uint32(b[4:])&0xffffff != 34 {
		return decoder{}, unsupported
	}
	info := be.Uint64(b[18:])
	rate := int(info >> 44)
	ch := int(info>>41&7) + 1
	bits := int(info>>36&31) + 1
	total := info & ((1 << 36) - 1)
	block := uint64(be.Uint16(b[10:]))
	for b[4]&128 == 0 {
		if _, err := io.ReadFull(f, b[4:8]); err != nil {
			return decoder{}, err
		}
		f.Seek(int64(be.Uint32(b[4:])&0xffffff), 1)
	}
	target := uint64(pos * float64(rate))
	number := func(fr *frame.Frame) uint64 {
		if fr.HasFixedBlockSize {
			return fr.Num * block
		}
		return fr.Num
	}
	start, hi := f.pos, f.size
	lo := start
	for target > 0 && hi-lo > 128<<10 {
		mid := (hi + lo) / 2
		f.Seek(mid, 0)
		scan := make([]byte, min(256<<10, f.size-mid))
		_, err := io.ReadFull(f, scan)
		if err != nil {
			return decoder{}, err
		}
		found := false
		for i := 0; i+2 < len(scan); i++ {
			if scan[i] != 0xff || scan[i+1]&0xfe != 0xf8 {
				continue
			}
			fr, err := frame.New(bytes.NewReader(scan[i:]))
			if err != nil {
				continue
			}
			if number(fr) <= target {
				start = mid + int64(i)
				lo = start
				found = true
			}
			break
		}
		if !found {
			hi = mid
		}
	}
	f.Seek(start, 0)
	r := bufio.NewReaderSize(f, 65536)
	return decoder{format{rate, ch}, float64(total) / float64(rate), func() ([]int16, error) {
		for {
			fr, err := frame.New(r)
			if err != nil {
				return nil, err
			}
			if fr.BitsPerSample == 0 {
				fr.BitsPerSample = uint8(bits)
			}
			if err = fr.Parse(); err != nil {
				return nil, err
			}
			skip := max(0, int64(target)-int64(number(fr)))
			if skip >= int64(fr.BlockSize) {
				continue
			}
			if len(fr.Subframes) != ch {
				return nil, unsupported
			}
			p := make([]int16, (int(fr.BlockSize)-int(skip))*ch)
			for c, s := range fr.Subframes {
				for i, x := range s.Samples[skip:] {
					p[i*ch+c] = int16(x << max(0, 16-bits) >> max(0, bits-16))
				}
			}
			return p, nil
		}
	}}, nil
}

// go-mp3 eagerly scans seekable readers. Read the first MPEG header and
// Xing table ourselves and give the decoder a sequential buffered reader.
func mp3Decoder(f *remoteFile, pos float64) (decoder, error) {
	b := make([]byte, min(65536, f.size))
	if _, err := io.ReadFull(f, b); err != nil || len(b) < 10 {
		return decoder{}, unsupported
	}
	off := int64(0)
	if string(b[:3]) == "ID3" {
		for _, v := range b[6:10] {
			off = off*128 + int64(v&127)
		}
		off += 10
		if off >= f.size {
			return decoder{}, unsupported
		}
		f.Seek(off, 0)
		b = b[:min(int64(len(b)), f.size-off)]
		if _, err := io.ReadFull(f, b); err != nil {
			return decoder{}, err
		}
	}
	var rate, bitrate, spf int
	for len(b) >= 4 {
		h := be.Uint32(b)
		ver := h >> 19 & 3
		freq := h >> 10 & 3
		if h>>21 == 2047 && ver != 1 && h>>17&3 == 1 && freq != 3 {
			rate = []int{44100, 48000, 32000}[freq]
			spf = 1152
			idx := h >> 12 & 15
			bitrate = []int{0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0}[idx]
			if ver != 3 {
				rate /= 2
				spf = 576
				bitrate = []int{0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0}[idx]
			}
			if ver == 0 {
				rate /= 2
			}
			if bitrate > 0 {
				break
			}
		}
		b = b[1:]
		off++
	}
	if bitrate == 0 {
		return decoder{}, unsupported
	}
	dur := float64(f.size-off) * 8 / float64(bitrate*1000)
	var toc []byte
	for _, tag := range []string{"Xing", "Info"} {
		i := bytes.Index(b[:min(len(b), 100)], []byte(tag))
		if i < 0 || len(b) < i+16 {
			continue
		}
		flags := be.Uint32(b[i+4:])
		if flags&1 == 1 {
			dur = float64(be.Uint32(b[i+8:])) * float64(spf) / float64(rate)
		}
		if flags&7 == 7 && len(b) >= i+116 {
			toc = b[i+16 : i+116]
		}
	}
	if dur <= 0 {
		return decoder{}, unsupported
	}
	fraction := min(1, pos/dur)
	if toc != nil && pos > 0 {
		x := fraction * 100
		i := min(int(x), 99)
		a, z := float64(toc[i]), 256.0
		if i < 99 {
			z = float64(toc[i+1])
		}
		fraction = (a + (z-a)*(x-float64(i))) / 256
	}
	f.Seek(off+int64(float64(f.size-off)*fraction), 0)
	d, err := mp3.NewDecoder(bufio.NewReaderSize(f, 65536))
	if err != nil {
		return decoder{}, err
	}
	buf := make([]byte, 8192)
	return decoder{format{d.SampleRate(), 2}, dur, func() ([]int16, error) {
		n, err := d.Read(buf)
		return samples(buf[:n]), err
	}}, nil
}
