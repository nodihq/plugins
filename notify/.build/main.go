// Notify runs on each device with System access enabled.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/nodihq/sdk"
)

func main() {
	for name, handle := range map[string]nodi.Handler{
		"channels":     channels,
		"send":         send,
		"settings":     settings,
		"save":         change("save"),
		"remove":       change("remove"),
		"make-default": change("make-default"),
		"test":         sendTest,
		"history":      history,
	} {
		if nodi.On(name, handle) != nil {
			os.Exit(1)
		}
	}
	if nodi.Main() != nil {
		os.Exit(1)
	}
}

func invalid(message string) *nodi.Error {
	return &nodi.Error{Code: nodi.CodeInvalidInput, Message: message}
}

func failed(message string) *nodi.Error {
	return &nodi.Error{Code: nodi.CodeFailed, Message: message}
}

func unavailable() *nodi.Error {
	return &nodi.Error{Code: nodi.CodeUnavailable, Message: "Could not reach the notification server in time."}
}

func missing() *nodi.Error {
	return &nodi.Error{Code: nodi.CodeNotFound, Message: "No matching notification channel is set up on this device."}
}

func conflict() *nodi.Error {
	return failed("This channel has changed. Refresh and try again.")
}

func newID() string {
	var b [16]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// Only this projection crosses the public channels API.
type summary struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Type    string `json:"type"`
	Default bool   `json:"default"`
}

// Editable fields may be returned to the window. Keep credentials separate.
type editable struct {
	summary
	Revision   string `json:"revision"`
	Server     string `json:"server,omitempty"`
	Method     string `json:"method,omitempty"`
	Template   string `json:"template,omitempty"`
	Port       int    `json:"port,omitempty"`
	Encryption string `json:"encryption,omitempty"`
	Account    string `json:"account,omitempty"`
	From       string `json:"from,omitempty"`
	To         string `json:"to,omitempty"`
}

