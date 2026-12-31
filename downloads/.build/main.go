// Downloads runs one queue per device.
package main

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"log"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	alog "github.com/anacrolix/log"
	"github.com/nodihq/sdk"
	"golang.org/x/time/rate"
)

type settings struct {
	Upload   float64 `json:"upload"`
	Download float64 `json:"download"`
	Parallel int     `json:"parallel"`
}

type status struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	State   string `json:"state"`
	Path    string `json:"path,omitempty"`
	Problem string `json:"problem,omitempty"`
	Done    int64  `json:"done"`
	Total   int64  `json:"total"`
	Speed   int64  `json:"speed"`
}

type record struct {
	status
	Created   int64       `json:"created"`
	Folder    string      `json:"folder"`
	URL       string      `json:"url"`
	Validator string      `json:"validator"`
	Part      ownedFile   `json:"part"`
	Files     []ownedFile `json:"files"`
	Selected  []int       `json:"selected"`
	Chunks    int         `json:"chunks"`
}

// Only the worker touches a running record. The queue exposes a copy to observers.
type job struct {
	record
	view    status
	cancel  context.CancelFunc
	stopped chan struct{}
	requeue bool
}

type queue struct {
	sync.Mutex
	control  sync.Mutex
	loaded   bool
	jobs     []*job
	prefs    settings
	folder   string
	up, down *rate.Limiter
	previews map[string]*preview
}

var q = queue{
	prefs:    settings{Upload: 1, Parallel: 3},
	up:       rate.NewLimiter(1000000, 65536),
	down:     rate.NewLimiter(rate.Inf, 65536),
	previews: make(map[string]*preview),
}
var invalid = &nodi.Error{Code: nodi.CodeInvalidInput, Message: "Check the download details."}
var missing = &nodi.Error{Code: nodi.CodeNotFound, Message: "This item is no longer available."}
var storageFailure = errors.New("Could not save the download queue.")

func main() {
	// Libraries may include private tracker or request URLs in diagnostics.
	log.SetOutput(io.Discard)
	slog.SetDefault(slog.New(slog.DiscardHandler))
	alog.Default.SetHandlers(alog.DiscardHandler)
	nodi.OnEvent("start", q.start)
	nodi.On("snapshot", q.snapshot)
	nodi.On("watch", q.watch)
	nodi.On("inspect", q.inspect)
	nodi.On("resolve", q.resolve)
	nodi.On("add", q.add)
	nodi.On("change", q.change)
	nodi.On("settings", q.configure)
	if nodi.Main() != nil {
		os.Exit(1)
	}
}

func (m *queue) limits() {
	m.up.SetLimit(rate.Limit(m.prefs.Upload * 1e6))
	limit := rate.Inf
	if m.prefs.Download > 0 {
		limit = rate.Limit(m.prefs.Download * 1e6)
	}
	m.down.SetLimit(limit)
}

func (m *queue) start(ctx context.Context) error {
	m.Lock()
	defer m.Unlock()
	if m.loaded {
		return nil
	}
	keys, err := nodi.Local.List(ctx)
	if err != nil {
		return err
	}
	var jobs []*job
	for _, k := range keys {
		if !strings.HasPrefix(k, "job-") && k != "folder" && k != "settings" {
			continue
		}
		data, err := nodi.Local.Get(ctx, k)
		if err != nil {
			return err
		}
		switch k {
		case "settings":
			err = json.Unmarshal(data, &m.prefs)
		case "folder":
			err = json.Unmarshal(data, &m.folder)
		default:
			j := new(job)
			err = json.Unmarshal(data, &j.record)
			switch j.State {
			case "completed", "failed", "paused":
			default:
				j.State = "queued"
			}
			j.Speed = 0
			j.view = j.status
			jobs = append(jobs, j)
		}
		if err != nil {
			return storageFailure
		}
	}
	slices.SortFunc(jobs, func(a, b *job) int { return cmp.Compare(a.Created, b.Created) })
	m.jobs = jobs
	m.loaded = true
	m.limits()
	m.schedule()
	return nil
}

func (m *queue) current() ([]status, string, settings) {
	m.Lock()
	defer m.Unlock()
	jobs := make([]status, 0, len(m.jobs))
	for _, j := range m.jobs {
		view := j.view
		if view.State == "completed" && len(j.Files) > 0 {
			// Use the published name (including any collision suffix).
			top, _, _ := strings.Cut(j.Files[0].Path, string(filepath.Separator))
			view.Path = filepath.Join(j.Folder, top)
		}
		jobs = append(jobs, view)
	}
	return jobs, m.folder, m.prefs
}

