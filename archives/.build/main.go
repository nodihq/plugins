// Archives keeps one index per open browser and no state between connections.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/nodihq/sdk"
)

func main() {
	for name, h := range map[string]nodi.Handler{"browse": browse, "extract": operation(false), "create": operation(true)} {
		if err := nodi.On(name, h); err != nil {
			panic(err)
		}
	}
	if nodi.Main() != nil {
		os.Exit(1)
	}
}

type source struct {
	Path, Pass, Encoding, Stamp string
}

type request struct {
	source
	Destination, Remote, Folder, Name, Format string
	All                                       bool
}

var (
	invalid     = errors.New("invalid input")
	unsupported = errors.New("unsupported")
	changed     = errors.New("changed")
	locked      = errors.New("locked")
	damaged     = errors.New("damaged")
)

const (
	codeLocked      = "LOCKED"
	codeUnsupported = "UNSUPPORTED"
	codeChanged     = "CHANGED"
	codeDamaged     = "DAMAGED"
)

func code(err error) string {
	var api *nodi.Error
	switch {
	case err == nil:
		return ""
	case errors.As(err, &api):
		return api.Code
	case errors.Is(err, context.Canceled):
		return nodi.CodeCanceled
	case errors.Is(err, os.ErrNotExist):
		return nodi.CodeNotFound
	case errors.Is(err, os.ErrPermission):
		return nodi.CodeDenied
	case errors.Is(err, invalid):
		return nodi.CodeInvalidInput
	case errors.Is(err, locked):
		return codeLocked
	case errors.Is(err, unsupported):
		return codeUnsupported
	case errors.Is(err, changed):
		return codeChanged
	case errors.Is(err, damaged):
		return codeDamaged
	}
	return nodi.CodeFailed
}

type event struct {
	Type   string `json:"type"`
	Name   string `json:"name,omitempty"`
	Reason string `json:"reason,omitempty"`
	Count  int    `json:"count"`
	Bytes  int64  `json:"bytes"`
}

type job struct {
	context.Context
	request
	send     *json.Encoder
	choices  chan string
	secrets  chan string
	policy   string
	selected map[string]bool
	paths    []string
	current  string
	count    int
	bytes    int64
	last     time.Time
	buf      []byte
}

func (j *job) emit(kind, name, reason string) error {
	return j.send.Encode(event{kind, name, reason, j.count, j.bytes})
}

func (j *job) progress(name string) error {
	if err := j.Err(); err != nil {
		return err
	}
	j.current = name
	if time.Since(j.last) < 150*time.Millisecond {
		return nil
	}
	j.last = time.Now()
	return j.emit("progress", name, "")
}

type meter struct {
	j *job
	w io.Writer
}

func (m meter) Write(b []byte) (int, error) {
	if err := m.j.progress(m.j.current); err != nil {
		return 0, err
	}
	n, err := m.w.Write(b)
	m.j.bytes += int64(n)
	return n, err
}

func (j *job) copy(w io.Writer, r io.Reader) error {
	_, err := io.CopyBuffer(meter{j, w}, struct{ io.Reader }{r}, j.buf)
	return err
}

// Input lines carry one selected path each. An empty line object ends the
// selection. Subsequent commands may answer the conflict prompt or cancel.
type command struct {
	Path, Choice, Pass string
	Cancel             bool
}

func (j *job) listen(in *json.Decoder, cancel context.CancelFunc) {
	defer cancel()
	for {
		var c command
		if in.Decode(&c) != nil || c.Cancel {
			return
		}
		if c.Pass != "" {
			select {
			case j.secrets <- c.Pass:
			case <-j.Done():
				return
			}
			continue
		}
		switch c.Choice {
		case "replace", "skip", "both":
			select {
			case j.choices <- c.Choice:
			case <-j.Done():
				return
			}
		default:
			return
		}
	}
}

func operation(create bool) nodi.Handler {
	return func(ctx context.Context, data json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		j := &job{Context: ctx, send: json.NewEncoder(call.Write), choices: make(chan string), secrets: make(chan string), selected: make(map[string]bool), buf: make([]byte, 128<<10)}
		if json.Unmarshal(data, &j.request) != nil || j.Destination == "" {
			return nil, invalid
		}
		input := json.NewDecoder(call.Read)
		for {
			var c command
			if err := input.Decode(&c); err != nil {
				return nil, err
			}
			if c.Cancel {
				return nil, j.emit("end", "", nodi.CodeCanceled)
			}
			if c.Path == "" {
				break
			}
			if create {
				if !filepath.IsAbs(c.Path) {
					return nil, invalid
				}
				j.paths = append(j.paths, filepath.Clean(c.Path))
			} else {
				j.selected[c.Path] = true
			}
		}
		go j.listen(input, cancel)
		var err error
		if create {
			err = j.pack()
		} else {
			err = j.extract()
		}
		if ctx.Err() != nil && err != nil {
			err = ctx.Err()
		}
		var api *nodi.Error
		if errors.As(err, &api) && api.Code == nodi.CodeLoginRequired {
			j.emit("progress", j.current, "")
			return nil, api
		}
		return nil, j.emit("end", j.current, code(err))
	}
}
