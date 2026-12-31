//go:build linux || darwin

package main

import (
	"os"
	"syscall"
)

func isLink(stat os.FileInfo) bool {
	return stat.Mode()&os.ModeSymlink != 0
}

func inspect(_ *os.Root, _ string, stat os.FileInfo) (metadata, error) {
	s := stat.Sys().(*syscall.Stat_t)
	return metadata{fileID{uint64(s.Dev), uint64(s.Ino)}, s.Blocks * 512, s.Nlink > 1}, nil
}

func diskSpace(path string) capacity {
	var s syscall.Statfs_t
	if syscall.Statfs(path, &s) != nil {
		return capacity{}
	}
	return capacity{uint64(s.Blocks) * uint64(s.Bsize), uint64(s.Bavail) * uint64(s.Bsize)}
}
