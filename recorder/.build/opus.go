package main

import (
	"bufio"
	"bytes"
	"io"
	"math"

	"github.com/pion/opus"
)

// Opus uses a 48 kHz granule clock even if the encoder used another rate.
func opusDecoder(f *remoteFile, pos float64) (decoder, error) {
	pageAt := func(offset int64) (int64, int64) {
		f.Seek(offset, 0)
		scan := make([]byte, min(f.size-offset, 66000))
		if _, err := io.ReadFull(f, scan); err != nil {
			return -1, 0
		}
		for len(scan) > 26 {
			i := bytes.Index(scan, []byte("OggS\x00"))
			if i < 0 || i+27 > len(scan) {
				break
			}
			sample := int64(le.Uint64(scan[i+6:]))
			if sample >= 0 {
				return sample, offset + int64(i)
			}
			scan = scan[i+27:]
			offset += int64(i + 27)
		}
		return -1, 0
	}
	var end int64
	tail := make([]byte, min(f.size, 66000))
	f.Seek(-int64(len(tail)), 2)
	if _, err := io.ReadFull(f, tail); err != nil {
		return decoder{}, err
	}
	if i := bytes.LastIndex(tail, []byte("OggS\x00")); i >= 0 && len(tail) >= i+27 {
		end = int64(le.Uint64(tail[i+6:]))
	}
	f.Seek(0, 0)
	r := bufio.NewReaderSize(f, 65536)
	var parts []byte
	var granule int64
	var discard bool
	packet := func() ([]byte, error) {
		var data []byte
		for {
			if len(parts) == 0 {
				var h [27]byte
				if _, err := io.ReadFull(r, h[:]); err != nil {
					return nil, err
				}
				if string(h[:4]) != "OggS" {
					return nil, unsupported
				}
				granule = int64(le.Uint64(h[6:]))
				if h[5]&1 != 0 && len(data) == 0 {
					discard = true
				}
				parts = make([]byte, h[26])
				if _, err := io.ReadFull(r, parts); err != nil {
					return nil, err
				}
				continue
			}
			n := int(parts[0])
			parts = parts[1:]
			if len(data) > 16<<20 {
				return nil, unsupported
			}
			start := len(data)
			data = append(data, make([]byte, n)...)
			if _, err := io.ReadFull(r, data[start:]); err != nil {
				return nil, err
			}
			if n < 255 {
				if discard {
					data = nil
					discard = false
					continue
				}
				return data, nil
			}
		}
	}
	h, err := packet()
	if err != nil || len(h) < 19 || string(h[:8]) != "OpusHead" || h[18] != 0 || h[9] < 1 || h[9] > 2 {
		return decoder{}, unsupported
	}
	pre := int64(le.Uint16(h[10:]))
	gain := math.Pow(10, float64(int16(le.Uint16(h[16:])))/5120)
	if _, err = packet(); err != nil {
		return decoder{}, err
	}
	target := int64(pos*48000) + pre
	var cursor int64
	if target > 48000 {
		var lo, offset int64
		hi := f.size
		for hi-lo > 66000 {
			mid := (lo + hi) / 2
			g, p := pageAt(mid)
			if g > 0 && g < target-3840 {
				offset = p
				lo = p
			} else {
				hi = mid
			}
		}
		if offset > 0 {
			f.Seek(offset, 0)
			r.Reset(f)
			parts = nil
			for {
				if _, err := packet(); err != nil {
					return decoder{}, err
				}
				if len(parts) == 0 {
					cursor = granule
					break
				}
			}
		} else {
			f.Seek(0, 0)
			r.Reset(f)
			parts = nil
			packet()
			packet()
		}
	}
	d, err := opus.NewDecoderWithOutput(48000, 2)
	if err != nil {
		return decoder{}, err
	}
	out := make([]float32, 5760*2)
	return decoder{standard, float64(max(0, end-pre)) / 48000, func() ([]int16, error) {
		for {
			p, err := packet()
			if err != nil {
				return nil, err
			}
			n, err := d.DecodeToFloat32(p, out)
			if err != nil {
				return nil, err
			}
			first := max(0, target-cursor)
			last := int64(n)
			if end > 0 {
				last = min(last, end-cursor)
			}
			cursor += int64(n)
			if first >= last {
				continue
			}
			result := make([]int16, (last-first)*2)
			for i, x := range out[first*2 : last*2] {
				result[i] = clamp(float64(x) * 32768 * gain)
			}
			return result, nil
		}
	}}, nil
}
