package main

import (
	"context"
	"encoding/json"
	"math"
	"runtime"
	"strconv"
	"time"

	"github.com/shirou/gopsutil/v4/process"
)

type processRow struct {
	PID     int32    `json:"pid"`
	Started int64    `json:"started"`
	Name    string   `json:"name"`
	User    string   `json:"user"`
	Command *string  `json:"command,omitempty"`
	CPU     *float64 `json:"cpu,omitempty"`
	Memory  *uint64  `json:"memory,omitempty"`
}

type sample struct {
	started int64
	at      time.Time
	seconds float64
	command string
}

func processes(ctx context.Context, enc *json.Encoder, previous map[int32]sample) (map[int32]sample, error) {
	list, err := process.ProcessesWithContext(ctx)
	if err != nil {
		return nil, failed
	}
	next := make(map[int32]sample, len(list))
	for _, p := range list {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		row := processRow{PID: p.Pid}
		row.Started, _ = p.CreateTimeWithContext(ctx)
		prior, exists := previous[row.PID]
		same := exists && row.Started > 0 && prior.started == row.Started
		current := sample{started: row.Started}
		if times, err := p.TimesWithContext(ctx); err == nil {
			current.at = time.Now()
			current.seconds = times.User + times.System
			elapsed := current.at.Sub(prior.at).Seconds()
			if same && !prior.at.IsZero() && elapsed > 0 && current.seconds >= prior.seconds {
				// CPU seconds per elapsed second, so one busy core is 100%.
				usage := math.Round((current.seconds-prior.seconds)*1000/elapsed) / 10
				row.CPU = &usage
			}
		}
		if mem, err := p.MemoryInfoWithContext(ctx); err == nil {
			// On Darwin a denied proc_pidinfo can yield an empty task
			// record without an error for both memory and CPU.
			if runtime.GOOS == "darwin" && mem.RSS == 0 && mem.VMS == 0 {
				current.at = time.Time{}
				row.CPU = nil
			} else {
				row.Memory = &mem.RSS
			}
		}
		if name, err := p.NameWithContext(ctx); err == nil {
			row.Name = name
		}
		if user, err := p.UsernameWithContext(ctx); err == nil && user != "" {
			row.User = user
		} else if runtime.GOOS == "linux" {
			// A directory or dynamic account may not be in the local passwd file.
			if ids, err := p.UidsWithContext(ctx); err == nil && len(ids) > 0 {
				row.User = strconv.FormatUint(uint64(ids[0]), 10)
			}
		}
		if command, err := p.CmdlineWithContext(ctx); err == nil {
			current.command = command
		}
		next[row.PID] = current
		if !same || prior.command != current.command {
			row.Command = &current.command
		}
		if err := writeRow(enc, &row, row.Command); err != nil {
			return nil, err
		}
	}
	return next, nil
}
