package main

import (
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

var (
	kernel    = syscall.NewLazyDLL("kernel32.dll")
	freeSpace = kernel.NewProc("GetDiskFreeSpaceExW")
	fileInfo  = kernel.NewProc("GetFileInformationByHandleEx")
)

func mounts() map[string]bool { return nil }
func virtual(string) bool     { return false }

func isLink(stat os.FileInfo) bool {
	return stat.Sys().(*syscall.Win32FileAttributeData).FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

func diskSpace(path string) capacity {
	p, err := syscall.UTF16PtrFromString(`\\?\` + path)
	if err != nil {
		return capacity{}
	}
	var c capacity
	freeSpace.Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&c.Free)), uintptr(unsafe.Pointer(&c.Total)), 0)
	return c
}

func inspect(dir *os.Root, name string, stat os.FileInfo) (metadata, error) {
	p, err := syscall.UTF16PtrFromString(`\\?\` + filepath.Join(dir.Name(), name))
	if err != nil {
		return metadata{}, err
	}
	const flags = syscall.FILE_FLAG_BACKUP_SEMANTICS | syscall.FILE_FLAG_OPEN_REPARSE_POINT
	h, err := syscall.CreateFile(p, 0, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE, nil, syscall.OPEN_EXISTING, flags, 0)
	if err != nil {
		return metadata{}, err
	}
	defer syscall.CloseHandle(h)
	var info syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(h, &info); err != nil {
		return metadata{}, err
	}
	if info.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return metadata{}, changed
	}
	m := metadata{
		fileID:    fileID{uint64(info.VolumeSerialNumber), uint64(info.FileIndexHigh)<<32 | uint64(info.FileIndexLow)},
		allocated: stat.Size(),
		multiple:  info.NumberOfLinks > 1,
	}
	if !stat.IsDir() {
		// FILE_STANDARD_INFO begins with AllocationSize. Some volumes only
		// provide the logical length returned by Lstat.
		var standard [3]int64
		const fileStandardInfo = 1
		if ok, _, _ := fileInfo.Call(uintptr(h), fileStandardInfo, uintptr(unsafe.Pointer(&standard)), unsafe.Sizeof(standard)); ok != 0 {
			m.allocated = standard[0]
		}
	}
	return m, nil
}
