//go:build windows

package main

import (
	"errors"
	"syscall"
)

const (
	wsaEConnRefused = syscall.Errno(10061)
	wsaENetUnreach  = syscall.Errno(10051)
	wsaEHostUnreach = syscall.Errno(10065)
)

func isConnRefused(err error) bool {
	return errors.Is(err, wsaEConnRefused)
}

func isHostUnreachable(err error) bool {
	return errors.Is(err, wsaENetUnreach) || errors.Is(err, wsaEHostUnreach)
}
