package main

import (
	"context"
	"encoding/json"
	"math/rand/v2"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/nodihq/sdk"
)

type source struct {
	Type          string
	Items         []item
	Device, Input string
	Index         int
	Position      float64
	Shuffle       bool
	Repeat        string
}
type playRequest struct {
	Output string
	Volume *float64
	Source source
}
type session struct {
	id, plugin, state, output string
	defaultOutput             bool
	requestedInput            string
	volume, duration          float64
	src                       source
	order                     []int
	revision, failures        int
	problem                   string
	current, next             *track
	nextIndex                 int
}

var sessions = map[string]*session{}
var playMu, commandMu sync.Mutex
var playbackFeed feed
var noSession = fail(nodi.CodeNotFound, "This playback has ended.")
var ticking bool

func (s *session) files() bool { return s.src.Type == "files" }
func (s *session) reorder() {
	s.revision++
	s.order = make([]int, len(s.src.Items))
	for i := range s.order {
		s.order[i] = i
	}
	if s.src.Shuffle {
		i := s.src.Index
		s.order[0], s.order[i] = i, 0
		rand.Shuffle(len(s.order)-1, func(i, j int) { s.order[i+1], s.order[j+1] = s.order[j+1], s.order[i+1] })
	}
	s.clearNext()
}

// An edit renumbers queue entries. Match occurrences of the same file in
// queue order, reserving the playing occurrence before matching duplicates.
func (s *session) replaceQueue(items []item, index int) {
	old := s.src.Items
	current := s.src.Index
	same := old[current] == items[index]
	if s.src.Shuffle {
		positions := make(map[item][]int, len(items))
		for i, file := range items {
			if !same || i != index {
				positions[file] = append(positions[file], i)
			}
		}
		matched := make([]int, len(old))
		used := make([]bool, len(items))
		for i, file := range old {
			if same && i == current {
				matched[i] = index
			} else if indexes := positions[file]; len(indexes) > 0 {
				matched[i] = indexes[0]
				positions[file] = indexes[1:]
			} else {
				matched[i] = -1
				continue
			}
			used[matched[i]] = true
		}
		order := make([]int, 0, len(items))
		for _, i := range s.order {
			if matched[i] >= 0 {
				order = append(order, matched[i])
			}
		}
		for i := range items {
			if !used[i] {
				order = append(order, i)
			}
		}
		s.order = order
		s.revision++
		s.clearNext()
	}
	s.src.Items, s.src.Index = items, index
	if !s.src.Shuffle {
		s.reorder()
	}
	if !same {
		s.duration = 0
		s.start(index, 0, false)
	}
}

