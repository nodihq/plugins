//go:build darwin || linux

package main

import "io/fs"

func mediaFile(_ string, mode fs.FileMode) bool {
	return mode.IsRegular()
}
