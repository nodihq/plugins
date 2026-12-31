// Uptime runs on each device with System access enabled.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"regexp"
	"slices"
	"time"

	"github.com/nodihq/sdk"
)

func init() {
	must := func(err error) {
		if err != nil {
			panic(err)
		}
	}
	must(nodi.OnTimer(wake, timer))
	must(nodi.OnEvent("start", start))
	for _, op := range []string{"list", "detail", "save", "pause", "delete"} {
		must(nodi.On(op, func(ctx context.Context, input json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
			var in request
			if json.Unmarshal(input, &in) != nil {
				return nil, invalid
			}
			mu.Lock()
			defer mu.Unlock()
			if err := load(ctx); err != nil {
				return nil, err
			}
			return handle(ctx, op, in)
		}))
	}
}

func main() {
	// Suppress unsolicited HTTP transport diagnostics, which may quote request data.
	log.SetOutput(io.Discard)
	if nodi.Main() != nil {
		os.Exit(1)
	}
}

type request struct {
	ID       string   `json:"id,omitempty"`
	Revision int      `json:"revision,omitempty"`
	Config   settings `json:"config"`
	Paused   bool     `json:"paused"`
	MoveTo   string   `json:"moveTo,omitempty"`
	CreateID string   `json:"createId,omitempty"`
	After    string   `json:"after,omitempty"`
	Days     int      `json:"days,omitempty"`
	Before   int64    `json:"before,omitempty"`
	Older    int64    `json:"older,omitempty"`
}

var invalid = &nodi.Error{Code: nodi.CodeInvalidInput, Message: "Check the settings."}
var missing = &nodi.Error{Code: nodi.CodeNotFound, Message: "This check no longer exists."}
var conflict = &nodi.Error{Code: nodi.CodeBusy, Message: "The check changed. Refresh and try again."}
var idPattern = regexp.MustCompile("^[0-9a-f]{32}$")

func handle(ctx context.Context, op string, in request) (json.RawMessage, error) {
	now := time.Now().Unix()
	if op == "list" {
		var ids []string
		for id := range checks {
			if id > in.After {
				ids = append(ids, id)
			}
		}
		slices.Sort(ids)
		page := map[string]any{}
		if len(ids) > 100 {
			ids = ids[:100]
			page["after"] = ids[99]
		}
		items := make([]any, 0, len(ids))
		for _, id := range ids {
			items = append(items, checks[id].summary(now))
		}
		page["items"] = items
		return json.Marshal(page)
	}
	c := checks[in.ID]
	if c == nil && (op != "save" || in.ID != "") {
		return nil, missing
	}
	if op == "detail" {
		return detail(c, in, now)
	}
	if c != nil && (moving[c.ID] || in.Revision != c.Revision) {
		return nil, conflict
	}
	switch op {
	case "save":
		if !in.Config.valid() {
			return nil, invalid
		}
		if in.MoveTo != "" {
			if c == nil {
				return nil, invalid
			}
			return move(ctx, c, in)
		}
		if c == nil {
			id := in.CreateID
			if id == "" {
				var buf [16]byte
				rand.Read(buf[:])
				id = hex.EncodeToString(buf[:])
			} else if !idPattern.MatchString(id) {
				return nil, invalid
			}
			if existing := checks[id]; existing != nil {
				if existing.Config == in.Config && existing.Paused == in.Paused {
					if err := schedule(ctx); err != nil {
						return nil, err
					}
					return json.Marshal(map[string]string{"id": id})
				}
				return nil, conflict
			}
			c = &check{ID: id, Paused: in.Paused}
		}
		next := *c
		if c.Config.Method != in.Config.Method || c.Config.Address != in.Config.Address || c.Config.Port != in.Config.Port {
			next = check{ID: c.ID, Revision: c.Revision, Paused: c.Paused}
		}
		if c.Config.Channel != in.Config.Channel || in.Config.Mute {
			next.Pending = nil
			next.SendError = ""
		}
		if c.Config.Contains != in.Config.Contains || c.Config.Codes != in.Config.Codes {
			next.FailedAt = 0
			if next.State == "Retrying" {
				next.State, next.Reason = "", ""
			}
		}
		next.Config = in.Config
		next.Revision++
		if next.Paused {
			next.Next = now + day
		} else if next.Next == 0 || c.Config.Minutes != in.Config.Minutes || c.Config.Codes != in.Config.Codes || c.Config.Contains != in.Config.Contains {
			next.Next = now
		}
		if err := store(ctx, &next); err != nil {
			return nil, err
		}
		c = &next
	case "pause":
		next := *c
		next.Paused = in.Paused
		next.Revision++
		next.FailedAt = 0
		next.Next = now
		next.State, next.Reason = "", ""
		if in.Paused {
			next.Next = now + day
			if c.activeOutage() != nil {
				next.Outages = slices.Clone(c.Outages)
				next.activeOutage().End = now
			}
		}
		if err := store(ctx, &next); err != nil {
			return nil, err
		}
	case "delete":
		if err := remove(ctx, c.ID); err != nil {
			return nil, err
		}
	}
	if err := schedule(ctx); err != nil {
		return nil, err
	}
	return json.Marshal(map[string]string{"id": c.ID})
}

