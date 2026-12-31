package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/nodihq/sdk"
	"github.com/shirou/gopsutil/v4/process"
)

var (
	invalid = &nodi.Error{Code: nodi.CodeInvalidInput, Message: "Invalid target."}
	denied  = &nodi.Error{Code: nodi.CodeDenied, Message: "Permission denied."}
	gone    = &nodi.Error{Code: nodi.CodeNotFound, Message: "The process has already ended."}
	missing = &nodi.Error{Code: nodi.CodeNotFound, Message: "The service no longer exists."}
	failed  = &nodi.Error{Code: nodi.CodeFailed, Message: "The operation failed."}
	timeout = &nodi.Error{Code: nodi.CodeTimeout, Message: "The operation timed out."}
)

func main() {
	process.EnableBootTimeCache(true)
	for op, handler := range map[string]nodi.Handler{"watch": watch, "end": end, "service": control} {
		if err := nodi.On(op, handler); err != nil {
			log.Fatal(err)
		}
	}
	if err := nodi.Main(); err != nil {
		log.Fatal(err)
	}
}

type service struct {
	Name        string `json:"name"`
	Scope       string `json:"scope"`
	Description string `json:"description"`
	State       string `json:"state"`
	Startup     string `json:"startup"`
}

type serviceRequest struct{ Name, Scope, Action string }

func control(ctx context.Context, data json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	var req serviceRequest
	if json.Unmarshal(data, &req) != nil || req.Name == "" || strings.ContainsRune(req.Name, 0) {
		return nil, invalid
	}
	switch req.Action {
	case "start", "stop", "restart":
		ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
		defer cancel()
		return nil, changeService(ctx, req)
	default:
		return nil, invalid
	}
}

type target struct {
	PID     int32
	Started int64
	Force   bool
}

func end(ctx context.Context, data json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	var req target
	if json.Unmarshal(data, &req) != nil || req.PID <= 0 || req.Started <= 0 {
		return nil, invalid
	}
	err := endProcess(ctx, req)
	switch {
	case errors.Is(err, os.ErrProcessDone), errors.Is(err, os.ErrNotExist), errors.Is(err, process.ErrorProcessNotRunning):
		err = gone
	case errors.Is(err, os.ErrPermission):
		err = denied
	}
	return nil, err
}

// Each JSON line is one row. Long commands and descriptions can span
// several lines. Only a final marker publishes the new snapshot.
func writeRow(enc *json.Encoder, row any, field *string) error {
	const limit = 128 << 10
	for field != nil && len(*field) > limit {
		n := limit
		for !utf8.RuneStart((*field)[n]) && n > 0 {
			n--
		}
		if n == 0 {
			n = limit
		}
		if err := enc.Encode(map[string]string{"part": (*field)[:n]}); err != nil {
			return err
		}
		*field = (*field)[n:]
	}
	return enc.Encode(row)
}

func watch(ctx context.Context, data json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
	var req struct{ View string }
	if !call.TwoWay || json.Unmarshal(data, &req) != nil {
		return nil, invalid
	}
	interval := 2 * time.Second
	if req.View == "services" {
		interval = 10 * time.Second
	} else if req.View != "processes" {
		return nil, invalid
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	refresh := make(chan struct{}, 1)
	go readRefresh(call.Read, refresh, cancel)
	tick := time.NewTicker(interval)
	defer tick.Stop()
	out := bufio.NewWriterSize(call.Write, 32<<10)
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
	var samples map[int32]sample
	var reader serviceReader
	for ctx.Err() == nil {
		var err error
		var warning string
		if req.View == "processes" {
			samples, err = processes(ctx, enc, samples)
		} else {
			var rows []service
			rows, warning, err = reader.services(ctx)
			if err == nil {
				for _, row := range rows {
					if err = writeRow(enc, &row, &row.Description); err != nil {
						break
					}
				}
			}
		}
		if err != nil {
			return nil, err
		}
		if err = enc.Encode(map[string]any{"done": true, "os": runtime.GOOS, "warning": warning}); err != nil {
			return nil, err
		}
		if err = out.Flush(); err != nil {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, nil
		case <-tick.C:
		case <-refresh:
			tick.Reset(interval)
		}
	}
	return nil, nil
}

// One byte requests an immediate read. There are no commands on this stream.
func readRefresh(r io.Reader, refresh chan<- struct{}, cancel context.CancelFunc) {
	defer cancel()
	var buf [32]byte
	for {
		if _, err := r.Read(buf[:]); err != nil {
			return
		}
		select {
		case refresh <- struct{}{}:
		default:
		}
	}
}
