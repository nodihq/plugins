package main

import (
	"context"
	"encoding/json"
	"iter"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/nodihq/sdk"
	"howett.net/plist"
)

const launchctl = "/bin/launchctl"

func domain(scope string) string {
	if scope == "system" {
		return scope
	}
	return scope + "/" + strconv.Itoa(os.Getuid())
}

type serviceReader struct{}

func (serviceReader) services(ctx context.Context) ([]service, string, error) {
	var rows []service
	for _, scope := range []string{"system", "gui", "user"} {
		text, err := run(ctx, launchctl, "print", domain(scope))
		if err != nil {
			if scope == "system" {
				return nil, "", err
			}
			continue
		}
		jobs := launchJobs(text, scope)
		// Booted-out jobs disappear from launchctl print. Keep them in
		// the same domain with the same label so Start is still available.
		stopped, err := stoppedJobs(ctx, scope)
		if err != nil {
			return nil, "", err
		}
		for label, path := range stopped {
			if jobs[label] != nil {
				continue
			}
			if d, ok := readDefinition(path); ok && d.Label == label {
				job := &service{Name: label, Scope: scope, State: "Stopped"}
				d.describe(job, nil)
				jobs[label] = job
			}
		}
		if len(jobs) > 0 {
			readDefinitions(ctx, scope, jobs)
			for _, job := range jobs {
				rows = append(rows, *job)
			}
		}
		// The GUI domain is the logged-in user's service domain.
		if scope == "gui" {
			break
		}
	}
	return rows, "", nil
}

// Only parse the services block, not endpoints or disabled overrides.
func launchJobs(text, scope string) map[string]*service {
	jobs := make(map[string]*service)
	inServices := false
	for line := range strings.SplitSeq(text, "\n") {
		line = strings.TrimSpace(line)
		if !inServices {
			inServices = line == "services = {"
			continue
		}
		if line == "}" {
			break
		}
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		state := "Stopped"
		if fields[0] != "-" {
			pid, err := strconv.Atoi(fields[0])
			if err != nil {
				continue
			}
			if pid > 0 {
				state = "Running"
			}
		}
		label := strings.Join(fields[2:], " ")
		jobs[label] = &service{Name: label, Scope: scope, State: state}
	}
	return jobs
}

type definition struct {
	Label              string
	ServiceDescription string
	Program            string
	ProgramArguments   []string
	RunAtLoad          bool
	KeepAlive          any
	Disabled           bool
}

func readDefinition(path string) (definition, bool) {
	var d definition
	if !filepath.IsAbs(path) {
		return d, false
	}
	if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
		return d, false
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return d, false
	}
	_, err = plist.Unmarshal(data, &d)
	return d, err == nil && d.Label != ""
}

func (d definition) describe(job *service, disabled map[string]bool) {
	job.Description = d.ServiceDescription
	if job.Description == "" {
		job.Description = d.Program
		if job.Description == "" && len(d.ProgramArguments) > 0 {
			job.Description = d.ProgramArguments[0]
		}
	}
	off, ok := disabled[d.Label]
	if !ok {
		off = d.Disabled
	}
	job.Startup = "No"
	if !off {
		if d.RunAtLoad || d.KeepAlive == true {
			job.Startup = "Yes"
		} else if _, ok := d.KeepAlive.(map[string]any); ok {
			job.Startup = "Conditional"
		}
	}
}

func definitions(ctx context.Context, scope string) iter.Seq2[string, definition] {
	dirs := []string{"/System/Library/LaunchDaemons", "/Library/LaunchDaemons"}
	if scope != "system" {
		dirs = []string{"/System/Library/LaunchAgents", "/Library/LaunchAgents"}
		if home, err := os.UserHomeDir(); err == nil {
			dirs = append(dirs, filepath.Join(home, "Library", "LaunchAgents"))
		}
	}
	return func(yield func(string, definition) bool) {
		for _, dir := range dirs {
			files, _ := os.ReadDir(dir)
			for _, file := range files {
				if ctx.Err() != nil {
					return
				}
				if !file.Type().IsRegular() || !strings.HasSuffix(file.Name(), ".plist") {
					continue
				}
				path := filepath.Join(dir, file.Name())
				if d, ok := readDefinition(path); ok && !yield(path, d) {
					return
				}
			}
		}
	}
}

