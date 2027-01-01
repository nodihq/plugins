// Package main streams editor data through the Nodi sandbox.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"

	"github.com/nodihq/sdk"
)

const maxFile = 20 << 20

func main() {}

type request struct {
	Device    string
	Path      string
	Length    int64
	Expected  *version
	Query     string
	Regex     bool
	Sensitive bool
}

type version struct {
	Size int64 `json:"size"`
	Time int64 `json:"time"`
}

func init() {
	if err := nodi.OnOpen("read", read); err != nil {
		panic(err)
	}
	for name, run := range map[string]func(context.Context, request, nodi.Invocation) error{
		"write": write, "search": search,
	} {
		err := nodi.On(name, func(ctx context.Context, raw json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
			var req request
			if err := json.Unmarshal(raw, &req); err != nil {
				return nil, err
			}
			err := run(ctx, req, call)
			var failure *nodi.Error
			if errors.As(err, &failure) && failure.Code == nodi.CodeSystemAccessOff {
				return nil, json.NewEncoder(call.Write).Encode(map[string]string{"error": failure.Code})
			}
			return nil, err
		})
		if err != nil {
			panic(err)
		}
	}
}

func files(ctx context.Context, device, operation string, input, result any) error {
	raw, err := nodi.Devices.Call(ctx, nodi.DeviceCall{
		Device: device, Capability: "system.files", Version: 1, Operation: operation, Input: input,
	})
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, result)
}

func read(ctx context.Context, raw json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
	var req request
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, err
	}
	src, size, err := nodi.Files.Read(ctx, req.Device, req.Path)
	var failure *nodi.Error
	if errors.As(err, &failure) && failure.Code == nodi.CodeSystemAccessOff {
		return nil, call.Start(map[string]string{"error": failure.Code})
	}
	if err != nil {
		return nil, err
	}
	if size > maxFile {
		return nil, &nodi.Error{Code: nodi.CodeTooLarge, Message: "File exceeds 20 MB."}
	}
	if err := call.Start(nil); err != nil {
		return nil, err
	}
	_, err = io.Copy(call.Write, io.LimitReader(src, maxFile+1))
	return nil, err
}

func stat(ctx context.Context, req request) (*version, error) {
	var out struct {
		Info struct {
			version
			Kind string
		}
	}
	err := files(ctx, req.Device, "stat", map[string]string{"path": req.Path}, &out)
	var failure *nodi.Error
	if errors.As(err, &failure) && failure.Code == nodi.CodeNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if out.Info.Kind != "file" {
		return nil, &nodi.Error{Code: nodi.CodeInvalidInput, Message: "Expected a regular file."}
	}
	return &out.Info.version, nil
}

func same(a, b *version) bool {
	return a == b || a != nil && b != nil && *a == *b
}

// A single user gesture opens this call. The window waits for permission to
// send bytes, so a conflict never opens a destination or stalls an upload.
func write(ctx context.Context, req request, call nodi.Invocation) error {
	current, err := stat(ctx, req)
	if err != nil {
		return err
	}
	reply := json.NewEncoder(call.Write)
	if !same(current, req.Expected) {
		return reply.Encode(map[string]any{"conflict": current})
	}
	if err := reply.Encode(map[string]bool{"ready": true}); err != nil {
		return err
	}
	upload, cancel := context.WithCancel(ctx)
	defer cancel()
	dst, err := nodi.Files.Write(upload, req.Device, req.Path, current != nil)
	if err != nil {
		return err
	}
	n, err := io.Copy(dst, io.LimitReader(call.Read, req.Length+1))
	if err != nil {
		return err
	}
	if n != req.Length {
		return errors.New("incomplete upload")
	}
	// The file may have changed during a long upload.
	latest, err := stat(ctx, req)
	if err != nil {
		return err
	}
	if !same(latest, current) {
		return reply.Encode(map[string]any{"conflict": latest})
	}
	// Only Close commits. Canceling a partial stream leaves the file intact.
	if err := dst.Close(); err != nil {
		return err
	}
	saved, err := stat(ctx, req)
	if err != nil {
		return err
	}
	if saved == nil || saved.Size != n {
		return errors.New("file changed during save")
	}
	return reply.Encode(map[string]any{"saved": saved})
}
