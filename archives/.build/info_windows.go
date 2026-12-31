package main

import (
	"io/fs"
	"path/filepath"
	"strings"
	"syscall"
)

type cloudInfo struct{ fs.FileInfo }

func (i cloudInfo) Mode() fs.FileMode { return i.FileInfo.Mode() &^ fs.ModeIrregular }

// Go reports many reparse points as irregular. Only Windows cloud file
// tags describe regular data here. Junctions and other tags stay special.
func diskInfo(name string, info fs.FileInfo) (fs.FileInfo, error) {
	if info.Mode().Type() != fs.ModeIrregular {
		return info, nil
	}
	name = filepath.Clean(name)
	if len(name) >= 248 && !strings.HasPrefix(name, `\\?\`) {
		if tail, ok := strings.CutPrefix(name, `\\`); ok {
			name = `\\?\UNC\` + tail
		} else {
			name = `\\?\` + name
		}
	}
	ptr, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	var data syscall.Win32finddata
	h, err := syscall.FindFirstFile(ptr, &data)
	if err != nil {
		return nil, err
	}
	syscall.FindClose(h)
	const (
		oneDrive = 0x80000021
		cloud    = 0x9000001a
		variants = 0x0000f000
	)
	tag := data.Reserved0
	if tag == oneDrive || tag&^variants == cloud {
		return cloudInfo{info}, nil
	}
	return info, nil
}
