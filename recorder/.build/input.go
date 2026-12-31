package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/nodihq/sdk"
)

var le = binary.LittleEndian

func samples(b []byte) []int16 {
	p := make([]int16, len(b)/2)
	for i := range p {
		p[i] = int16(le.Uint16(b[i*2:]))
	}
	return p
}
func pcm(p []int16) []byte {
	b := make([]byte, len(p)*2)
	for i, v := range p {
		le.PutUint16(b[i*2:], uint16(v))
	}
	return b
}

type input struct {
	endpoint
	format
	mu      sync.Mutex
	sinks   map[*subscription]bool
	close   func()
	stopped chan struct{}
	demand  chan struct{}
	level   int32
}
type subscription struct {
	*input
	useDefault bool
	data       chan []int16
	err        error
}

var inputs = map[string]*input{}
var inputMu sync.Mutex
var changed = make(chan struct{})

func newInput(d endpoint, f format) *input {
	return &input{endpoint: d, format: f, sinks: map[*subscription]bool{}, stopped: make(chan struct{})}
}
func (a *input) push(p []int16) {
	a.mu.Lock()
	defer a.mu.Unlock()
	peak := int32(0)
	for _, s := range p {
		peak = max(peak, int32(s), -int32(s))
	}
	a.level = max(a.level, peak)
	// Chunks are immutable once shared. Each listener has at most 25 x 20 ms.
	for len(p) > 0 {
		n := min(len(p), a.Rate/50*a.Channels)
		data := append([]int16(nil), p[:n]...)
		p = p[n:]
		for sub, recording := range a.sinks {
			select {
			case sub.data <- data:
				continue
			default:
			}
			if recording {
				sub.err = errors.New("The disk could not keep up with the recording.")
				delete(a.sinks, sub)
				close(sub.data)
				continue
			}
			select {
			case <-sub.data:
			default:
			}
			sub.data <- data
		}
	}
}
func (a *input) drop(err error) {
	inputMu.Lock()
	defer inputMu.Unlock()
	if inputs[a.ID] != a {
		return
	}
	if err == defaultChanged {
		a.mu.Lock()
		for sub := range a.sinks {
			if sub.useDefault {
				sub.err = err
				close(sub.data)
				delete(a.sinks, sub)
			}
		}
		unused := len(a.sinks) == 0
		a.mu.Unlock()
		if !unused {
			return
		}
	}
	a.end(err)
}
func (a *input) end(err error) {
	delete(inputs, a.ID)
	close(a.stopped)
	a.mu.Lock()
	for sub := range a.sinks {
		sub.err = err
		close(sub.data)
		delete(a.sinks, sub)
	}
	a.mu.Unlock()
	if a.close != nil {
		a.close()
	}
}
func (sub *subscription) release() {
	inputMu.Lock()
	defer inputMu.Unlock()
	a := sub.input
	a.mu.Lock()
	if _, ok := a.sinks[sub]; ok {
		delete(a.sinks, sub)
		close(sub.data)
	}
	unused := len(a.sinks) == 0
	a.mu.Unlock()
	if unused && a.close != nil && inputs[a.ID] == a {
		a.end(nil)
	}
	if unused {
		a.notifyDemand()
	}
}

func (a *input) notifyDemand() {
	select {
	case a.demand <- struct{}{}:
	default:
	}
}

func subscribe(id string, recording bool) (*subscription, error) {
	inputMu.Lock()
	defer inputMu.Unlock()
	a := inputs[id]
	if a == nil {
		if strings.HasPrefix(id, "browser-") {
			return nil, missingInput
		}
		inv, err := enumerate()
		if err != nil {
			return nil, err
		}
		d, err := lookup(inv.Inputs, id, missingInput)
		if err != nil {
			return nil, err
		}
		a = inputs[d.ID]
		if a == nil {
			a = newInput(d, standard)
			h, err := openAudio(d, a.push)
			if err != nil {
				return nil, err
			}
			a.close = h.close
			inputs[d.ID] = a
			go monitorDevice(d, h, a.stopped, a.drop)
		}
	}
	count := 25
	if recording {
		count = 250
	}
	s := &subscription{input: a, useDefault: id == "", data: make(chan []int16, count)}
	a.mu.Lock()
	a.sinks[s] = recording
	a.mu.Unlock()
	a.notifyDemand()
	startMeter()
	return s, nil
}

