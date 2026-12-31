package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/nodihq/sdk"
)

type alert struct {
	Kind     string `json:"kind"`
	Title    string `json:"title"`
	Text     string `json:"text"`
	Channel  string `json:"channel,omitempty"`
	Attempts int    `json:"attempts"`
	Created  int64  `json:"created"`
}

func (c *check) queue(kind, event, text string) {
	if c.Config.Mute {
		return
	}
	name := c.Config.Name
	if c.Config.Channel == "" {
		// The event and reason are short, fixed messages. Keep them in full.
		limit := 200 - utf8.RuneCountInString(" · "+event+" — "+text)
		if utf8.RuneCountInString(name) > limit {
			name = string([]rune(name)[:limit-1]) + "…"
		}
	}
	c.Pending = append(c.Pending, alert{
		Created: c.Last, Kind: kind, Title: name + " · " + event, Text: text, Channel: c.Config.Channel,
	})
}

func send(ctx context.Context, a alert) string {
	if a.Channel == "" {
		text := strings.Map(func(r rune) rune {
			if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
				return ' '
			}
			return r
		}, a.Title+" — "+a.Text)
		if err := nodi.Notices.Show(ctx, nodi.Notice{Kind: a.Kind, Text: text, Window: "main"}); err != nil {
			return "Could not send the Nodi notification."
		}
		return ""
	}
	_, err := nodi.Devices.Call(ctx, nodi.DeviceCall{
		Capability: "plugin.nodihq.notify", Version: 1, Operation: "send",
		Input: struct {
			Title   string `json:"title"`
			Text    string `json:"text"`
			Channel string `json:"channel"`
		}{a.Title, a.Text, a.Channel},
	})
	if err == nil {
		return ""
	}
	var e *nodi.Error
	if errors.As(err, &e) {
		switch e.Code {
		case nodi.CodeDenied:
			return "Install or enable Notify on this device."
		case nodi.CodeNotFound:
			return "Notify or the selected channel is missing on this device."
		case nodi.CodeLoginRequired:
			return e.Message
		case nodi.CodeSystemAccessOff:
			return "System access is off on this device."
		case nodi.CodeUnavailable, nodi.CodeTimeout:
			return "Notify could not reach the server."
		case nodi.CodeFailed, nodi.CodeInvalidInput:
			if len(e.Message) > 0 && len(e.Message) <= 300 {
				return e.Message
			}
		}
	}
	return "Notify could not send the alert."
}

// Deliver outside the state lock. Only acknowledge alerts on the version we sent.
func deliver(ctx context.Context, c *check) error {
	updated := *c
	updated.Pending = nil
	updated.SendError = ""
	for _, a := range c.Pending {
		if message := send(ctx, a); message != "" {
			a.Attempts++
			nodi.Log(ctx, "warn", fmt.Sprintf("Alert delivery failed (attempt %d of 3).", a.Attempts))
			updated.SendError = fmt.Sprintf("%s (attempt %d of 3)", message, a.Attempts)
			updated.ErrorAt = time.Now().Unix()
			if a.Attempts < 3 {
				updated.Pending = append(updated.Pending, a)
			}
		}
	}
	mu.Lock()
	defer mu.Unlock()
	latest := checks[c.ID]
	if latest == nil || !slices.Equal(latest.Pending, c.Pending) {
		return nil
	}
	merged := *latest
	merged.Pending = updated.Pending
	merged.SendError = updated.SendError
	merged.ErrorAt = updated.ErrorAt
	return store(ctx, &merged)
}

const maxWorkers = 8

// Keep at most eight workers, independent of the number of checks due after sleep.
func parallel(n int, run func(int)) {
	var cursor atomic.Int64
	var wg sync.WaitGroup
	for range min(n, maxWorkers) {
		wg.Go(func() {
			for {
				i := int(cursor.Add(1)) - 1
				if i >= n {
					return
				}
				run(i)
			}
		})
	}
	wg.Wait()
}

var ticking sync.Mutex

// Protected by ticking. A process restart deliberately discards this timestamp.
var lastBatchEnd int64

