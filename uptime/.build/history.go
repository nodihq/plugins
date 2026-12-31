package main

import (
	"fmt"
	"slices"
	"time"
)

const day = 86400
const keep = 30 * day
const gapTolerance = 20 // seconds

type point struct {
	First int64 `json:"t"`
	Last  int64 `json:"end"`
	Sum   int64 `json:"sum"`
	Count int   `json:"n"`
	Down  int   `json:"down"`
	Gap   bool  `json:"gap,omitempty"`
}

type outage struct {
	Start  int64  `json:"start"`
	End    int64  `json:"end"`
	Reason string `json:"reason"`
}

type check struct {
	ID        string   `json:"id"`
	Revision  int      `json:"revision"`
	Config    settings `json:"config"`
	Paused    bool     `json:"paused"`
	Next      int64    `json:"next"`
	Last      int64    `json:"last"`
	MS        int64    `json:"ms"`
	State     string   `json:"state"`
	Reason    string   `json:"reason"`
	FailedAt  int64    `json:"failedAt"`
	Cert      string   `json:"cert"`
	Expiry    int64    `json:"expiry"`
	Warned    bool     `json:"warned"`
	Points    []point  `json:"points"`
	Outages   []outage `json:"outages"`
	Pending   []alert  `json:"pending"`
	SendError string   `json:"sendError"`
	ErrorAt   int64    `json:"errorAt"`
}

func (c *check) activeOutage() *outage {
	if n := len(c.Outages); n > 0 && c.Outages[n-1].End == 0 {
		return &c.Outages[n-1]
	}
	return nil
}

// Preserve the bounds of each uninterrupted run. A bucket never bridges a missed check.
func compact(points []point, now int64) []point {
	out := points[:0]
	for _, p := range points {
		if p.Last < now-keep {
			continue
		}
		width := int64(1)
		switch {
		case p.Last < now-7*day:
			width = 3600
		case p.Last < now-day:
			width = 600
		}
		if n := len(out); n > 0 && !p.Gap && width > 1 && out[n-1].Last/width == p.First/width {
			prev := &out[n-1]
			prev.Last = p.Last
			prev.Sum += p.Sum
			prev.Count += p.Count
			prev.Down += p.Down
		} else {
			out = append(out, p)
		}
	}
	return out
}

func (c *check) prune(now int64) {
	c.Points = compact(c.Points, now)
	c.Outages = slices.DeleteFunc(c.Outages, func(o outage) bool { return o.End != 0 && o.End < now-keep })
	if c.ErrorAt < now-keep {
		c.SendError = ""
	}
	c.Pending = slices.DeleteFunc(c.Pending, func(a alert) bool { return a.Created < now-keep })
	if c.Last < now-keep && c.activeOutage() == nil {
		c.MS, c.Last, c.FailedAt = 0, 0, 0
		c.State, c.Reason, c.Cert, c.Expiry, c.Warned = "", "", "", 0, false
	}
}

func (c *check) observe(r result, noNetwork bool) {
	c.prune(r.At)
	gap := c.Last == 0 || c.State == "No network" || c.State == "" || r.Started > c.Next+gapTolerance
	// A late sample leaves a chart gap, but queueing does not break a failure streak.
	if gap && !r.Queued {
		c.FailedAt = 0
	}
	c.Last = r.At
	c.Next = r.At + int64(c.Config.Minutes*60)
	if noNetwork {
		c.State, c.Reason, c.MS, c.FailedAt = "No network", "", 0, 0
		return
	}
	c.MS, c.Reason = r.MS, r.Reason
	if r.Expiry != 0 {
		c.Expiry = r.Expiry
	}
	if r.Cert != "" {
		if r.Cert != c.Cert {
			c.Warned = false
		}
		c.Cert = r.Cert
		if !c.Warned && !c.Config.Mute && r.Expiry >= r.At && r.Expiry-r.At <= 14*day {
			c.queue("error", "Certificate expires soon", "Expires "+time.Unix(r.Expiry, 0).UTC().Format("2 Jan 2006 15:04 UTC")+".")
			c.Warned = true
		}
	}
	p := point{First: r.At, Last: r.At, Count: 1, Sum: r.MS, Gap: gap}
	open := c.activeOutage()
	switch {
	case r.Reason == "":
		c.State, c.FailedAt = "Up", 0
		if open != nil {
			open.End = r.At
			c.queue("done", "Back up", fmt.Sprintf("Down for %s. %s.", elapsed(open.End-open.Start), open.Reason))
		}
	case open != nil:
		c.State = "Down"
		p.Down = 1
	case c.FailedAt == 0:
		c.State = "Retrying"
		c.FailedAt = r.At
		c.Next = r.At + 30
	default:
		c.State = "Down"
		p.Down = 1
		if n := len(c.Points); n > 0 && c.Points[n-1].Last == c.FailedAt {
			c.Points[n-1].Down++
		}
		c.Outages = append(c.Outages, outage{Start: c.FailedAt, Reason: r.Reason})
		c.queue("error", "Down", fmt.Sprintf("%s. Down for %s.", r.Reason, elapsed(r.At-c.FailedAt)))
		c.FailedAt = 0
	}
	c.Points = append(c.Points, p)
}

func elapsed(seconds int64) string {
	d := time.Duration(max(0, seconds)) * time.Second
	if d >= time.Hour {
		return fmt.Sprintf("%dh %dm", seconds/3600, seconds/60%60)
	}
	return d.String()
}

func (c *check) summary(now int64) map[string]any {
	var total, down int
	for _, p := range c.Points {
		if p.Last >= now-keep {
			total += p.Count
			down += p.Down
		}
	}
	var uptime any
	if total > 0 {
		uptime = 100 * float64(total-down) / float64(total)
	}
	state := c.State
	if c.Paused {
		state = "Paused"
	} else if state == "" {
		state = "Pending"
	}
	return map[string]any{"id": c.ID, "revision": c.Revision, "name": c.Config.Name, "method": c.Config.Method,
		"paused": c.Paused, "state": state, "ms": c.MS, "last": c.Last, "uptime": uptime, "alertError": c.SendError}
}
