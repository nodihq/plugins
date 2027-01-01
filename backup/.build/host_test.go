//go:build !wasip1

package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nodihq/sdk"
)

// host takes the place of Nodi. It runs nodi.Main on a pair of pipes and
// answers the plugin. The backup, downloads and editor plugins each have a copy.
type host struct {
	// answer handles every request without a stream.
	answer func(method string, params json.RawMessage) (any, error)
	read   func(path string) ([]byte, error)
	write  func(path string, data []byte, replace bool) error

	mu      sync.Mutex
	in      *os.File
	next    uint64
	calls   map[uint64]*hostCall
	uploads map[string]*upload
}

type hostCall struct {
	lines chan json.RawMessage // what a two-way call writes, one JSON value each
	out   *io.PipeWriter
	done  chan packet
}

type upload struct {
	request uint64
	path    string
	replace bool
	data    []byte
}

type packet struct {
	Type      string          `json:"type"`
	ID        string          `json:"id,omitempty"`
	Protocol  int             `json:"protocol,omitempty"`
	Call      uint64          `json:"call,omitempty"`
	Request   uint64          `json:"request,omitempty"`
	Operation string          `json:"operation,omitempty"`
	Name      string          `json:"name,omitempty"`
	Timer     bool            `json:"timer,omitempty"`
	TwoWay    bool            `json:"twoWay,omitempty"`
	Input     any             `json:"input,omitempty"`
	Method    string          `json:"method,omitempty"`
	Params    json.RawMessage `json:"params,omitempty"`
	Output    any             `json:"output,omitempty"`
	Error     *nodi.Error     `json:"error,omitempty"`
	Stream    string          `json:"stream,omitempty"`
	Data      []byte          `json:"data,omitempty"`
	Bytes     int             `json:"bytes,omitempty"`
}

var (
	plugin      = host{calls: make(map[uint64]*hostCall), uploads: make(map[string]*upload)}
	startPlugin = sync.OnceFunc(func() {
		in, toPlugin, err := os.Pipe()
		if err != nil {
			panic(err)
		}
		fromPlugin, out, err := os.Pipe()
		if err != nil {
			panic(err)
		}
		// Main takes over both files before it answers hello.
		stdin, stdout := os.Stdin, os.Stdout
		os.Stdin, os.Stdout = in, out
		go func() { _ = nodi.Main() }()
		plugin.in = toPlugin
		ready := make(chan struct{})
		go plugin.receive(fromPlugin, ready)
		plugin.send(packet{Type: "hello", ID: "test", Protocol: 1})
		<-ready
		os.Stdin, os.Stdout = stdin, stdout
	})
)

func startHost() *host {
	startPlugin()
	return &plugin
}

func (h *host) send(p packet) {
	data, err := json.Marshal(p)
	if err != nil {
		panic(err)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, err := h.in.Write(append(binary.BigEndian.AppendUint32(nil, uint32(len(data))), data...)); err != nil {
		panic(err)
	}
}

func (h *host) receive(r io.Reader, ready chan struct{}) {
	for {
		var size [4]byte
		if _, err := io.ReadFull(r, size[:]); err != nil {
			return
		}
		data := make([]byte, binary.BigEndian.Uint32(size[:]))
		if _, err := io.ReadFull(r, data); err != nil {
			return
		}
		var p packet
		if err := json.Unmarshal(data, &p); err != nil {
			panic(err)
		}
		switch p.Type {
		case "ready":
			close(ready)
		case "request":
			h.request(p)
		case "cancel":
			h.mu.Lock()
			delete(h.uploads, fmt.Sprintf("r%d", p.Request))
			h.mu.Unlock()
		case "done":
			h.mu.Lock()
			c := h.calls[p.Call]
			delete(h.calls, p.Call)
			h.mu.Unlock()
			c.out.Close()
			c.done <- p
		case "bytes":
			h.mu.Lock()
			if u := h.uploads[p.Stream]; u != nil {
				u.data = append(u.data, p.Data...)
			}
			c := h.stream(p.Stream)
			h.mu.Unlock()
			if c != nil {
				_, _ = c.out.Write(p.Data)
			}
			h.send(packet{Type: "take", Stream: p.Stream, Bytes: len(p.Data)})
		case "end":
			h.mu.Lock()
			u := h.uploads[p.Stream]
			delete(h.uploads, p.Stream)
			h.mu.Unlock()
			if u != nil {
				h.reply(u.request, struct{}{}, h.write(u.path, u.data, u.replace))
			}
		}
	}
}

func (h *host) stream(name string) *hostCall {
	var n uint64
	if _, err := fmt.Sscanf(name, "c%d", &n); err != nil {
		return nil
	}
	return h.calls[n]
}

func (h *host) reply(request uint64, out any, err error) {
	if err == nil {
		h.send(packet{Type: "result", Request: request, Output: out})
		return
	}
	var known *nodi.Error
	if !errors.As(err, &known) {
		known = &nodi.Error{Code: nodi.CodeFailed, Message: err.Error()}
	}
	h.send(packet{Type: "result", Request: request, Error: known})
}

func (h *host) request(p packet) {
	var file struct {
		Path    string
		Replace bool
	}
	if strings.HasPrefix(p.Method, "files.") {
		if err := json.Unmarshal(p.Params, &file); err != nil {
			panic(err)
		}
	}
	stream := fmt.Sprintf("r%d", p.Request)
	switch p.Method {
	case "log":
	case "files.write":
		h.mu.Lock()
		h.uploads[stream] = &upload{request: p.Request, path: file.Path, replace: file.Replace}
		h.mu.Unlock()
	case "files.read":
		data, err := h.read(file.Path)
		h.reply(p.Request, map[string]int{"size": len(data)}, err)
		if err == nil {
			h.send(packet{Type: "bytes", Stream: stream, Data: data})
			h.send(packet{Type: "end", Stream: stream})
		}
	default:
		// An answer may call the plugin again.
		go func() {
			out, err := h.answer(p.Method, p.Params)
			h.reply(p.Request, out, err)
		}()
	}
}

func (h *host) start(p packet) (uint64, *hostCall) {
	r, w := io.Pipe()
	c := &hostCall{lines: make(chan json.RawMessage, 16), out: w, done: make(chan packet, 1)}
	go func() {
		defer close(c.lines)
		for d := json.NewDecoder(r); ; {
			var line json.RawMessage
			if d.Decode(&line) != nil {
				return
			}
			c.lines <- line
		}
	}()
	h.mu.Lock()
	h.next++
	p.Call = h.next
	h.calls[p.Call] = c
	h.mu.Unlock()
	h.send(p)
	return p.Call, c
}

// call runs an operation, a timer or an event and waits for it.
func (h *host) call(t *testing.T, p packet, out any) error {
	t.Helper()
	_, c := h.start(p)
	select {
	case reply := <-c.done:
		if reply.Error != nil {
			return reply.Error
		}
		if out == nil {
			return nil
		}
		data, err := json.Marshal(reply.Output)
		if err != nil {
			return err
		}
		return json.Unmarshal(data, out)
	case <-time.After(20 * time.Second):
		t.Fatalf("%s%s did not finish", p.Operation, p.Name)
		return nil
	}
}