func capture(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
	var req struct{ Input string }
	if parse(raw, &req) != nil || len([]rune(req.Input)) > 256 {
		return nil, invalid
	}
	s, err := subscribe(req.Input, false)
	if err != nil {
		return nil, err
	}
	defer s.release()
	if err := in.Start(s.format); err != nil {
		return nil, err
	}
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case p, ok := <-s.data:
			if !ok {
				return nil, s.err
			}
			if _, err := in.Write.Write(pcm(p)); err != nil {
				return nil, err
			}
		}
	}
}

// Output ports don't report connections. Advertise the format without PCM,
// and request a pipe only when something actually consumes this input.
func offerBrowser(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
	var req struct {
		Input string
		format
	}
	if parse(raw, &req) != nil || !req.valid() || !strings.HasPrefix(req.Input, "browser-") || len(req.Input) > 256 {
		return nil, invalid
	}
	a := newInput(endpoint{ID: req.Input, Name: "This browser", Kind: "microphone"}, req.format)
	a.demand = make(chan struct{}, 1)
	inputMu.Lock()
	if inputs[a.ID] != nil {
		inputMu.Unlock()
		return nil, busy
	}
	inputs[a.ID] = a
	close(changed)
	changed = make(chan struct{})
	inputMu.Unlock()
	// Closing or reloading the owning window completes any recording normally.
	defer a.drop(nil)
	if err := in.Start(object{}); err != nil {
		return nil, err
	}
	var sending bool
	for {
		select {
		case <-ctx.Done():
			return nil, nil
		case <-a.demand:
			a.mu.Lock()
			needed := len(a.sinks) != 0
			a.mu.Unlock()
			if needed == sending {
				continue
			}
			sending = needed
			var command byte
			if needed {
				command = 1
			}
			if _, err := in.Write.Write([]byte{command}); err != nil {
				return nil, err
			}
		}
	}
}

func browser(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
	var req struct{ Input string }
	if parse(raw, &req) != nil || !strings.HasPrefix(req.Input, "browser-") {
		return nil, invalid
	}
	inputMu.Lock()
	a := inputs[req.Input]
	inputMu.Unlock()
	if a == nil {
		return nil, missingInput
	}
	if err := in.Start(object{}); err != nil {
		return nil, err
	}
	err := readPCM(in.Read, a.format, a.push)
	if err == io.EOF || ctx.Err() != nil {
		return nil, nil
	}
	return nil, err
}

// A press can reach the backend before the browser has granted permission.
// Wait for this one random ID only. Public capture never waits on a missing ID.
func browserReady(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
	var req struct{ Input string }
	if parse(raw, &req) != nil || !strings.HasPrefix(req.Input, "browser-") {
		return nil, invalid
	}
	return nil, awaitBrowser(ctx, req.Input)
}
func awaitBrowser(ctx context.Context, id string) error {
	for {
		inputMu.Lock()
		a, wake := inputs[id], changed
		inputMu.Unlock()
		if a != nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-wake:
		}
	}
}

var activityFeed feed

func activity(ctx context.Context, _ json.RawMessage, in nodi.Invocation) (any, error) {
	return activityFeed.serve(ctx, in, &recMu, recordSnapshot)
}
func meters() {
	t := time.NewTicker(100 * time.Millisecond)
	defer t.Stop()
	for range t.C {
		inputMu.Lock()
		levels := map[string]float64{}
		for id, a := range inputs {
			a.mu.Lock()
			if len(a.sinks) > 0 {
				levels[id] = float64(a.level) / 32768
			}
			a.level = 0
			a.mu.Unlock()
		}
		if len(levels) == 0 {
			meterRunning = false
			inputMu.Unlock()
			return
		}
		inputMu.Unlock()
		recMu.Lock()
		if len(activityFeed.watchers) > 0 {
			activityFeed.send(object{"levels": levels})
		}
		recMu.Unlock()
	}
}

var meterRunning bool

func startMeter() {
	if !meterRunning {
		meterRunning = true
		go meters()
	}
}
