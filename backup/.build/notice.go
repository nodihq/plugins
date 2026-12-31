package main

import (
	"context"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/nodihq/sdk"
)

// The task snapshot still says whether the previous backup failed.
func (r result) notify(ctx context.Context, t task) {
	failed := r.Failed > 0
	if r.Stopped || (!r.Restore && !t.ManualBackup && failed == t.Failing) {
		return
	}
	action := "Backup"
	if r.Restore {
		action = "Restore"
	}
	kind, prefix := "done", action+" complete — "
	message := ""
	if failed {
		kind = "error"
		message = noticeLine(r.Message)
		switch {
		case message != "":
			prefix = action + " failed — "
		case r.Failed == 1:
			prefix = action + " finished with 1 error — "
		default:
			prefix = action + " finished with " + strconv.FormatInt(r.Failed, 10) + " errors — "
		}
	}

	name := noticeLine(t.Name)
	space := 200 - utf8.RuneCountInString(prefix)
	if message != "" {
		// Keep room for the reason even when the task name is long.
		space -= 2
		name = shorten(name, max(space/2, space-utf8.RuneCountInString(message)))
		message = ": " + shorten(message, space-utf8.RuneCountInString(name))
	} else {
		name = shorten(name, space)
	}
	if err := nodi.Notices.Show(ctx, nodi.Notice{Kind: kind, Text: prefix + name + message, Window: "main"}); err != nil {
		nodi.Log(ctx, "warn", "Could not send the run notification.")
	}
}

func noticeLine(s string) string {
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			return ' '
		}
		return r
	}, s))
}

func shorten(s string, limit int) string {
	if utf8.RuneCountInString(s) > limit {
		return string([]rune(s)[:limit-1]) + "…"
	}
	return s
}
