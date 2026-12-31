package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"strings"
	"time"

	"github.com/nodihq/sdk"
)

type record struct {
	Size       int64 `json:"size"`
	SourceTime int64 `json:"sourceTime"`
	TargetTime int64 `json:"targetTime"`
}

type job struct {
	*report
	task        task
	ctx         context.Context
	cancel      context.CancelFunc
	current     string
	sent        int64
	offline     bool
	stamp       string
	versionRoot place
	buf         []byte
}

func newJob(ctx context.Context, t task) *job {
	work, cancel := context.WithCancel(ctx)
	return &job{report: t.start(ctx), task: t, ctx: work, cancel: cancel,
		stamp: time.Now().UTC().Format(stampLayout), buf: make([]byte, 32<<10)}
}

func (j *job) snapshot() progress {
	return progress{counts: j.counts, Started: j.Started, Current: j.current, Sent: j.sent, Elapsed: time.Now().UnixMilli() - j.Started, Restore: j.Restore, Stopping: j.ctx.Err() != nil}
}

func (j *job) execute() {
	var err error
	if j.Restore {
		err = j.restore()
	} else {
		err = j.backup()
	}
	j.Stopped = j.ctx.Err() != nil
	if err != nil && !errors.Is(err, context.Canceled) {
		j.Message = reason(err)
		if j.Recovery != "" {
			j.record(j.current, j.Message, false)
		} else {
			j.Failed++
		}
	}
	if j.Recovery != "" {
		j.Message = "Check the previous file at the saved path below."
	}
}

func (j *job) failure(rel string, err error) {
	if errors.Is(err, context.Canceled) {
		return
	}
	j.record(rel, reason(err), false)
}

func (j *job) check() error {
	if j.Recovery != "" {
		return errors.New("The previous file needs recovery.")
	}
	return j.ctx.Err()
}

func stable(ctx context.Context, path place, before info) error {
	now, err := path.stat(ctx)
	if err != nil {
		return err
	}
	if !same(now, before) {
		return changed
	}
	return nil
}

func digest(ctx context.Context, p place, i info) ([]byte, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stream, n, err := nodi.Files.Read(ctx, p.Device, p.Path)
	if err != nil {
		return nil, err
	}
	if n != uint64(i.Size) {
		return nil, changed
	}
	hash, err := nodi.Hash(ctx, "sha256", stream)
	if err != nil {
		return nil, err
	}
	return hash, stable(ctx, p, i)
}

// The source clock is independent of the clock used by files.write. If a
// page of the index is missing or stale, recover it from equal content.
func (j *job) unchanged(src, dst place, i, old info, rec record, known bool) (bool, error) {
	if old.Kind != "file" || i.Size != old.Size {
		return false, nil
	}
	if known && rec.TargetTime == old.Time && rec.Size == old.Size {
		return rec.SourceTime == i.Time, nil
	}
	a, err := digest(j.ctx, src, i)
	if err != nil {
		return false, err
	}
	b, err := digest(j.ctx, dst, old)
	if err != nil {
		return false, err
	}
	return bytes.Equal(a, b), stable(j.ctx, src, i)
}

// Never close the writable stream on a failed read. Canceling its context
// aborts the transfer without publishing the partial file.
func (j *job) stream(src, tmp place, i info) error {
	ctx, cancel := context.WithCancel(j.ctx)
	defer cancel()
	in, n, err := nodi.Files.Read(ctx, src.Device, src.Path)
	if err != nil {
		return err
	}
	if n != uint64(i.Size) {
		return changed
	}
	out, err := nodi.Files.Write(ctx, tmp.Device, tmp.Path, false)
	if err != nil {
		return err
	}
	var total int64
	for {
		size, readErr := in.Read(j.buf)
		if size > 0 {
			total += int64(size)
			if total > i.Size {
				return changed
			}
			if _, err = out.Write(j.buf[:size]); err != nil {
				return err
			}
			j.sent += int64(size)
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return readErr
		}
	}
	if total != i.Size {
		return changed
	}
	if err = stable(ctx, src, i); err != nil {
		return err
	}
	return out.Close()
}

