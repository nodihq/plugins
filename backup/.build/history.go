package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/nodihq/sdk"
)

type counts struct {
	Added   int64 `json:"added"`
	Updated int64 `json:"updated"`
	Skipped int64 `json:"skipped"`
	Failed  int64 `json:"failed"`
	Bytes   int64 `json:"bytes"`
}
type progress struct {
	counts
	Started  int64  `json:"started"`
	Current  string `json:"current"`
	Sent     int64  `json:"sent"`
	Elapsed  int64  `json:"elapsed"`
	Restore  bool   `json:"restore"`
	Stopping bool   `json:"stopping"`
}
type issue struct {
	Path    string `json:"path"`
	Reason  string `json:"reason"`
	Skipped bool   `json:"skipped"`
}
type result struct {
	counts
	ID       string `json:"id"`
	Message  string `json:"message"`
	Recovery string `json:"recovery"`
	Started  int64  `json:"started"`
	Finished int64  `json:"finished"`
	Stopped  bool   `json:"stopped"`
	Restore  bool   `json:"restore"`
	Pages    int    `json:"pages"`
}
type report struct {
	result
	owner    context.Context
	prefix   string
	pending  []issue
	size     int
	logError error
}

func readLocal(ctx context.Context, key string, out any) error {
	raw, err := nodi.Local.Get(ctx, key)
	if err != nil || raw == nil {
		return err
	}
	return json.Unmarshal(raw, out)
}

func (t task) prefix() string { return "job." + t.ID + "." }
func (t task) history(ctx context.Context) ([]result, error) {
	var all []result
	err := readLocal(ctx, t.prefix()+"history", &all)
	return all, err
}

func (r result) pageKey(prefix string, i int) string {
	return prefix + r.ID + "." + strconv.Itoa(i)
}

func (r *report) record(path, why string, skip bool) {
	if skip {
		r.Skipped++
	} else {
		r.Failed++
	}
	if (skip && r.Skipped > 500) || (!skip && r.Failed > 500) || r.logError != nil {
		return
	}
	r.pending = append(r.pending, issue{path, why, skip})
	r.size += len(path) + len(why) + 64
	// Leave room for JSON escaping and a final long path.
	if r.size >= 96<<10 {
		r.flush()
	}
}

func (r *report) flush() {
	if len(r.pending) == 0 || r.logError != nil {
		return
	}
	r.logError = nodi.Local.Set(r.owner, r.pageKey(r.prefix, r.Pages), r.pending)
	if r.logError == nil {
		r.Pages++
	}
	r.pending = nil
	r.size = 0
}

func (r *report) finish(t *task) error {
	r.flush()
	if r.logError != nil {
		r.Message += " Some details could not be saved."
	}
	r.Finished = time.Now().UnixMilli()
	all, err := t.history(r.owner)
	if err != nil {
		return err
	}
	if len(all) > 0 && all[0].ID == r.ID {
		all = all[1:]
	}
	all = append([]result{r.result}, all...)
	if err = nodi.Local.Set(r.owner, r.prefix+"history", all[:min(20, len(all))]); err != nil {
		return err
	}
	if len(all) > 20 {
		for i := range all[20].Pages {
			_ = nodi.Local.Remove(r.owner, all[20].pageKey(r.prefix, i))
		}
	}
	t.Last = r.Finished
	t.Failed = r.Failed > 0
	if !r.Restore && !r.Stopped {
		t.Failing = t.Failed
	}
	t.ManualBackup = false
	t.Running = nil
	return nil
}

func (t task) start(ctx context.Context) *report {
	return &report{owner: ctx, prefix: t.prefix(), result: result{ID: rand.Text(), Started: time.Now().UnixMilli(), Restore: t.Restore != nil}}
}

func (t task) details(ctx context.Context, in command) (json.RawMessage, error) {
	all, err := t.history(ctx)
	if err != nil {
		return nil, err
	}
	if in.Run == "" {
		return json.Marshal(map[string]any{"history": all})
	}
	for _, r := range all {
		if r.ID == in.Run && in.Page >= 0 && in.Page < r.Pages {
			var items []issue
			if err := readLocal(ctx, r.pageKey(t.prefix(), in.Page), &items); err != nil {
				return nil, err
			}
			return json.Marshal(map[string]any{"items": items})
		}
	}
	return problem("This result has expired.")
}

func (t task) forget(ctx context.Context) error {
	keys, err := nodi.Local.List(ctx)
	if err != nil {
		return err
	}
	for _, key := range keys {
		if strings.HasPrefix(key, t.prefix()) {
			if err = nodi.Local.Remove(ctx, key); err != nil {
				return err
			}
		}
	}
	return nil
}
