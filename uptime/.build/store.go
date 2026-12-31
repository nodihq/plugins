package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/nodihq/sdk"
)

// A stored check is a single atomic update, including its next deadline and outbox.
// The process can go away between any two timer events.
var (
	mu     sync.Mutex
	checks map[string]*check
	moving = map[string]bool{}
)

const prefix = "check."

func load(ctx context.Context) error {
	if checks != nil {
		return nil
	}
	keys, err := nodi.Local.List(ctx)
	if err != nil {
		return err
	}
	next := make(map[string]*check)
	for _, key := range keys {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		raw, err := nodi.Local.Get(ctx, key)
		if err != nil {
			return err
		}
		var data []byte
		if err = json.Unmarshal(raw, &data); err != nil {
			return err
		}
		reader, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return err
		}
		var c check
		err = json.NewDecoder(reader).Decode(&c)
		reader.Close()
		if err != nil {
			return err
		}
		next[c.ID] = &c
	}
	checks = next
	return nil
}

func store(ctx context.Context, c *check) error {
	var buf bytes.Buffer
	w, _ := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
	if err := json.NewEncoder(w).Encode(c); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	// Leave room for the SDK envelope after base64 encoding.
	if buf.Len() > 750000 {
		return &nodi.Error{Code: nodi.CodeTooLarge, Message: "The check history is full."}
	}
	if err := nodi.Local.Set(ctx, prefix+c.ID, buf.Bytes()); err != nil {
		return err
	}
	checks[c.ID] = c
	return nil
}

func remove(ctx context.Context, id string) error {
	if err := nodi.Local.Remove(ctx, prefix+id); err != nil {
		return err
	}
	delete(checks, id)
	return nil
}

const wake = "check"

// Paused checks still need to age out their history.
func schedule(ctx context.Context) error {
	var next int64
	for _, c := range checks {
		due := c.Next
		if moving[c.ID] && due != 0 {
			due = max(due, time.Now().Unix()+30)
		}
		if due != 0 && (next == 0 || due < next) {
			next = due
		}
	}
	if next == 0 {
		return nodi.Timers.Remove(ctx, wake)
	}
	return nodi.Timers.Set(ctx, wake, nodi.TimerSpec{At: time.Unix(next, 0)})
}

func start(ctx context.Context) error {
	mu.Lock()
	defer mu.Unlock()
	if err := load(ctx); err != nil {
		return err
	}
	return schedule(ctx)
}
