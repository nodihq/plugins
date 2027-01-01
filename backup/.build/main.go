// Package main runs one durable queue per backup device.
package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"
	_ "time/tzdata"

	"github.com/nodihq/sdk"
)

type plan struct {
	Frequency string `json:"frequency"`
	At        string `json:"at"`
	Zone      string `json:"zone"`
	Day       int    `json:"day"`
}

type config struct {
	ID       string `json:"id"`
	Revision string `json:"revision"`
	Name     string `json:"name"`
	From     place  `json:"from"`
	To       place  `json:"to"`
	Plan     plan   `json:"plan"`
	Days     int    `json:"days"`
}

type selection struct {
	Version string   `json:"version"`
	Paths   []string `json:"paths"`
	To      place    `json:"to"`
	Replace bool     `json:"replace"`
}

type task struct {
	config
	Next         int64      `json:"next"`
	Queued       int64      `json:"queued"`
	Last         int64      `json:"last"`
	Failed       bool       `json:"failed"`
	Waiting      bool       `json:"waiting"`
	ManualBackup bool       `json:"manualBackup"`
	Failing      bool       `json:"failing"` // the last backup that wasn't stopped failed, whatever a restore did since
	Running      *result    `json:"running"`
	Restore      *selection `json:"restore"`
}

type command struct {
	Config    config    `json:"config"`
	ID        string    `json:"id"`
	Revision  string    `json:"revision"`
	Run       string    `json:"run"`
	Page      int       `json:"page"`
	Selection selection `json:"selection"`
}

type queue []task

var (
	mu       sync.Mutex
	active   *job
	dispatch sync.Mutex
)

func main() {}

func init() {
	for _, op := range []string{"list", "details", "save", "delete", "run", "stop", "restore"} {
		if err := nodi.On(op, func(ctx context.Context, raw json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
			var in command
			if err := json.Unmarshal(raw, &in); err != nil {
				return problem("Invalid request.")
			}
			return handle(ctx, op, in)
		}); err != nil {
			panic(err)
		}
	}
	nodi.OnTimer("wake", drain)
	nodi.OnTimer("queue", drain)
	nodi.OnEvent("start", func(ctx context.Context) error {
		if err := reconnect(ctx); err != nil {
			return err
		}
		return drain(ctx)
	})
	nodi.OnEvent("devices", reconnect)
}

func problem(message string) (json.RawMessage, error) {
	return json.Marshal(map[string]string{"error": message})
}

func (p plan) next(now time.Time) (int64, error) {
	if p.Frequency == "manual" {
		return 0, nil
	}
	if p.Frequency != "hourly" && p.Frequency != "daily" && p.Frequency != "weekly" ||
		p.Day < 0 || p.Day > 6 || p.Zone == "" || p.Zone == "Local" {
		return 0, errors.New("Check the schedule.")
	}
	zone, err := time.LoadLocation(p.Zone)
	if err != nil {
		return 0, errors.New("The time zone is unavailable.")
	}
	clock, err := time.Parse("15:04", p.At)
	if err != nil {
		return 0, errors.New("Choose a time.")
	}
	// Walk real minutes so hourly schedules also work in half-hour zones.
	// A skipped local time runs at the next available minute on that day.
	local := now.In(zone)
	for at := now.Truncate(time.Minute).Add(time.Minute); ; at = at.Add(time.Minute) {
		t := at.In(zone)
		if p.Frequency == "hourly" {
			if t.Minute() == 0 {
				return at.UnixMilli(), nil
			}
			continue
		}
		if p.Frequency == "weekly" && int(t.Weekday()) != p.Day {
			continue
		}
		target := clock.Hour()*60 + clock.Minute()
		if t.Year() == local.Year() && t.YearDay() == local.YearDay() && local.Hour()*60+local.Minute() >= target {
			continue
		}
		if t.Hour()*60+t.Minute() >= target {
			return at.UnixMilli(), nil
		}
	}
}

func (c config) validate(ctx context.Context) error {
	if c.Name == "" || c.Days < 1 {
		return errors.New("Enter a name and a positive number of days.")
	}
	if overlaps(c.From, c.To) {
		return errors.New("Choose separate folders. Neither can contain the other.")
	}
	devices, err := nodi.Devices.List(ctx)
	if err != nil {
		return err
	}
	if !slices.ContainsFunc(devices, func(d nodi.Device) bool { return d.Self && d.ID == c.To.Device }) {
		return errors.New("Save the task on the backup device.")
	}
	if _, _, err = c.From.parts(); err != nil {
		return err
	}
	_, _, err = c.To.parts()
	return err
}