func timer(ctx context.Context) error {
	if !ticking.TryLock() {
		return nil
	}
	defer ticking.Unlock()
	mu.Lock()
	if err := load(ctx); err != nil {
		mu.Unlock()
		_ = nodi.Timers.Set(ctx, wake, nodi.TimerSpec{At: time.Now().Add(time.Minute)})
		return err
	}
	// Keep a wake-up even if this process stops after consuming the one-shot timer.
	if err := nodi.Timers.Set(ctx, wake, nodi.TimerSpec{At: time.Now().Add(time.Minute)}); err != nil {
		mu.Unlock()
		return err
	}
	now := time.Now().Unix()
	var due []*check
	for _, c := range checks {
		if c.Next > 0 && c.Next <= now {
			due = append(due, c)
		}
	}
	slices.SortFunc(due, func(a, b *check) int { return cmp.Compare(a.Next, b.Next) })
	mu.Unlock()

	err := batch(ctx, due)
	lastBatchEnd = time.Now().Unix()
	mu.Lock()
	defer mu.Unlock()
	if err != nil {
		// Avoid spinning on a full store after a write fails.
		_ = nodi.Timers.Set(ctx, wake, nodi.TimerSpec{At: time.Now().Add(30 * time.Second)})
		return err
	}
	return schedule(ctx)
}

// Establish a device-local baseline on the first round. After that, probe only
// when no target responds. Only a previously working probe can indicate a loss.
func networkLost(ctx context.Context, reachable bool) bool {
	const key = "network-probe"
	previous, err := nodi.Local.Get(ctx, key)
	if err != nil || (reachable && previous != nil) {
		return false
	}
	ok := connected(ctx)
	known := string(previous) == "true"
	if ctx.Err() == nil && (previous == nil || (ok && !known)) {
		_ = nodi.Local.Set(ctx, key, ok)
	}
	return !reachable && known && !ok
}

func batch(ctx context.Context, due []*check) error {
	started := time.Now().Unix()
	results := make([]result, len(due))
	parallel(len(due), func(i int) {
		c := due[i]
		mu.Lock()
		active := checks[c.ID] == c && !moving[c.ID] && !c.Paused
		mu.Unlock()
		if active && ctx.Err() == nil {
			results[i] = probe(ctx, c.Config)
			// A deadline can pass during the previous batch or while waiting
			// for a worker in this one. Preserve real gaps after idle time.
			results[i].Queued = (c.Next <= lastBatchEnd || i >= maxWorkers) && started <= max(c.Next, lastBatchEnd)+gapTolerance
		}
	})
	attempted, reachable := false, false
	for _, r := range results {
		attempted = attempted || r.At != 0
		reachable = reachable || r.Reached
	}
	offline := attempted && networkLost(ctx, reachable)
	if ctx.Err() != nil {
		return ctx.Err()
	}

	var errs []error
	var deliveries []*check
	for i, c := range due {
		next, err := record(ctx, c, results[i], offline)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if next != nil && !offline && !next.Paused && len(next.Pending) > 0 {
			deliveries = append(deliveries, next)
		}
	}
	sendErr := make([]error, len(deliveries))
	parallel(len(deliveries), func(i int) { sendErr[i] = deliver(ctx, deliveries[i]) })
	return errors.Join(append(errs, sendErr...)...)
}

func record(ctx context.Context, c *check, r result, offline bool) (*check, error) {
	mu.Lock()
	defer mu.Unlock()
	// An edit, pause or deletion during a request supersedes that result.
	if checks[c.ID] != c || moving[c.ID] || (!c.Paused && r.At == 0) {
		return nil, nil
	}
	next := *c
	next.Points = slices.Clone(c.Points)
	next.Outages = slices.Clone(c.Outages)
	next.Pending = slices.Clone(c.Pending)
	if c.Paused {
		now := time.Now().Unix()
		next.prune(now)
		next.Next = 0
		if len(next.Points) > 0 || len(next.Outages) > 0 || len(next.Pending) > 0 || next.Last != 0 {
			next.Next = now + day
		}
	} else {
		next.observe(r, offline)
	}
	return &next, store(ctx, &next)
}