type channel struct {
	editable
	Key     string            `json:"key,omitempty"`
	Address string            `json:"address,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	Secret  string            `json:"secret,omitempty"`
}

type view struct {
	editable
	HasKey      bool     `json:"hasKey,omitempty"`
	HasAddress  bool     `json:"hasAddress,omitempty"`
	HeaderNames []string `json:"headerNames,omitempty"`
	HasSecret   bool     `json:"hasSecret,omitempty"`
}

func load[T any](ctx context.Context, key string) ([]T, error) {
	data, err := nodi.Local.Get(ctx, key)
	items := []T{}
	if ctx.Err() != nil {
		return nil, unavailable()
	}
	if err != nil || (data != nil && json.Unmarshal(data, &items) != nil) {
		return nil, failed("Could not read Notify data on this device.")
	}
	return items, nil
}

func channels(ctx context.Context, _ json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	list, err := load[channel](ctx, "channels")
	if err != nil {
		return nil, err
	}
	out := make([]summary, len(list))
	for i, c := range list {
		out[i] = c.summary
	}
	return json.Marshal(map[string]any{"channels": out})
}

func windowData(list []channel) (json.RawMessage, error) {
	out := make([]view, len(list))
	for i, c := range list {
		v := view{editable: c.editable, HasKey: c.Key != "", HasAddress: c.Address != "", HasSecret: c.Secret != ""}
		for name := range c.Headers {
			v.HeaderNames = append(v.HeaderNames, name)
		}
		slices.Sort(v.HeaderNames)
		out[i] = v
	}
	return json.Marshal(map[string]any{"channels": out})
}

func settings(ctx context.Context, _ json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	list, err := load[channel](ctx, "channels")
	if err != nil {
		return nil, err
	}
	return windowData(list)
}

func (c *channel) prepare(old channel) error {
	c.Name = strings.TrimSpace(c.Name)
	// Reserve room for the title, caller and status in each of 100 history entries.
	name, _ := json.Marshal(c.Name)
	if c.Name == "" || strings.ContainsAny(c.Name, "\r\n") {
		return invalid("Enter a single-line channel name.")
	}
	if len(name) > 8<<10 {
		return invalid("Choose a shorter channel name.")
	}
	switch c.Type {
	case "bark":
		return c.prepareBark(old)
	case "webhook":
		return c.prepareWebhook(old)
	case "email":
		return c.prepareEmail(old)
	default:
		return invalid("Choose a channel type.")
	}
}

// One process serves the device. Serialize the entire read-modify-write cycle,
// but never hold the lock while waiting for a notification server.
var changes sync.Mutex

func change(action string) nodi.Handler {
	return func(ctx context.Context, input json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
		var c channel
		if json.Unmarshal(input, &c) != nil {
			return nil, invalid("Check the channel settings.")
		}
		changes.Lock()
		defer changes.Unlock()
		list, err := load[channel](ctx, "channels")
		if err != nil {
			return nil, err
		}
		var old channel
		i := slices.IndexFunc(list, func(item channel) bool { return item.ID == c.ID })
		if c.ID == "" && action == "save" {
			c.ID, c.Default = newID(), len(list) == 0
		} else {
			if i < 0 {
				return nil, missing()
			}
			old = list[i]
			if c.Revision != old.Revision {
				return nil, conflict()
			}
			c.Default = old.Default
		}

		switch action {
		case "save":
			if i >= 0 && c.Type != old.Type {
				return nil, invalid("Create a new channel to use a different type.")
			}
			if err := c.prepare(old); err != nil {
				return nil, err
			}
			c.Revision = newID()
			if i < 0 {
				list = append(list, c)
			} else {
				list[i] = c
			}
		case "remove":
			list = slices.Delete(list, i, i+1)
			if old.Default && len(list) != 0 {
				list[0].Default = true
			}
		case "make-default":
			for j := range list {
				list[j].Default = j == i
			}
		}

		data, err := json.Marshal(list)
		out, viewErr := windowData(list)
		if err != nil || viewErr != nil || len(data) > 1<<20 || len(out) > 1<<20 {
			return nil, invalid("The channel settings exceed the device’s 1 MiB limit.")
		}
		if err := nodi.Local.Set(ctx, "channels", json.RawMessage(data)); err != nil {
			return nil, failed("Could not save channels on this device.")
		}
		return out, nil
	}
}

type message struct {
	Channel string `json:"channel"`
	Title   string `json:"title"`
	Text    string `json:"text"`
	URL     string `json:"url"`
}

func send(ctx context.Context, input json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
	// The manifest enforces required fields, types, lengths and unknown fields.
	var msg message
	if json.Unmarshal(input, &msg) != nil || strings.ContainsAny(msg.Title, "\r\n\v\f\u0085\u2028\u2029") {
		return nil, invalid("Enter a single-line title.")
	}
	if msg.URL != "" && !validURL(msg.URL) {
		return nil, invalid("Enter an HTTP or HTTPS link.")
	}
	return nil, deliver(ctx, msg, call.Caller.Plugin, "")
}

func sendTest(ctx context.Context, input json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	var target struct{ ID, Revision string }
	if json.Unmarshal(input, &target) != nil || target.ID == "" || target.Revision == "" {
		return nil, invalid("Choose a channel to test.")
	}
	msg := message{Channel: target.ID, Title: "Notify test", Text: "Your notification channel is working."}
	return nil, deliver(ctx, msg, "", target.Revision)
}

func deliver(parent context.Context, msg message, caller, revision string) error {
	ctx, cancel := context.WithTimeout(parent, 24*time.Second)
	defer cancel()
	request, stop := context.WithTimeout(ctx, 22*time.Second)
	defer stop()
	list, err := load[channel](request, "channels")
	if err != nil {
		return err
	}
	for _, c := range list {
		if c.ID != msg.Channel && !(msg.Channel == "" && c.Default) {
			continue
		}
		if revision != "" && revision != c.Revision {
			return conflict()
		}
		var failure *nodi.Error
		switch c.Type {
		case "email":
			failure = c.mail(request, msg)
		case "webhook", "bark":
			failure = c.http(request, msg)
		default:
			return missing()
		}

		entry := record{Time: time.Now().UTC(), Channel: c.Name, Title: msg.Title, Plugin: caller}
		if failure != nil {
			entry.Reason = failure.Message
		}
		remember(ctx, entry)
		if failure != nil {
			return failure
		}
		return nil
	}
	return missing()
}

type record struct {
	Time    time.Time `json:"time"`
	Channel string    `json:"channel"`
	Title   string    `json:"title"`
	Plugin  string    `json:"plugin,omitempty"`
	Reason  string    `json:"reason,omitempty"`
}

var writingHistory = make(chan struct{}, 1)

// A local write failure must never turn an accepted delivery into a retry.
func remember(ctx context.Context, entry record) {
	select {
	case writingHistory <- struct{}{}:
		defer func() { <-writingHistory }()
	case <-ctx.Done():
		return
	}
	entries, err := load[record](ctx, "history")
	if err == nil {
		entries = append([]record{entry}, entries[:min(99, len(entries))]...)
		_ = nodi.Local.Set(ctx, "history", entries)
	}
}

func history(ctx context.Context, _ json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	entries, err := load[record](ctx, "history")
	if err != nil {
		return nil, err
	}
	return json.Marshal(map[string]any{"records": entries})
}
