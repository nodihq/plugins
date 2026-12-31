//go:build darwin || linux

package main

import (
	"fmt"
	"os"
	"syscall"
)

func identity(f *os.File) (string, error) {
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	s := info.Sys().(*syscall.Stat_t)
	if s.Nlink != 1 {
		return "", changed
	}
	return fmt.Sprintf("%d:%d", s.Dev, s.Ino), nil
}
