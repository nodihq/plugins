//go:build !windows

package main

import "os"

// Keep the inode alive only through the descriptor, even on a crash.
func temporary() (*os.File, error) {
	f, err := os.CreateTemp("", "nodi-requests-*")
	if err != nil {
		return nil, err
	}
	if err = os.Remove(f.Name()); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}
