package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/gen2brain/gav1d/avif"
	"github.com/gen2brain/h265/heic"
)

// Skip image payloads rather than loading the entire file to locate EXIF.
func exifBlock(f *os.File, ext string) []byte {
	var pos int64
	switch ext {
	case "avif":
		data, _ := avif.RawExif(f)
		return data
	case "heic":
		data, _ := heic.RawExif(f)
		return data
	case "jpg", "jpeg":
		pos = 2
	case "png":
		pos = 8
	case "webp":
		pos = 12
	default:
		return nil
	}
	var header [8]byte
	for {
		if _, err := f.ReadAt(header[:], pos); err != nil {
			return nil
		}
		var n, skip int64
		var found bool
		switch ext {
		case "jpg", "jpeg":
			if header[0] != 0xff || header[1] == 0xda || header[1] == 0xd9 {
				return nil
			}
			if header[1] == 0xff {
				pos++
				continue
			}
			n = int64(binary.BigEndian.Uint16(header[2:])) - 2
			if n < 0 {
				return nil
			}
			pos += 4
			found = header[1] == 0xe1 && string(header[4:]) == "Exif"
		case "png":
			n = int64(binary.BigEndian.Uint32(header[:]))
			pos += 8
			skip = 4 // CRC
			found = string(header[4:]) == "eXIf"
			if string(header[4:]) == "IEND" {
				return nil
			}
		case "webp":
			n = int64(binary.LittleEndian.Uint32(header[4:]))
			pos += 8
			skip = n % 2
			found = string(header[:4]) == "EXIF"
		}
		if found {
			if n > 4<<20 {
				return nil
			}
			data := make([]byte, n)
			if _, err := f.ReadAt(data, pos); err != nil {
				return nil
			}
			return bytes.TrimPrefix(data, []byte("Exif\x00\x00"))
		}
		pos += n + skip
	}
}

type tiff struct {
	binary.ByteOrder
	data []byte
}
type tags map[uint16][]byte

// Read only the TIFF field types used here. Follow the two known subdirectory
// pointers explicitly so malformed metadata cannot cause recursive traversal.
func (t tiff) directory(offset int) tags {
	result := tags{}
	if offset < 8 || offset > len(t.data)-2 {
		return result
	}
	count := int(t.Uint16(t.data[offset:]))
	offset += 2
	for i := 0; i < count && offset <= len(t.data)-12; i++ {
		entry := t.data[offset : offset+12]
		offset += 12
		size := 0
		switch t.Uint16(entry[2:]) {
		case 2:
			size = 1
		case 3:
			size = 2
		case 4:
			size = 4
		case 5:
			size = 8
		default:
			continue
		}
		n := size * int(t.Uint32(entry[4:]))
		data := entry[8:]
		if n > 4 {
			pos := int(t.Uint32(data))
			if pos+n > len(t.data) {
				continue
			}
			data = t.data[pos : pos+n]
		}
		result[t.Uint16(entry)] = data[:n]
	}
	return result
}

func (t tiff) number(data []byte) int {
	if len(data) == 2 {
		return int(t.Uint16(data))
	}
	if len(data) >= 4 {
		return int(t.Uint32(data))
	}
	return 0
}

func (t tiff) ratio(data []byte) float64 {
	if len(data) < 8 || t.Uint32(data[4:]) == 0 {
		return 0
	}
	return float64(t.Uint32(data)) / float64(t.Uint32(data[4:]))
}

func (t tiff) coord(data []byte, ref string) float64 {
	v := t.ratio(data) + t.ratio(data[8:])/60 + t.ratio(data[16:])/3600
	if ref == "S" || ref == "W" {
		return -v
	}
	return v
}

func (d tags) text(tag uint16) string {
	b := d[tag]
	if len(b) > 512 {
		return ""
	}
	return strings.TrimSpace(strings.TrimRight(string(b), "\x00"))
}

func readMetadata(f *os.File, p *record) {
	if _, err := f.Seek(0, 0); err != nil {
		return
	}
	data := exifBlock(f, p.Ext)
	if len(data) < 8 {
		return
	}
	t := tiff{binary.LittleEndian, data}
	switch string(data[:2]) {
	case "MM":
		t.ByteOrder = binary.BigEndian
	case "II":
	default:
		return
	}
	if t.Uint16(data[2:]) != 42 {
		return
	}
	main := t.directory(t.number(data[4:]))
	exif := t.directory(t.number(main[0x8769]))
	gps := t.directory(t.number(main[0x8825]))
	if orientation := t.number(main[0x112]); orientation >= 1 && orientation <= 8 {
		p.Orientation = orientation
	}
	makeName, model := main.text(0x10f), main.text(0x110)
	if strings.HasPrefix(strings.ToLower(model), strings.ToLower(makeName)) {
		makeName = ""
	}
	p.Camera = strings.TrimSpace(makeName + " " + model)
	p.Lens = exif.text(0xa434)
	if date, err := time.Parse("2006:01:02 15:04:05", exif.text(0x9003)); err == nil {
		p.Taken = date.Format("2006-01-02T15:04:05")
		if zone := exif.text(0x9011); zone != "" {
			if _, err := time.Parse("-07:00", zone); err == nil {
				p.Taken += zone
			}
		}
	}
	if aperture := t.ratio(exif[0x829d]); aperture > 0 {
		p.Aperture = fmt.Sprintf("ƒ/%.3g", aperture)
	}
	if seconds := t.ratio(exif[0x829a]); seconds > 0 {
		if seconds < 0.5 {
			p.Shutter = fmt.Sprintf("1/%.0f s", math.Round(1/seconds))
		} else {
			p.Shutter = fmt.Sprintf("%.3g s", seconds)
		}
	}
	if iso := t.number(exif[0x8827]); iso > 0 {
		p.ISO = strconv.Itoa(iso)
	}
	if len(gps[2]) >= 24 && len(gps[4]) >= 24 {
		lat, lon := t.coord(gps[2], gps.text(1)), t.coord(gps[4], gps.text(3))
		if math.Abs(lat) <= 90 && math.Abs(lon) <= 180 {
			p.GPS = fmt.Sprintf("%.6f, %.6f", lat, lon)
		}
	}
}
