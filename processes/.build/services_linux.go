package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"time"
)

func systemctl(ctx context.Context, scope string, args ...string) (string, error) {
	base := []string{"--" + scope, "--no-ask-password", "--no-pager", "--no-legend", "--plain", "--full"}
	return run(ctx, "systemctl", append(base, args...)...)
}

// The stream owns the descriptions. System and user units can share a name.
type serviceReader struct {
	descriptions map[string]map[string]string
}

func (r *serviceReader) services(ctx context.Context) ([]service, string, error) {
	if _, err := os.Stat("/run/systemd/system"); errors.Is(err, os.ErrNotExist) {
		return nil, "This device isn’t running systemd.", nil
	}
	if _, err := exec.LookPath("systemctl"); err != nil {
		return nil, "systemctl isn’t available on this device.", nil
	}
	var rows []service
	var warning string
	if r.descriptions == nil {
		r.descriptions = make(map[string]map[string]string)
	}
	for _, scope := range []string{"system", "user"} {
		read, cancel := context.WithTimeout(ctx, 5*time.Second)
		units, err := r.listUnits(read, scope)
		cancel()
		if err != nil {
			if scope == "system" {
				return nil, "", err
			}
			warning = "User services are unavailable."
			if err == denied {
				warning = "Permission denied for user services."
			}
		}
		rows = append(rows, units...)
	}
	return rows, warning, nil
}

func (r *serviceReader) listUnits(ctx context.Context, scope string) ([]service, error) {
	loaded, err := systemctl(ctx, scope, "list-units", "--type=service", "--all")
	if err != nil {
		return nil, err
	}
	byName := make(map[string]*service)
	for line := range strings.SplitSeq(loaded, "\n") {
		f := strings.Fields(line)
		if len(f) < 4 || !strings.HasSuffix(f[0], ".service") || f[1] == "not-found" {
			continue
		}
		byName[f[0]] = &service{Name: f[0], Scope: scope, State: unitState(f[2], f[3]), Description: strings.Join(f[4:], " ")}
	}
	files, err := systemctl(ctx, scope, "list-unit-files", "--type=service")
	if err == nil {
		cache := r.descriptions[scope]
		var unloaded []string
		for line := range strings.SplitSeq(files, "\n") {
			f := strings.Fields(line)
			if len(f) < 2 || !strings.HasSuffix(f[0], ".service") || strings.HasSuffix(f[0], "@.service") || f[1] == "alias" {
				continue
			}
			unit := byName[f[0]]
			if unit == nil {
				unit = &service{Name: f[0], Scope: scope, State: "Stopped"}
				byName[f[0]] = unit
				if description, known := cache[f[0]]; known {
					unit.Description = description
				} else {
					unloaded = append(unloaded, f[0])
				}
			}
			switch f[1] {
			case "enabled":
				unit.Startup = "Yes"
			case "disabled", "masked", "masked-runtime", "enabled-runtime":
				unit.Startup = "No"
			case "static":
				unit.Startup = "Static"
			default:
				unit.Startup = f[1]
			}
		}
		// Only newly discovered unloaded units need a separate show call.
		for len(unloaded) > 0 && ctx.Err() == nil {
			n := min(128, len(unloaded))
			args := []string{"show", "--property=Id,Description", "--"}
			info, _ := systemctl(ctx, scope, append(args, unloaded[:n]...)...)
			if ctx.Err() != nil {
				break
			}
			for record := range strings.SplitSeq(info, "\n\n") {
				var name, description string
				for line := range strings.SplitSeq(record, "\n") {
					key, value, _ := strings.Cut(line, "=")
					if key == "Id" {
						name = value
					}
					if key == "Description" {
						description = value
					}
				}
				if unit := byName[name]; unit != nil {
					unit.Description = description
				}
			}
			unloaded = unloaded[n:]
		}
		// Drop vanished units, but keep empty descriptions. Units skipped
		// because of the deadline are still new on the next refresh.
		next := make(map[string]string, len(byName))
		for name, unit := range byName {
			next[name] = unit.Description
		}
		for _, name := range unloaded {
			delete(next, name)
		}
		r.descriptions[scope] = next
	}
	rows := make([]service, 0, len(byName))
	for _, unit := range byName {
		rows = append(rows, *unit)
	}
	return rows, nil
}

func unitState(active, sub string) string {
	switch active {
	case "active":
		if sub == "running" {
			return "Running"
		}
		if sub == "exited" {
			return "Active (exited)"
		}
		return "Active"
	case "inactive":
		return "Stopped"
	case "failed":
		return "Failed"
	case "activating":
		return "Starting"
	case "deactivating":
		return "Stopping"
	default:
		return active
	}
}

func changeService(ctx context.Context, req serviceRequest) error {
	if (req.Scope != "system" && req.Scope != "user") || !strings.HasSuffix(req.Name, ".service") || strings.ContainsAny(req.Name, "/*?[]\r\n") {
		return invalid
	}
	_, err := systemctl(ctx, req.Scope, req.Action, "--", req.Name)
	return err
}