func (m *queue) snapshot(ctx context.Context, _ json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	if err := m.start(ctx); err != nil {
		return nil, err
	}
	jobs, folder, prefs := m.current()
	data, err := json.Marshal(map[string]any{"jobs": jobs, "folder": folder, "settings": prefs})
	// The watch stream carries the full list when it exceeds the single-call limit.
	if len(data) > 1<<20 {
		return json.Marshal(map[string]any{"folder": folder, "settings": prefs})
	}
	return data, err
}

func (m *queue) watch(ctx context.Context, _ json.RawMessage, c nodi.Invocation) (json.RawMessage, error) {
	if err := m.start(ctx); err != nil {
		return nil, err
	}
	enc := json.NewEncoder(c.Write)
	var previous []status
	var settingsSent settings
	var folderSent string
	for {
		snapshot, folder, prefs := m.current()
		if prefs != settingsSent || folder != folderSent || !slices.Equal(previous, snapshot) {
			msg := map[string]any{"jobs": snapshot, "folder": folder, "settings": prefs}
			if err := enc.Encode(msg); err != nil {
				return nil, err
			}
			previous, folderSent, settingsSent = snapshot, folder, prefs
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func (m *queue) configure(ctx context.Context, raw json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	var s settings
	if json.Unmarshal(raw, &s) != nil || s.Upload <= 0 || s.Download < 0 || s.Parallel < 1 {
		return nil, invalid
	}
	if err := m.start(ctx); err != nil {
		return nil, err
	}
	m.control.Lock()
	defer m.control.Unlock()
	if err := nodi.Local.Set(ctx, "settings", s); err != nil {
		return nil, err
	}
	m.Lock()
	defer m.Unlock()
	m.prefs = s
	m.limits()
	running := 0
	for _, j := range m.jobs {
		if j.cancel != nil {
			running++
			if running > s.Parallel {
				j.requeue = true
				j.cancel()
			}
		}
	}
	m.schedule()
	return nil, nil
}

type selection struct {
	Ticket string
	Files  []int
}

type request struct {
	Folder   string
	Links    []string
	Torrents []selection
}

func (m *queue) add(ctx context.Context, raw json.RawMessage, c nodi.Invocation) (json.RawMessage, error) {
	var r request
	if json.Unmarshal(raw, &r) != nil || !filepath.IsAbs(r.Folder) || len(r.Links)+len(r.Torrents) == 0 {
		return nil, invalid
	}
	if err := m.start(ctx); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(r.Folder)
	if err != nil {
		return nil, pathError(err)
	}
	root.Close()
	m.control.Lock()
	defer m.control.Unlock()
	var batch []*job
	newJob := func(name string) *job {
		j := &job{record: record{status: status{ID: rand.Text(), Name: name, State: "queued"}, Created: time.Now().UnixNano(), Folder: r.Folder}}
		batch = append(batch, j)
		return j
	}
	for _, link := range r.Links {
		u, err := url.Parse(link)
		if err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") {
			return nil, invalid
		}
		newJob(urlName(u)).URL = link
	}
	var previews []*preview
	for _, s := range r.Torrents {
		m.Lock()
		p := m.previews[s.Ticket]
		m.Unlock()
		if p == nil || p.caller != c.Caller {
			return nil, missing
		}
		if len(s.Files) == 0 {
			return nil, invalid
		}
		j := newJob(p.Name)
		seen := make(map[int]bool)
		for _, i := range s.Files {
			if i < 0 || i >= len(p.Files) || seen[i] {
				return nil, invalid
			}
			seen[i] = true
			j.Selected = append(j.Selected, p.Files[i].Index)
			j.Total += p.Files[i].Size
		}
		slices.Sort(j.Selected)
		previews = append(previews, p)
	}
	// Validate the whole batch before making any task runnable.
	for i, j := range batch {
		if i >= len(r.Links) {
			err = j.storeMeta(ctx, previews[i-len(r.Links)].data)
		}
		if err == nil {
			err = j.save(ctx)
		}
		if err != nil {
			for _, b := range batch[:i+1] {
				b.forget(context.Background())
			}
			return nil, err
		}
		j.view = j.status
	}
	m.Lock()
	defer m.Unlock()
	for _, p := range previews {
		delete(m.previews, p.Ticket)
	}
	m.jobs = append(m.jobs, batch...)
	m.folder = r.Folder
	nodi.Local.Set(ctx, "folder", m.folder)
	m.schedule()
	return nil, nil
}

func (j *job) save(ctx context.Context) error {
	if err := nodi.Local.Set(ctx, "job-"+j.ID, j.record); err != nil {
		return storageFailure
	}
	return nil
}

func (m *queue) change(ctx context.Context, raw json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	var r struct {
		ID, Action string
		Files      bool
	}
	if json.Unmarshal(raw, &r) != nil {
		return nil, invalid
	}
	if err := m.start(ctx); err != nil {
		return nil, err
	}
	m.control.Lock()
	defer m.control.Unlock()
	m.Lock()
	defer m.Unlock()
	i := slices.IndexFunc(m.jobs, func(j *job) bool { return j.ID == r.ID })
	if i < 0 {
		return nil, missing
	}
	j := m.jobs[i]
	if j.cancel != nil && (r.Action == "pause" || r.Action == "delete") {
		j.requeue = false
		j.cancel()
		stopped := j.stopped
		m.Unlock()
		<-stopped
		m.Lock()
	}
	if j.cancel != nil {
		return nil, invalid
	}
	before := j.status
	switch r.Action {
	case "pause":
		if j.State == "completed" {
			return nil, nil
		}
		j.State = "paused"
	case "retry", "resume":
		if j.State != "paused" && j.State != "failed" {
			return nil, invalid
		}
		j.State = "queued"
	case "delete":
		if r.Files {
			if err := j.removeFiles(); err != nil {
				return nil, err
			}
		}
		if err := j.forget(ctx); err != nil {
			return nil, err
		}
		m.jobs = slices.Delete(m.jobs, i, i+1)
		return nil, nil
	default:
		return nil, invalid
	}
	j.Problem = ""
	if err := j.save(ctx); err != nil {
		j.status = before
		return nil, err
	}
	j.view = j.status
	m.schedule()
	return nil, nil
}

// Called with the queue locked.
func (m *queue) schedule() {
	slots := m.prefs.Parallel
	for _, j := range m.jobs {
		if j.cancel != nil {
			slots--
		}
	}
	for _, j := range m.jobs {
		if slots <= 0 {
			return
		}
		if j.cancel != nil || j.State != "queued" {
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		j.cancel = cancel
		j.stopped = make(chan struct{})
		j.State = "active"
		j.view = j.status
		slots--
		go m.run(ctx, j)
	}
}

func (m *queue) run(ctx context.Context, j *job) {
	err := m.transfer(ctx, j)
	m.Lock()
	canceled := ctx.Err() != nil
	switch {
	case err == nil:
		j.State = "completed"
		j.Done = j.Total
	case canceled:
		j.State = "paused"
		if j.requeue {
			j.State = "queued"
		}
	default:
		j.State = "failed"
		j.Problem = describe(err)
	}
	j.Speed = 0
	if j.save(context.Background()) != nil {
		j.Problem = storageFailure.Error()
	}
	j.view = j.status
	result := j.view
	j.cancel()
	j.cancel = nil
	j.requeue = false
	close(j.stopped)
	m.schedule()
	m.Unlock()

	if !canceled {
		notify(result)
	}
}

func shorten(text string, limit int) string {
	runes := []rune(text)
	if len(runes) <= limit {
		return text
	}
	return string(runes[:limit-1]) + "…"
}

func notify(result status) {
	ctx := context.Background()
	kind, prefix, reason := "done", "Download complete — ", ""
	if result.State == "failed" {
		kind, prefix, reason = "error", "Download failed — ", ": "+result.Problem
	}
	// Leave room for the reason and at least an ellipsis for the download name.
	available := 200 - utf8.RuneCountInString(prefix+reason)
	device := ""
	if devices, err := nodi.Devices.List(ctx); err == nil {
		for _, d := range devices {
			if d.Self && d.Name != "" {
				device = shorten(" · "+d.Name, available-1)
				break
			}
		}
	}
	name := shorten(result.Name, available-utf8.RuneCountInString(device))
	text := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			return ' '
		}
		return r
	}, prefix+name+device+reason)
	if err := nodi.Notices.Show(ctx, nodi.Notice{Kind: kind, Text: text, Window: "main"}); err != nil {
		nodi.Log(ctx, "warn", "Could not send the download notification.")
	}
}

type transfer struct {
	*job
	root        *os.Root
	queue       *queue
	last, saved time.Time
	previous    int64
}

func (m *queue) transfer(ctx context.Context, j *job) error {
	root, err := os.OpenRoot(j.Folder)
	if err != nil {
		return err
	}
	defer root.Close()
	t := transfer{j, root, m, time.Now(), time.Now(), j.Done}
	if j.Chunks != 0 {
		return t.torrent(ctx)
	}
	return t.http(ctx)
}

func (t *transfer) progress(done int64, force bool) error {
	t.Done = done
	now := time.Now()
	if elapsed := now.Sub(t.last); elapsed >= 500*time.Millisecond || force {
		t.Speed = 0
		if !force && elapsed > 0 {
			t.Speed = int64(float64(max(done-t.previous, 0)) / elapsed.Seconds())
		}
		t.previous, t.last = done, now
		t.queue.Lock()
		t.view = t.status
		t.queue.Unlock()
	}
	if force || now.Sub(t.saved) > 4*time.Second {
		t.saved = now
		return t.save(context.Background())
	}
	return nil
}