// The source owns the move. Use the same ID for an idempotent destination write,
// and never hold the store lock across a call to another device.
func move(ctx context.Context, c *check, in request) (json.RawMessage, error) {
	moving[c.ID] = true
	mu.Unlock()
	devices, err := nodi.Devices.List(ctx)
	if err == nil {
		if !slices.ContainsFunc(devices, func(d nodi.Device) bool { return d.ID == in.MoveTo && !d.Self && d.Online }) {
			err = &nodi.Error{Code: nodi.CodeUnavailable, Message: "The destination is offline."}
		} else {
			_, err = nodi.Devices.Call(ctx, nodi.DeviceCall{Device: in.MoveTo, Capability: "plugin.nodihq.uptime", Version: 1, Operation: "save",
				Input: request{CreateID: c.ID, Config: in.Config, Paused: c.Paused}})
		}
	}
	mu.Lock()
	delete(moving, c.ID)
	var remote *nodi.Error
	if errors.As(err, &remote) && remote.Code == nodi.CodeSystemAccessOff {
		return json.Marshal(map[string]string{"error": "Turn on system access on the destination device."})
	}
	if err != nil {
		return nil, err
	}
	if err = remove(ctx, c.ID); err != nil {
		return json.Marshal(map[string]bool{"copied": true})
	}
	if err = schedule(ctx); err != nil {
		return nil, err
	}
	return json.Marshal(map[string]string{"id": c.ID})
}

func detail(c *check, in request, now int64) (json.RawMessage, error) {
	if in.Days != 0 && !slices.Contains([]int{1, 7, 30}, in.Days) {
		return nil, invalid
	}
	out := c.summary(now)
	out["now"] = now
	out["config"] = c.Config
	out["expiry"] = c.Expiry
	out["reason"] = c.Reason
	points := make([]point, 0)
	if in.Days > 0 && in.Older == 0 {
		for _, p := range slices.Backward(c.Points) {
			if p.Last < now-int64(in.Days)*day {
				break
			}
			if in.Before != 0 && p.First >= in.Before {
				continue
			}
			if len(points) == 3000 {
				out["before"] = points[len(points)-1].First
				break
			}
			points = append(points, p)
		}
		slices.Reverse(points)
	}
	out["points"] = points
	incidents := make([]outage, 0)
	if in.Before == 0 {
		for _, o := range slices.Backward(c.Outages) {
			if o.End != 0 && o.End < now-keep {
				break
			}
			if in.Older != 0 && o.Start >= in.Older {
				continue
			}
			if len(incidents) == 100 {
				out["older"] = incidents[len(incidents)-1].Start
				break
			}
			incidents = append(incidents, o)
		}
	}
	out["outages"] = incidents
	return json.Marshal(out)
}
