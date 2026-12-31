package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/mewkiz/flac"
	"github.com/mewkiz/flac/frame"
	"github.com/mewkiz/flac/meta"
	"github.com/nodihq/sdk"
)

const blockSize = 4096

// Assemble a whole compressed frame in memory before committing it. A short
// write can then be truncated without losing any previous frame.
type writer struct {
	format
	file              *os.File
	buf               bytes.Buffer
	enc               *flac.Encoder
	pending           []int16
	total, checkpoint uint64
	size              int64
}

func newWriter(dir string, f format, started time.Time) (*writer, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, diskError(err)
	}
	w := &writer{format: f}
	base := started.Format("2006-01-02 15-04-05")
	for i := 1; ; i++ {
		name := base
		if i > 1 {
			name += fmt.Sprintf(" (%d)", i)
		}
		file, err := os.OpenFile(filepath.Join(dir, name+".flac"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		if err != nil {
			return nil, diskError(err)
		}
		w.file = file
		break
	}
	enc, err := flac.NewEncoder(&w.buf, &meta.StreamInfo{SampleRate: uint32(f.Rate), NChannels: uint8(f.Channels), BitsPerSample: 16, BlockSizeMin: blockSize, BlockSizeMax: blockSize})
	w.enc = enc
	if err == nil {
		err = w.commit()
	}
	if err != nil {
		w.file.Close()
		os.Remove(w.file.Name())
		return nil, diskError(err)
	}
	return w, nil
}

func (w *writer) commit() error {
	n, err := w.file.Write(w.buf.Bytes())
	if err != nil {
		w.file.Truncate(w.size)
		return err
	}
	w.size += int64(n)
	w.buf.Reset()
	return nil
}
func (w *writer) flush(p []int16) error {
	n := len(p) / w.Channels
	fr := &frame.Frame{Header: frame.Header{HasFixedBlockSize: true, BlockSize: uint16(n), Channels: frame.Channels(w.Channels - 1), BitsPerSample: 16}}
	for c := 0; c < w.Channels; c++ {
		sub := &frame.Subframe{Samples: make([]int32, n), NSamples: n}
		sub.Pred = frame.PredVerbatim
		for i := range sub.Samples {
			sub.Samples[i] = int32(p[i*w.Channels+c])
		}
		fr.Subframes = append(fr.Subframes, sub)
	}
	if err := w.enc.WriteFrame(fr); err != nil {
		return err
	}
	if err := w.commit(); err != nil {
		return err
	}
	w.total += uint64(n)
	if w.total-w.checkpoint >= uint64(w.Rate*3) {
		w.checkpoint = w.total
		return w.file.Sync()
	}
	return nil
}
func (w *writer) write(p []int16) error {
	w.pending = append(w.pending, p...)
	size := blockSize * w.Channels
	for len(w.pending) >= size {
		if err := w.flush(w.pending[:size]); err != nil {
			return err
		}
		w.pending = w.pending[size:]
	}
	return nil
}

func (w *writer) finish(err error) error {
	if err == nil && len(w.pending) > 0 {
		err = w.flush(w.pending)
	}
	// The stream is valid with unknown length and zero MD5 even if the process
	// dies. Patch only the rate/channel/depth/count field of STREAMINFO.
	var b [8]byte
	fields := uint64(w.Rate)<<44 | uint64(w.Channels-1)<<41 | 15<<36
	if w.total < 1<<36 {
		fields |= w.total
	}
	binary.BigEndian.PutUint64(b[:], fields)
	_, patch := w.file.WriteAt(b[:], 18)
	e := errors.Join(err, patch, w.file.Sync(), w.file.Close())
	if w.total == 0 {
		os.Remove(w.file.Name())
	}
	if e != nil {
		return diskError(e)
	}
	return nil
}
func diskError(err error) error {
	if errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.Errno(112)) && filepath.Separator == '\\' {
		return errors.New("The recording disk is full.")
	}
	if errors.Is(err, fs.ErrPermission) {
		return errors.New("Permission to write in the recordings folder was denied.")
	}
	return errors.New("Could not write to the recordings folder.")
}

type recording struct {
	ID      string `json:"id"`
	Input   string `json:"input"`
	Label   string `json:"label"`
	Name    string `json:"name"`
	Folder  string `json:"folder"`
	Started int64  `json:"started"`
	sub     *subscription
	done    chan struct{}
}

var recMu sync.Mutex
var recordings = map[string]*recording{}
var stopping bool
var lastFailure object

func recordSnapshot() any {
	list := []object{}
	for _, r := range recordings {
		list = append(list, object{"id": r.ID, "input": r.Input, "label": r.Label, "name": r.Name, "folder": r.Folder, "elapsed": time.Now().UnixMilli() - r.Started})
	}
	return object{"recordings": list, "failure": lastFailure}
}
func startRecording(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
	var req struct{ Input string }
	if parse(raw, &req) != nil || req.Input == "" {
		return nil, invalid
	}
	if strings.HasPrefix(req.Input, "browser-") {
		if err := awaitBrowser(ctx, req.Input); err != nil {
			return nil, err
		}
	}
	dir, err := folder(ctx)
	if err != nil {
		return nil, err
	}
	sub, err := subscribe(req.Input, true)
	if err != nil {
		return nil, err
	}
	recMu.Lock()
	defer recMu.Unlock()
	if recordings[sub.ID] != nil || stopping || ctx.Err() != nil {
		sub.release()
		return nil, fail(nodi.CodeBusy, "This input is already recording.")
	}
	now := time.Now()
	w, err := newWriter(dir, sub.format, now)
	if err != nil {
		sub.release()
		return nil, err
	}
	r := &recording{token(), sub.ID, sub.Name, filepath.Base(w.file.Name()), dir, now.UnixMilli(), sub, make(chan struct{})}
	recordings[sub.ID] = r
	lastFailure = nil
	activityFeed.send(recordSnapshot())
	go r.run(w)
	return object{"id": r.ID}, nil
}
func (r *recording) run(w *writer) {
	var err error
	for p := range r.sub.data {
		if err = w.write(p); err != nil {
			break
		}
	}
	r.sub.release()
	err = w.finish(err)
	if err == nil {
		err = r.sub.err
	}
	recMu.Lock()
	defer recMu.Unlock()
	delete(recordings, r.Input)
	if err != nil {
		lastFailure = object{"id": r.ID, "error": message(err)}
	}
	activityFeed.send(recordSnapshot())
	close(r.done)
}
func stopRecording(ctx context.Context, raw json.RawMessage, in nodi.Invocation) (any, error) {
	var req struct{ ID string }
	if parse(raw, &req) != nil {
		return nil, invalid
	}
	recMu.Lock()
	var target *recording
	for _, r := range recordings {
		if r.ID == req.ID {
			target = r
		}
	}
	recMu.Unlock()
	if target == nil {
		return nil, fail(nodi.CodeNotFound, "This recording has already stopped.")
	}
	target.sub.release()
	<-target.done
	return nil, nil
}
func shutdown() {
	recMu.Lock()
	stopping = true
	var pending []*recording
	for _, r := range recordings {
		pending = append(pending, r)
	}
	recMu.Unlock()
	for _, r := range pending {
		go r.sub.release()
	}
	for _, r := range pending {
		<-r.done
	}
}
