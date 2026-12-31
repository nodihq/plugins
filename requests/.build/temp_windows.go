package main

import (
	"crypto/rand"
	"os"
	"path/filepath"
	"syscall"
)

func temporary() (*os.File, error) {
	const deleteOnClose = 0x04000000
	const temporaryFile = 0x100
	name := filepath.Join(os.TempDir(), "nodi-requests-"+rand.Text())
	path, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	h, err := syscall.CreateFile(path, syscall.GENERIC_READ|syscall.GENERIC_WRITE, 0, nil, syscall.CREATE_NEW, deleteOnClose|temporaryFile, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), name), nil
}
