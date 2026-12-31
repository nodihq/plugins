//go:build darwin || linux

package main

import (
	"context"
	"errors"
	"os"
	"syscall"

	"github.com/shirou/gopsutil/v4/process"
)

func endProcess(ctx context.Context, req target) error {
	handle, err := os.FindProcess(int(req.PID))
	if err != nil {
		return err
	}
	defer handle.Release()
	// CreateTime is cached by gopsutil. Always use a fresh Process here.
	p := process.Process{Pid: req.PID}
	started, err := p.CreateTimeWithContext(ctx)
	// Darwin returns EIO for a missing kern.proc.pid record.
	if errors.Is(err, syscall.ESRCH) || errors.Is(err, syscall.EIO) {
		return gone
	}
	if err != nil {
		return err
	}
	if started != req.Started {
		return gone
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if req.Force {
		return handle.Kill()
	}
	return handle.Signal(syscall.SIGTERM)
}
