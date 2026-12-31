//go:build darwin || linux

package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
)

func run(ctx context.Context, program string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, program, args...)
	cmd.Env = append(os.Environ(), "LC_ALL=C", "SYSTEMD_COLORS=0")
	out, err := cmd.Output()
	if err == nil {
		return string(out), nil
	}
	if ctx.Err() != nil {
		return "", timeout
	}
	if errors.Is(err, os.ErrPermission) {
		return "", denied
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		msg := strings.ToLower(string(exit.Stderr))
		for _, s := range []string{"permission denied", "access denied", "not permitted", "requires root", "authentication", "not authorized", "not privileged"} {
			if strings.Contains(msg, s) {
				return "", denied
			}
		}
		if strings.Contains(msg, "not found") || strings.Contains(msg, "could not find service") || strings.Contains(msg, "not loaded") {
			return "", missing
		}
	}
	return "", failed
}
