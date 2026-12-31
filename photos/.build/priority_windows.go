package main

import "syscall"

func lowPriority() {
	kernel := syscall.NewLazyDLL("kernel32.dll")
	process, _, _ := kernel.NewProc("GetCurrentProcess").Call()
	kernel.NewProc("SetPriorityClass").Call(process, 0x4000) // BELOW_NORMAL_PRIORITY_CLASS
}