// Once the old name moves, Stop must not cancel the install or the rollback.
// Both operations still belong to the timer invocation.
func (j *job) install(tmp, dst, archive place) error {
	if err := j.check(); err != nil {
		return err
	}
	if archive.Path == "" {
		return tmp.rename(j.owner, dst)
	}
	key := j.prefix + "move"
	if err := nodi.Local.Set(j.owner, key, archive.Path); err != nil {
		return err
	}
	defer func() {
		if j.Recovery == "" {
			_ = nodi.Local.Remove(j.owner, key)
		}
	}()
	if err := dst.rename(j.owner, archive); err != nil {
		// A lost reply can mean that the rename already happened.
		if _, check := dst.stat(j.owner); check != nil {
			if rollback := archive.rename(j.owner, dst); rollback != nil {
				j.Recovery = archive.Path
			}
		}
		return err
	}
	if err := tmp.rename(j.owner, dst); err != nil {
		if rollback := archive.rename(j.owner, dst); rollback != nil {
			j.Recovery = archive.Path
		}
		return err
	}
	return nil
}

func (j *job) copyFile(src, dir place, rel, name string, i, old info, index map[string]record) error {
	dst := dir.child(name)
	if old.Kind != "" && old.Kind != "file" {
		return conflict
	}
	if !j.Restore {
		rec, known := index[name]
		match, err := j.unchanged(src, dst, i, old, rec, known)
		if err != nil {
			return err
		}
		if match {
			index[name] = record{i.Size, i.Time, old.Time}
			j.record(rel, "Unchanged", true)
			return nil
		}
	}
	tmp := dir.child(tempPrefix + rand.Text() + ".tmp")
	if err := j.stream(src, tmp, i); err != nil {
		return err
	}
	installed := false
	defer func() {
		if !installed {
			if err := tmp.remove(j.owner); err != nil {
				j.record(tmp.Path, "Could not remove the temporary file.", false)
			}
		}
	}()
	saved, err := tmp.stat(j.ctx)
	if err != nil {
		return err
	}
	if saved.Kind != "file" || saved.Size != i.Size {
		return errors.New("The temporary copy has the wrong size.")
	}
	var archive place
	if old.Kind != "" {
		if j.Restore {
			if !j.task.Restore.Replace {
				return conflict
			}
			archive = dir.child(tempPrefix + rand.Text() + ".old")
		} else {
			archive, err = j.archive(rel)
			if err != nil {
				return err
			}
		}
		check, err := dir.lookup(j.ctx, name)
		if err != nil {
			return err
		}
		if !same(check, old) {
			return conflict
		}
	}
	if err = stable(j.ctx, src, i); err != nil {
		return err
	}
	if err = j.install(tmp, dst, archive); err != nil {
		return err
	}
	installed = true
	if j.Restore && archive.Path != "" {
		if err := archive.remove(j.owner); err != nil {
			j.record(archive.Path, "Restored the file but could not remove the previous copy.", false)
		}
	}
	if old.Kind == "" {
		j.Added++
	} else {
		j.Updated++
	}
	j.Bytes += i.Size
	if !j.Restore {
		index[name] = record{i.Size, i.Time, saved.Time}
	}
	return nil
}

const stampLayout = "20060102T150405.000000000Z"

func validStamp(s string) bool {
	at, err := time.Parse(stampLayout, s)
	return err == nil && at.Format(stampLayout) == s
}

func (j *job) archive(rel string) (place, error) {
	if j.versionRoot.Path == "" {
		base, err := j.task.To.ensureDir(j.ctx, versions)
		if err != nil {
			return place{}, err
		}
		root := base.child(j.stamp)
		if err = root.mkdir(j.ctx); err != nil {
			return place{}, err
		}
		j.versionRoot = root
	}
	dir := j.versionRoot
	parts := strings.Split(rel, "/")
	for _, part := range parts[:len(parts)-1] {
		var err error
		dir, err = dir.ensureDir(j.ctx, part)
		if err != nil {
			return place{}, err
		}
	}
	return dir.child(parts[len(parts)-1]), nil
}
