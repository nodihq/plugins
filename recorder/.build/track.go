package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"

	"github.com/nodihq/sdk"
)

type track struct {
	cancel   context.CancelFunc
	packets  chan []int16
	pending  []int16
	duration float64
	err      string
}

func newTrack(live bool) (context.Context, *track) {
	ctx, cancel := context.WithCancel(context.Background())
	capacity := 100
	if live {
		capacity = 24
	}
	return ctx, &track{cancel: cancel, packets: make(chan []int16, capacity)}
}
func (t *track) send(ctx context.Context, p []int16, live bool) bool {
	for len(p) > 0 {
		n := min(len(p), 1920)
		if live && len(t.packets) == cap(t.packets) {
			select {
			case <-t.packets:
			default:
			}
		}
		select {
		case <-ctx.Done():
			return false
		case t.packets <- p[:n]:
		}
		p = p[n:]
	}
	return true
}

func fileTrack(src item, pos float64) *track {
	ctx, t := newTrack(false)
	go func() {
		defer close(t.packets)
		defer t.cancel()
		defer func() {
			if recover() != nil {
				t.err = unsupported.Error()
			}
		}()
		f := &remoteFile{Context: ctx, item: src}
		d, err := f.decoder(pos)
		if err != nil || d.Rate < 1000 || d.Rate > 768000 || d.Channels < 1 || d.Channels > 32 {
			t.err = fileMessage(f.failure)
			return
		}
		t.duration = d.duration
		c := converter{format: d.format}
		played := false
		for ctx.Err() == nil {
			p, err := d.next()
			if len(p) > 0 {
				played = true
				if !t.send(ctx, c.convert(p), false) {
					return
				}
			}
			if err != nil {
				if err != io.EOF || !played && pos == 0 {
					t.err = fileMessage(f.failure)
				}
				return
			}
		}
	}()
	return t
}
func fileMessage(err error) string {
	if err == nil {
		return unsupported.Error()
	}
	var e *nodi.Error
	if errors.As(err, &e) {
		switch e.Code {
		case nodi.CodeLoginRequired:
			return e.Message
		case nodi.CodeSystemAccessOff:
			return "System access is off on the device with this file."
		case nodi.CodeDenied:
			return "Recorder cannot read files on that device."
		case nodi.CodeNotFound:
			return "The file no longer exists."
		case nodi.CodeUnavailable, nodi.CodeTimeout:
			return "The device with this file is offline."
		}
	}
	return "Could not read this file."
}

func liveTrack(d, id string) *track {
	ctx, t := newTrack(true)
	go func() {
		defer close(t.packets)
		defer t.cancel()
		call := nodi.DeviceCall{Device: d, Capability: capability, Version: 1, Operation: "capture", Input: object{"input": id}}
		out, stream, err := nodi.Devices.Open(ctx, call)
		if err != nil {
			t.err = message(err)
			return
		}
		var f format
		if json.Unmarshal(out, &f) != nil || !f.valid() {
			t.err = "The input format is unavailable."
			return
		}
		c := converter{format: f}
		err = readPCM(stream, f, func(p []int16) { t.send(ctx, c.convert(p), true) })
		if err == io.EOF && strings.HasPrefix(id, "browser-") {
			return
		}
		t.err = "The connection to the audio source ended."
		var e *nodi.Error
		if errors.As(err, &e) && e.Code != nodi.CodeUnavailable {
			t.err = e.Message
		}
	}()
	return t
}