func (s *session) clearNext() {
	if s.next != nil {
		s.next.cancel()
		s.next = nil
	}
}
func (s *session) cancel() {
	if s.current != nil {
		s.current.cancel()
		s.current = nil
	}
	s.clearNext()
}
func (s *session) following(delta int, auto bool) int {
	if auto && s.src.Repeat == "one" {
		return s.src.Index
	}
	i := slices.Index(s.order, s.src.Index) + delta
	if s.src.Repeat == "all" {
		i = (i + len(s.order)) % len(s.order)
	}
	if i < 0 {
		return s.order[0]
	}
	if i >= len(s.order) {
		return -1
	}
	return s.order[i]
}
func (s *session) start(i int, pos float64, auto bool) {
	if i < 0 {
		s.end(s.problem)
		return
	}
	if s.current != nil {
		s.current.cancel()
	}
	if s.src.Items[i] != s.src.Items[s.src.Index] {
		s.duration = 0
	}
	s.src.Index = i
	s.src.Position = pos
	if s.state != "paused" {
		s.state = "loading"
		if s.next != nil && s.nextIndex == i && pos == 0 {
			s.current = s.next
			s.next = nil
		} else {
			s.current = fileTrack(s.src.Items[i], pos)
		}
	} else {
		s.current = nil
	}
	s.clearNext()
	if !auto {
		s.problem = ""
		s.failures = 0
	}
}
func (s *session) end(problem string) {
	if sessions[s.id] != s {
		return
	}
	paused := s.state == "paused"
	s.cancel()
	s.state = "ended"
	s.problem = problem
	publish()
	delete(sessions, s.id)
	if !paused {
		releaseOutput(s.output)
	}
}
func (s *session) view() object {
	v := object{"id": s.id, "plugin": s.plugin, "state": s.state, "output": s.output, "volume": s.volume, "duration": nil, "position": nil}
	if s.files() {
		v["source"] = object{"type": "files", "item": s.src.Items[s.src.Index], "index": s.src.Index, "count": len(s.order), "shuffle": s.src.Shuffle, "repeat": s.src.Repeat, "revision": s.revision}
		v["position"] = s.src.Position
		if s.duration > 0 {
			v["duration"] = s.duration
		}
	} else {
		v["source"] = object{"type": "live", "device": s.src.Device, "input": s.src.Input}
	}
	if s.problem != "" {
		v["error"] = s.problem
	}
	return v
}
func snapshot() any {
	list := []object{}
	for _, s := range sessions {
		list = append(list, s.view())
	}
	return object{"sessions": list}
}
func publish() {
	if len(playbackFeed.watchers) > 0 {
		playbackFeed.send(snapshot())
	}
}
func watch(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
	if parse(raw, &struct{}{}) != nil {
		return nil, invalid
	}
	return playbackFeed.serve(ctx, in, &playMu, snapshot)
}
func tick() {
	if ticking {
		return
	}
	ticking = true
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for range ticker.C {
			playMu.Lock()
			active := false
			for _, s := range sessions {
				if s.files() && s.state == "playing" {
					active = true
					break
				}
			}
			if active {
				publish()
			} else {
				ticking = false
			}
			playMu.Unlock()
			if !active {
				return
			}
		}
	}()
}

// One hardware stream per output. Each session has its own gain and decoder.
// Accumulate before saturating so mixing can never wrap signed PCM.
type speaker struct {
	h     audioHandle
	stop  chan struct{}
	users int
	mix   []float64
}

var speakers = map[string]*speaker{}

func acquireOutput(id string) (string, error) {
	inv, err := enumerate()
	if err != nil {
		return "", err
	}
	d, err := lookup(inv.Outputs, id, missingOutput)
	if err != nil {
		return "", err
	}
	playMu.Lock()
	if m := speakers[d.ID]; m != nil {
		m.users++
		playMu.Unlock()
		return d.ID, nil
	}
	playMu.Unlock()
	m := &speaker{users: 1, stop: make(chan struct{})}
	h, err := openAudio(d, func(p []int16) {
		clear(p)
		playMu.Lock()
		defer playMu.Unlock()
		if speakers[d.ID] != m {
			return
		}
		if cap(m.mix) < len(p) {
			m.mix = make([]float64, len(p))
		}
		mix := m.mix[:len(p)]
		clear(mix)
		for _, s := range sessions {
			if s.output == d.ID && s.state != "paused" {
				s.render(mix)
			}
		}
		for i, v := range mix {
			p[i] = clamp(v)
		}
	})
	if err != nil {
		return "", err
	}
	m.h = h
	playMu.Lock()
	speakers[d.ID] = m
	playMu.Unlock()
	go monitorDevice(d, h, m.stop, func(err error) {
		commandMu.Lock()
		defer commandMu.Unlock()
		playMu.Lock()
		defer playMu.Unlock()
		if speakers[d.ID] != m {
			return
		}
		for _, s := range sessions {
			if s.output == d.ID && s.state != "paused" && (err != defaultChanged || s.defaultOutput) {
				s.end(message(err))
			}
		}
	})
	return d.ID, nil
}
func releaseOutput(id string) {
	m := speakers[id]
	if m == nil {
		return
	}
	m.users--
	if m.users == 0 {
		delete(speakers, id)
		close(m.stop)
		go m.h.close()
	}
}
func (s *session) render(dst []float64) {
	for len(dst) > 0 && s.current != nil {
		t := s.current
		if len(t.pending) == 0 {
			select {
			case p, ok := <-t.packets:
				if !ok {
					if !s.files() {
						s.end(t.err)
						return
					}
					if t.err != "" {
						s.failures++
						s.problem = t.err
						if s.failures >= min(3, len(s.order)) {
							s.end(t.err)
							return
						}
						publish()
					} else {
						s.failures = 0
					}
					s.start(s.following(1, t.err == ""), 0, true)
					if s.state == "ended" {
						return
					}
					publish()
					continue
				}
				t.pending = p

				if s.files() && s.next == nil {
					i := s.following(1, true)
					if i >= 0 {
						s.nextIndex = i
						s.next = fileTrack(s.src.Items[i], 0)
					}
				}
			default:
				return
			}
		}
		if s.state == "loading" {
			s.state = "playing"
			s.problem = ""
			s.duration = t.duration
			if s.files() {
				tick()
			}
			publish()
		}
		n := min(len(dst), len(t.pending))
		for i, v := range t.pending[:n] {
			dst[i] += s.volume * float64(v)
		}
		if s.files() {
			s.src.Position += float64(n) / 96000
		}
		dst = dst[n:]
		t.pending = t.pending[n:]
	}
}

