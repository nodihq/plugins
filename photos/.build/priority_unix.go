//go:build darwin || linux

package main

import "syscall"

func lowPriority() {
	_ = syscall.Setpriority(syscall.PRIO_PROCESS, 0, 10)
}
