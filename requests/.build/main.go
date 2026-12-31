// Requests is a native Nodi backend. It has no background work.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"regexp"
	"strconv"
	"sync"
	"time"

	"github.com/nodihq/sdk"
)

func main() {
	// The HTTP transport can otherwise log unsolicited bytes from a peer.
	log.SetOutput(io.Discard)
	for name, handler := range map[string]nodi.Handler{
		"send": send, "save": save, "download": download, "history": history, "presence": presence, "store": store,
	} {
		if nodi.On(name, handler) != nil {
			os.Exit(1)
		}
	}
	if nodi.Main() != nil {
		os.Exit(1)
	}
}

var invalid = &nodi.Error{Code: nodi.CodeBadRequest, Message: "Invalid request."}
var scopePattern = regexp.MustCompile(`^(env|req)\.[a-f0-9]{32}$`)

type vault map[string]string

func readVault(ctx context.Context, scope string) (vault, error) {
	values := vault{}
	if scope == "" {
		return values, nil
	}
	if !scopePattern.MatchString(scope) {
		return nil, invalid
	}
	raw, err := nodi.Local.Get(ctx, scope)
	if err != nil {
		return nil, err
	}
	if len(raw) != 0 && (json.Unmarshal(raw, &values) != nil || values == nil) {
		return nil, invalid
	}
	return values, nil
}

func presence(ctx context.Context, raw json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	var in struct{ Scope string }
	if json.Unmarshal(raw, &in) != nil {
		return nil, invalid
	}
	values, err := readVault(ctx, in.Scope)
	if err != nil {
		return nil, err
	}
	fields := map[string]bool{}
	for key := range values {
		fields[key] = true
	}
	return json.Marshal(map[string]any{"fields": fields})
}

var vaultMu sync.Mutex

// Only retain fields still in use. Absent updates preserve the device's value.
func store(ctx context.Context, raw json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	var in struct {
		Scope string
		Keep  []string
		Set   vault
	}
	if json.Unmarshal(raw, &in) != nil || !scopePattern.MatchString(in.Scope) || in.Keep == nil {
		return nil, invalid
	}
	vaultMu.Lock()
	defer vaultMu.Unlock()
	before, err := readVault(ctx, in.Scope)
	if err != nil {
		return nil, err
	}
	after := vault{}
	for _, key := range in.Keep {
		if v, ok := in.Set[key]; ok {
			after[key] = v
		} else if v, ok := before[key]; ok {
			after[key] = v
		}
	}
	if len(after) == 0 {
		return nil, nodi.Local.Remove(ctx, in.Scope)
	}
	return nil, nodi.Local.Set(ctx, in.Scope, after)
}

// A ring keeps long URLs in separate records. Read pages are bounded by
// encoded size as well as count, including after JSON escaping.
var historyMu sync.Mutex

func cursor(ctx context.Context) (int, error) {
	raw, err := nodi.Local.Get(ctx, "cursor")
	var n int
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &n)
	}
	return n, err
}
func slot(i int) string { return "history." + strconv.Itoa(i%100) }

func remember(ctx context.Context, started time.Time, in *request, address string, status int, elapsed int64) error {
	historyMu.Lock()
	defer historyMu.Unlock()
	n, err := cursor(ctx)
	if err != nil {
		return err
	}
	item := map[string]any{"time": started.UnixMilli(), "method": in.Method, "url": address, "status": status, "ms": elapsed}
	if in.Dropped != nil {
		item["dropped"] = in.Dropped.Name
	}
	if err = nodi.Local.Set(ctx, slot(n), item); err != nil {
		return err
	}
	return nodi.Local.Set(ctx, "cursor", n+1)
}

func history(ctx context.Context, raw json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	var in struct{ Before int }
	if json.Unmarshal(raw, &in) != nil || in.Before < 0 {
		return nil, invalid
	}
	historyMu.Lock()
	defer historyMu.Unlock()
	n, err := cursor(ctx)
	if err != nil {
		return nil, err
	}
	i := n
	if in.Before > 0 {
		i = min(n, in.Before)
	}
	last := max(n-100, 0)
	rows := []json.RawMessage{}
	size := 0
	for i > last && len(rows) < 25 {
		item, err := nodi.Local.Get(ctx, slot(i-1))
		if err != nil {
			return nil, err
		}
		if size+len(item) > 1<<20-1024 && size > 0 {
			break
		}
		i--
		if len(item) > 0 {
			rows = append(rows, item)
			size += len(item)
		}
	}
	if i <= last {
		i = 0
	}
	return json.Marshal(map[string]any{"items": rows, "before": i})
}

type responseFile struct {
	owner string
	file  *os.File
	size  int64
}

var responses sync.Map

func responseFor(id string, call nodi.Invocation) (responseFile, error) {
	v, ok := responses.Load(id)
	if !ok || v.(responseFile).owner != call.Caller.Device {
		return responseFile{}, &nodi.Error{Code: nodi.CodeNotFound, Message: "Response expired."}
	}
	return v.(responseFile), nil
}

func download(_ context.Context, raw json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
	var in struct{ ID string }
	if !call.TwoWay || json.Unmarshal(raw, &in) != nil {
		return nil, invalid
	}
	source, err := responseFor(in.ID, call)
	if err != nil {
		return nil, err
	}
	_, err = io.CopyN(call.Write, io.NewSectionReader(source.file, 0, source.size), source.size)
	return nil, err
}

func save(ctx context.Context, raw json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
	var in struct {
		ID, Device, Path string
		Replace          bool
	}
	if json.Unmarshal(raw, &in) != nil || in.Device == "" || in.Path == "" {
		return nil, invalid
	}
	source, err := responseFor(in.ID, call)
	if err != nil {
		return nil, err
	}
	err = source.save(ctx, in.Device, in.Path, in.Replace)
	var failure *nodi.Error
	if errors.As(err, &failure) && failure.Code == nodi.CodeSystemAccessOff {
		return json.Marshal(map[string]string{"error": failure.Code})
	}
	return nil, err
}

func (source responseFile) save(ctx context.Context, device, path string, replace bool) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	dest, err := nodi.Files.Write(ctx, device, path, replace)
	if err != nil {
		return err
	}
	// An interrupted copy must never commit a partial file.
	if _, err = io.CopyN(dest, io.NewSectionReader(source.file, 0, source.size), source.size); err != nil {
		var failure *nodi.Error
		if errors.As(err, &failure) {
			return failure
		}
		return &nodi.Error{Code: nodi.CodeFailed, Message: "Could not write the file."}
	}
	return dest.Close()
}
