package main

import (
	"io/fs"
	"syscall"
)

func mediaFile(path string, mode fs.FileMode) bool {
	if mode.Type() != fs.ModeIrregular {
		return mode.IsRegular()
	}
	// FileInfo.Sys omits the tag. FindFirstFile reports it without following
	// the reparse point. Only OneDrive and the Cloud family represent media.
	name, err := syscall.UTF16PtrFromString("\\\\?\\" + path)
	if err != nil {
		return false
	}
	var data syscall.Win32finddata
	handle, err := syscall.FindFirstFile(name, &data)
	if err != nil {
		return false
	}
	syscall.FindClose(handle)
	tag := data.Reserved0
	return data.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 &&
		(tag == 0x80000021 || tag&^0x0000f000 == 0x9000001a)
}
