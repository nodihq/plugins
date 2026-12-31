package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/nodihq/sdk"
)

const capability = "plugin.nodihq.recorder"

type object = map[string]any
type handler func(context.Context, json.RawMessage, nodi.Invocation) (any, error)

func bind(name string, h handler) {
	err := nodi.OnOpen(name, func(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (json.RawMessage, error) {
		v, err := h(ctx, raw, in)
		if err != nil || v == nil {
			return nil, err
		}
		return json.Marshal(v)
	})
	if err != nil {
		panic(err)
	}
}

func main() {
	bind("devices", func(_ context.Context, raw json.RawMessage, _ nodi.Invocation) (any, error) {
		if parse(raw, &struct{}{}) != nil {
			return nil, invalid
		}
		return enumerate()
	})
	bind("capture", capture)
	bind("offer", offerBrowser)
	bind("browser", browser)
	bind("ready", browserReady)
	bind("record", startRecording)
	bind("finish", stopRecording)
	bind("activity", activity)
	bind("list", listFiles)
	bind("folder", setFolder)
	bind("rename", fileEdit(false))
	bind("delete", fileEdit(true))
	bind("play", play)
	bind("control", control)
	bind("items", items)
	bind("watch", watch)
	nodi.OnEvent("stop", func(context.Context) error { shutdown(); return nil })
	if err := nodi.Main(); err != nil {
		panic(err)
	}
}

func fail(code, msg string) error { return &nodi.Error{Code: code, Message: msg} }

var (
	invalid       = fail(nodi.CodeInvalidInput, "Check the selected source and playback options.")
	busy          = fail(nodi.CodeBusy, "Too many audio streams are open.")
	missingInput  = fail(nodi.CodeNotFound, "This input is no longer available.")
	missingOutput = fail(nodi.CodeNotFound, "This output is no longer available.")
	noDevice      = fail(nodi.CodeFailed, "No audio device is available.")
	denied        = fail(nodi.CodeFailed, "Allow microphone access in system settings.")
	occupied      = fail(nodi.CodeFailed, "Another application is using this audio device.")
	audioFailed   = fail(nodi.CodeFailed, "The audio device could not start.")
)

func message(err error) string {
	var e *nodi.Error
	if errors.As(err, &e) {
		return e.Message
	}
	if err != nil {
		return err.Error()
	}
	return ""
}
func parse(raw []byte, v any) error {
	raw = bytes.TrimSpace(raw)
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if len(raw) == 0 || raw[0] != '{' || d.Decode(v) != nil {
		return invalid
	}
	return nil
}
func token() string { var b [16]byte; rand.Read(b[:]); return hex.EncodeToString(b[:]) }

// Each watcher has an independent mailbox. Disconnect stalled clients rather
// than losing a terminal update or blocking the audio threads.
type feed struct{ watchers map[chan []byte]struct{} }

func (f *feed) send(v any) {
	if len(f.watchers) == 0 {
		return
	}
	b, _ := json.Marshal(v)
	b = append(b, '\n')
	for c := range f.watchers {
		select {
		case c <- b:
		default:
			delete(f.watchers, c)
			close(c)
		}
	}
}
func (f *feed) serve(ctx context.Context, in nodi.Invocation, mu *sync.Mutex, snapshot func() any) (any, error) {
	if err := in.Start(object{}); err != nil {
		return nil, err
	}
	c := make(chan []byte, 32)
	mu.Lock()
	if f.watchers == nil {
		f.watchers = make(map[chan []byte]struct{})
	}
	f.watchers[c] = struct{}{}
	b, _ := json.Marshal(snapshot())
	c <- append(b, '\n')
	mu.Unlock()
	defer func() { mu.Lock(); delete(f.watchers, c); mu.Unlock() }()
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case b, ok := <-c:
			if !ok {
				return nil, busy
			}
			if _, err := in.Write.Write(b); err != nil {
				return nil, err
			}
		}
	}
}

type format struct {
	Rate     int `json:"rate"`
	Channels int `json:"channels"`
}

func (f format) valid() bool {
	return f.Rate >= 8000 && f.Rate <= 384000 && (f.Channels == 1 || f.Channels == 2)
}

var standard = format{48000, 2}

type endpoint struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Kind    string `json:"kind,omitempty"`
	Default bool   `json:"default"`
	native  string
}
type inventory struct {
	Inputs  []endpoint `json:"inputs"`
	Outputs []endpoint `json:"outputs"`
}

func emptyInventory() inventory { return inventory{[]endpoint{}, []endpoint{}} }
func lookup(all []endpoint, id string, missing error) (endpoint, error) {
	for _, d := range all {
		if d.ID == id || id == "" && d.Default {
			return d, nil
		}
	}
	if id == "" {
		return endpoint{}, noDevice
	}
	return endpoint{}, missing
}

type audioHandle struct {
	close  func()
	failed <-chan error
}
type deviceIO func([]int16)

var defaultChanged = errors.New("The default audio device changed.")

func monitorDevice(d endpoint, h audioHandle, stop <-chan struct{}, lost func(error)) {
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case err := <-h.failed:
			lost(err)
			return
		case <-t.C:
			inv, err := enumerate()
			list := inv.Inputs
			if d.Kind == "" {
				list = inv.Outputs
			}
			now, miss := lookup(list, d.ID, noDevice)
			if err != nil || miss != nil {
				lost(errors.New("The audio device was disconnected."))
				return
			}
			// A physical stream can serve both named and default requests.
			// Keep monitoring it for the named users after a default switch.
			if !now.Default {
				lost(defaultChanged)
			}
		}
	}
}

// Streams can split an interleaved frame anywhere.
func readPCM(r io.Reader, f format, push deviceIO) error {
	size := 2 * f.Channels
	buf := make([]byte, size*max(1, f.Rate/50))
	rem := 0
	for {
		n, err := r.Read(buf[rem:])
		n += rem
		end := n - n%size
		if end > 0 {
			push(samples(buf[:end]))
		}
		rem = copy(buf, buf[end:n])
		if err != nil {
			return err
		}
	}
}

func portID(prefix, key string) string {
	if len(prefix)+len(key) <= 256 {
		return prefix + key
	}
	sum := sha256.Sum256([]byte(key))
	return prefix + hex.EncodeToString(sum[:])
}