func validQueue(items []item, i int) bool {
	if len(items) > 5000 || i < 0 || i >= len(items) {
		return false
	}
	for _, it := range items {
		if it.Device == "" || it.Path == "" || strings.ContainsRune(it.Path, 0) {
			return false
		}
	}
	data, _ := json.Marshal(items)
	return len(data) <= (1<<20)-30000
}
func validMode(s string) bool     { return s == "off" || s == "all" || s == "one" }
func validVolume(v *float64) bool { return v != nil && *v >= 0 && *v <= 1 }
func play(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {

	req := playRequest{}
	if parse(raw, &req) != nil || utf8.RuneCountInString(req.Output) > 256 || req.Volume != nil && !validVolume(req.Volume) {
		return nil, invalid
	}
	src := req.Source
	if src.Repeat == "" {
		src.Repeat = "off"
	}
	s := &session{id: token(), plugin: in.Caller.Plugin, src: src, volume: 1, state: "loading"}
	if req.Volume != nil {
		s.volume = *req.Volume
	}
	if s.files() {
		if src.Input != "" || src.Device != "" || !validQueue(src.Items, src.Index) || src.Position < 0 || !validMode(src.Repeat) {
			return nil, invalid
		}
		s.reorder()
	} else if src.Type == "live" && src.Items == nil && src.Device != "" && utf8.RuneCountInString(src.Input) <= 256 {
		// Preserve an omitted input for capture even if we know the current
		// local default's display ID for watch.
		s.requestedInput = src.Input
		if in.Resource == "/pending" && in.Caller.Plugin == "nodihq.recorder" && strings.HasPrefix(src.Input, "browser-") {
			_, err := nodi.Devices.Call(ctx, nodi.DeviceCall{Device: src.Device, Capability: capability, Version: 1, Operation: "ready", Input: object{"input": src.Input}, Timeout: 5 * time.Minute})
			if err != nil {
				return nil, err
			}
		}
		devices, err := nodi.Devices.List(ctx)
		if err != nil {
			return nil, err
		}
		for _, d := range devices {
			if !d.Self || d.ID != src.Device {
				continue
			}
			if strings.HasPrefix(src.Input, "browser-") {
				inputMu.Lock()
				present := inputs[src.Input] != nil
				inputMu.Unlock()
				if !present {
					return nil, missingInput
				}
			} else {
				inv, err := enumerate()
				if err != nil {
					return nil, err
				}
				dev, err := lookup(inv.Inputs, src.Input, missingInput)
				if err != nil {
					return nil, err
				}
				if dev.Kind == "system" {
					return nil, fail(nodi.CodeInvalidInput, "Choose a different device to avoid audio feedback.")
				}
				s.src.Input = dev.ID
			}
		}
	} else {
		return nil, invalid
	}
	commandMu.Lock()
	defer commandMu.Unlock()
	id, err := acquireOutput(req.Output)
	if err != nil {
		return nil, err
	}
	playMu.Lock()
	defer playMu.Unlock()
	if ctx.Err() != nil {
		releaseOutput(id)
		return nil, ctx.Err()
	}
	s.output = id
	s.defaultOutput = req.Output == ""
	s.replaceOnOutput()
	if len(sessions) >= 32 {
		releaseOutput(id)
		return nil, busy
	}
	sessions[s.id] = s
	publish()
	if s.files() {
		s.current = fileTrack(src.Items[src.Index], src.Position)
	} else {
		s.current = liveTrack(src.Device, s.requestedInput)
	}
	return object{"session": s.id}, nil
}
func (s *session) replaceOnOutput() {
	for _, old := range sessions {
		if old != s && old.output == s.output && old.plugin == s.plugin {
			old.end("")
		}
	}
}
func items(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
	var req struct{ Session string }
	if parse(raw, &req) != nil {
		return nil, invalid
	}
	playMu.Lock()
	defer playMu.Unlock()
	s := sessions[req.Session]
	if s == nil {
		return nil, noSession
	}
	if !s.files() {
		return nil, invalid
	}
	return object{"items": s.src.Items, "order": s.order}, nil
}

type command struct {
	Session, Action, Output string
	Index                   *int
	Volume, Position        *float64
	Repeat                  *string
	Shuffle                 *bool
	Items                   []item
}

func control(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
	var req command
	if parse(raw, &req) != nil {
		return nil, invalid
	}
	commandMu.Lock()
	defer commandMu.Unlock()
	playMu.Lock()
	defer playMu.Unlock()
	s := sessions[req.Session]
	if s == nil {
		return nil, noSession
	}
	switch req.Action {
	case "stop":
		s.end("")
		return nil, nil
	case "pause":
		if s.state == "paused" {
			return nil, nil
		}
		if !s.files() {
			s.cancel()
		}
		s.state = "paused"
		releaseOutput(s.output)
	case "resume", "output":
		resume := req.Action == "resume"
		if resume && s.state != "paused" {
			return nil, nil
		}
		id := req.Output
		if resume {
			if s.defaultOutput {
				id = ""
			} else {
				id = s.output
			}
		} else if id == "" {
			return nil, invalid
		}
		paused := s.state == "paused"
		playMu.Unlock()
		output, err := acquireOutput(id)
		playMu.Lock()
		if err != nil {
			return nil, err
		}
		if sessions[req.Session] != s {
			releaseOutput(output)
			return nil, noSession
		}
		if !paused {
			releaseOutput(s.output)
		}
		s.output = output
		s.defaultOutput = id == ""
		s.replaceOnOutput()
		if paused && !resume {
			releaseOutput(output)
		}
		if resume {
			s.state = "loading"
			if !s.files() {
				s.current = liveTrack(s.src.Device, s.requestedInput)
			} else if s.current == nil {
				s.start(s.src.Index, s.src.Position, false)
			}
		}
	case "volume":
		if !validVolume(req.Volume) {
			return nil, invalid
		}
		s.volume = *req.Volume
	default:
		if !s.files() {
			return nil, invalid
		}
		switch req.Action {
		case "next", "previous":
			delta := 1
			if req.Action == "previous" {
				delta = -1
			}
			s.start(s.following(delta, false), 0, false)
		case "seek":
			if req.Position == nil || *req.Position < 0 {
				return nil, invalid
			}
			if s.duration > 0 && *req.Position >= s.duration {
				s.start(s.following(1, true), 0, false)
			} else {
				s.start(s.src.Index, *req.Position, false)
			}
		case "jump":
			if req.Index == nil || *req.Index < 0 || *req.Index >= len(s.order) {
				return nil, invalid
			}
			s.start(*req.Index, 0, false)
		case "mode":
			if req.Repeat != nil {
				if !validMode(*req.Repeat) {
					return nil, invalid
				}
				s.src.Repeat = *req.Repeat
				s.clearNext()
			}
			if req.Shuffle != nil && *req.Shuffle != s.src.Shuffle {
				s.src.Shuffle = *req.Shuffle
				s.reorder()
			}
		case "queue":
			if req.Index == nil || !validQueue(req.Items, *req.Index) {
				return nil, invalid
			}
			s.replaceQueue(req.Items, *req.Index)
		default:
			return nil, invalid
		}
	}
	if s.state != "ended" {
		publish()
	}
	return nil, nil
}