// A loaded job can be entirely on demand. Infer startup only from a
// readable definition, applying launchd's overrides without changing them.
func readDefinitions(ctx context.Context, scope string, jobs map[string]*service) {
	overrides, _ := run(ctx, launchctl, "print-disabled", domain(scope))
	disabled := map[string]bool{}
	for line := range strings.SplitSeq(overrides, "\n") {
		key, value, ok := strings.Cut(line, "=>")
		if !ok {
			continue
		}
		value = strings.TrimSpace(value)
		disabled[strings.Trim(strings.TrimSpace(key), "\"")] = value == "disabled" || value == "true"
	}
	for _, d := range definitions(ctx, scope) {
		if job := jobs[d.Label]; job != nil {
			d.describe(job, disabled)
		}
	}
}

// Resolve paths on the target device. The caller supplies only the label.
func jobPath(ctx context.Context, req serviceRequest, info string) string {
	for line := range strings.SplitSeq(info, "\n") {
		if path, found := strings.CutPrefix(strings.TrimSpace(line), "path = "); found {
			if d, ok := readDefinition(path); ok && d.Label == req.Name {
				return path
			}
			break
		}
	}
	// Some launchd versions omit the path. A filename need not match its label.
	for path, d := range definitions(ctx, req.Scope) {
		if d.Label == req.Name {
			return path
		}
	}
	return ""
}

// Keep the paths on this device so even a nonstandard plist can be
// found after Nodi idles the plugin.
func stoppedJobs(ctx context.Context, scope string) (map[string]string, error) {
	data, err := nodi.Local.Get(ctx, "stopped."+scope)
	if err != nil {
		return nil, err
	}
	jobs := make(map[string]string)
	if len(data) > 0 {
		if err := json.Unmarshal(data, &jobs); err != nil {
			return nil, err
		}
	}
	return jobs, nil
}

var changeMu sync.Mutex

func changeService(ctx context.Context, req serviceRequest) error {
	if (req.Scope != "system" && req.Scope != "gui" && req.Scope != "user") || strings.ContainsAny(req.Name, "/\r\n") {
		return invalid
	}
	changeMu.Lock()
	defer changeMu.Unlock()
	stopped, err := stoppedJobs(ctx, req.Scope)
	if err != nil {
		return err
	}
	key := "stopped." + req.Scope
	target := domain(req.Scope) + "/" + req.Name
	info, err := run(ctx, launchctl, "print", target)
	if req.Action == "stop" {
		if err != nil {
			return err
		}
		path := jobPath(ctx, req, info)
		if path != "" {
			stopped[req.Name] = path
			if err := nodi.Local.Set(ctx, key, stopped); err != nil {
				return err
			}
		}
		_, err = run(ctx, launchctl, "bootout", target)
		if err != nil && path != "" {
			delete(stopped, req.Name)
			_ = nodi.Local.Set(ctx, key, stopped)
		}
		return err
	}
	if err == missing {
		path := stopped[req.Name]
		if d, ok := readDefinition(path); !ok || d.Label != req.Name {
			return missing
		}
		if _, err := run(ctx, launchctl, "bootstrap", domain(req.Scope), path); err != nil {
			return err
		}
		// On-demand jobs may still be idle after bootstrap.
	} else if err != nil {
		return err
	} else if req.Action == "restart" {
		_, err = run(ctx, launchctl, "kickstart", "-k", target)
		return err
	}
	_, err = run(ctx, launchctl, "kickstart", target)
	if err == nil && stopped[req.Name] != "" {
		delete(stopped, req.Name)
		err = nodi.Local.Set(ctx, key, stopped)
	}
	return err
}
