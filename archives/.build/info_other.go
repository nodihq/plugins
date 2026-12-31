//go:build !windows

package main

import "io/fs"

func diskInfo(_ string, info fs.FileInfo) (fs.FileInfo, error) { return info, nil }