func (s selection) validate(t task) error {
	if len(s.Paths) == 0 {
		return errors.New("Select files or folders to restore.")
	}
	if s.Version != "" && !validStamp(s.Version) {
		return unsafePath
	}
	if _, _, err := s.To.parts(); err != nil {
		return err
	}
	if overlaps(s.To, t.To) {
		return errors.New("Choose a restore folder separate from the backup.")
	}
	if s.Replace && overlaps(s.To, t.From) {
		return errors.New("Choose Keep both to restore into the source folder.")
	}
	for _, rel := range s.Paths {
		for _, part := range strings.Split(rel, "/") {
			if !t.To.accepts(part) || reserved(part) {
				return unsafePath
			}
		}
	}
	return nil
}

func load(ctx context.Context) (queue, error) {
	var q queue
	err := readLocal(ctx, "tasks", &q)
	return q, err
}

func (q queue) find(id string) int {
	return slices.IndexFunc(q, func(t task) bool { return t.ID == id })
}

func (q queue) save(ctx context.Context) error {
	return nodi.Local.Set(ctx, "tasks", q)
}

func (q queue) due() (int, int64) {
	idx, at := -1, int64(0)
	for i, t := range q {
		if t.Running != nil {
			continue
		}
		when := t.Next
		if t.Queued != 0 && (when == 0 || t.Queued < when) {
			when = t.Queued
		}
		if when != 0 && (idx < 0 || when < at) {
			idx, at = i, when
		}
	}
	return idx, at
}

// The timer waits for mu before reading the committed queue. This separate
// wakeup cannot displace an earlier deadline if the caller goes away.
func (q queue) commit(ctx context.Context) error {
	if err := nodi.Timers.Set(ctx, "queue", nodi.TimerSpec{At: time.Now()}); err != nil {
		return err
	}
	return q.save(ctx)
}

func wake(ctx context.Context, ms int64) error {
	return nodi.Timers.Set(ctx, "wake", nodi.TimerSpec{At: time.UnixMilli(ms)})
}

func handle(ctx context.Context, op string, in command) (json.RawMessage, error) {
	var next int64
	if op == "save" {
		c := &in.Config
		c.Name = strings.TrimSpace(c.Name)
		if err := c.validate(ctx); err != nil {
			return problem(reason(err))
		}
		// Resolve access under the initiating call before accepting paths
		// for an independent timer. Pass through login errors unchanged.
		for _, p := range []place{c.From, c.To} {
			if err := p.checkFolder(ctx); err != nil {
				return fileProblem(err)
			}
		}
		var err error
		next, err = c.Plan.next(time.Now())
		if err != nil {
			return problem(reason(err))
		}
		in.ID, in.Revision = c.ID, c.Revision
	}
	if op == "restore" {
		if err := in.Selection.To.checkFolder(ctx); err != nil {
			return fileProblem(err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	q, err := load(ctx)
	if err != nil {
		return nil, err
	}
	if op == "list" {
		out := map[string]any{"tasks": q}
		for i := range q {
			q[i].Restore = nil
		}
		if active != nil {
			out["active"] = active.task.ID
			out["progress"] = active.snapshot()
		}
		return json.Marshal(out)
	}
	idx := q.find(in.ID)
	if op == "save" && in.ID == "" {
		idx = len(q)
		q = append(q, task{})
		in.Config.ID = rand.Text()
	}
	if idx < 0 {
		return problem("The task no longer exists.")
	}
	t := &q[idx]
	if op == "details" {
		return t.details(ctx, in)
	}
	if in.Revision != t.Revision {
		return problem("The task changed. Open it again.")
	}
	if op == "stop" {
		if active != nil && active.task.ID == t.ID {
			active.cancel()
			return nil, nil
		}
		t.Queued, t.Restore, t.Waiting = 0, nil, false
		t.ManualBackup = false
		return nil, q.commit(ctx)
	}
	if t.Running != nil || t.Queued != 0 {
		return problem("This task is already in the queue.")
	}
	switch op {
	case "save":
		for _, other := range q {
			if other.ID != t.ID && overlaps(other.To, in.Config.To) {
				return problem("This folder overlaps another backup. Choose a separate destination.")
			}
		}
		in.Config.Revision = rand.Text()
		if t.ID != "" && t.Plan == in.Config.Plan {
			next = t.Next
		}
		t.config, t.Next, t.Waiting = in.Config, next, false
	case "delete":
		old := *t
		q = slices.Delete(q, idx, idx+1)
		if err = q.commit(ctx); err != nil {
			return nil, err
		}
		return nil, old.forget(ctx)
	case "run", "restore":
		// Only an authorized call can enqueue a write on this device.
		if _, err = t.To.stat(ctx); err != nil {
			return fileProblem(err)
		}
		if op == "restore" {
			if err = in.Selection.validate(*t); err != nil {
				return problem(reason(err))
			}
			t.Restore = &in.Selection
		}
		t.Queued = time.Now().UnixMilli()
		if op == "run" {
			t.ManualBackup = true
			t.Waiting = false
		}
	}
	if err = q.commit(ctx); err != nil {
		return nil, err
	}
	return json.Marshal(map[string]string{"id": t.ID})
}

func fileProblem(err error) (json.RawMessage, error) {
	var e *nodi.Error
	if errors.As(err, &e) && e.Code == nodi.CodeLoginRequired {
		return nil, err
	}
	return problem(reason(err))
}

func reconnect(ctx context.Context) error {
	mu.Lock()
	defer mu.Unlock()
	q, err := load(ctx)
	if err != nil {
		return err
	}
	if !slices.ContainsFunc(q, func(t task) bool { return t.Waiting }) {
		return nil
	}
	devices, err := nodi.Devices.List(ctx)
	if err != nil {
		return err
	}
	for i, t := range q {
		if t.Waiting && t.Running == nil && t.Queued == 0 && slices.ContainsFunc(devices, func(d nodi.Device) bool { return d.Online && d.ID == t.From.Device }) {
			q[i].Waiting = false
			q[i].Queued = time.Now().UnixMilli()
		}
	}
	return q.commit(ctx)
}

func drain(ctx context.Context) error {
	dispatch.Lock()
	defer dispatch.Unlock()
	for {
		j, err := take(ctx)
		if err != nil || j == nil {
			return err
		}
		j.execute()
		if err = complete(ctx, j); err != nil {
			return err
		}
		j.notify(ctx, j.task)
	}
}

func take(ctx context.Context) (*job, error) {
	var interrupted []func()
	mu.Lock()
	defer func() {
		mu.Unlock()
		for _, notify := range interrupted {
			notify()
		}
	}()
	q, err := load(ctx)
	if err != nil {
		return nil, err
	}
	// An interrupted restore is never replayed automatically.
	for i, t := range q {
		if t.Running == nil {
			continue
		}
		r := report{owner: ctx, prefix: t.prefix(), result: *t.Running}
		r.Message = "The device stopped during this run."
		r.Failed++
		if err = readLocal(ctx, t.prefix()+"move", &r.Recovery); err != nil {
			return nil, err
		}
		if err = r.finish(&q[i]); err != nil {
			return nil, err
		}
		if err = q.save(ctx); err != nil {
			return nil, err
		}
		interrupted = append(interrupted, func() { r.notify(ctx, t) })
	}
	idx, at := q.due()
	now := time.Now()
	if idx < 0 {
		return nil, nil
	}
	if at > now.UnixMilli() {
		return nil, wake(ctx, at)
	}
	t := &q[idx]
	j := newJob(ctx, *t)
	t.Running = &j.report.result
	t.Queued, t.Restore = 0, nil
	if !j.Restore && t.Next != 0 && t.Next <= now.UnixMilli() {
		t.Next, err = t.Plan.next(now)
		if err != nil {
			return nil, err
		}
	}
	if err = nodi.Local.Remove(ctx, t.prefix()+"move"); err != nil {
		return nil, err
	}
	// A watchdog also wakes a replacement process after an abrupt exit.
	if err = wake(ctx, now.Add(time.Minute).UnixMilli()); err != nil {
		return nil, err
	}
	if err = q.save(ctx); err != nil {
		return nil, err
	}
	active = j
	return j, nil
}

func complete(ctx context.Context, j *job) error {
	mu.Lock()
	defer mu.Unlock()
	defer func() { active = nil; j.cancel() }()
	q, err := load(ctx)
	if err != nil {
		return err
	}
	idx := q.find(j.task.ID)
	if idx < 0 {
		return missing
	}
	t := &q[idx]
	if err = j.finish(t); err != nil {
		return err
	}
	if !j.Restore {
		t.Waiting = j.offline && t.Plan.Frequency != "manual" && !j.Stopped
	}
	return q.save(ctx)
}
