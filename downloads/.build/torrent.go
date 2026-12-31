package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
	"github.com/nodihq/sdk"
)

var badTorrent = errors.New("This torrent is invalid or contains unsafe paths.")
var peerFailure = errors.New("Could not connect to peers.")

type choice struct {
	Path  string `json:"path"`
	Size  int64  `json:"size"`
	Index int    `json:"-"`
}

type preview struct {
	Name   string   `json:"name"`
	Ticket string   `json:"ticket"`
	Files  []choice `json:"files"`
	caller nodi.Caller
	data   []byte
}

func component(s string) bool {
	return s != "" && s != "." && s != ".." && !strings.ContainsAny(s, "/\\:\x00")
}

// Treat every path as a sequence of names. Never materialize torrent symlinks.
func choices(info *metainfo.Info) ([]choice, error) {
	if !component(info.BestName()) || info.PieceLength <= 0 || strings.Contains(info.Attr, "l") {
		return nil, badTorrent
	}
	if !info.HasV2() && (len(info.Pieces)%20 != 0 || int64(info.NumPieces()) != (info.TotalLength()+info.PieceLength-1)/info.PieceLength) {
		return nil, badTorrent
	}
	var list []choice
	for index, fi := range info.UpvertedFiles() {
		if fi.Length < 0 || fi.TorrentOffset < 0 || fi.Length > math.MaxInt64-fi.TorrentOffset-info.PieceLength ||
			strings.Contains(fi.Attr, "l") || len(fi.SymlinkPath) != 0 {
			return nil, badTorrent
		}
		if strings.Contains(fi.Attr, "p") {
			continue
		}
		names := []string{cleanName(info.BestName())}
		for _, s := range fi.BestPath() {
			if !component(s) {
				return nil, badTorrent
			}
			names = append(names, cleanName(s))
		}
		name := filepath.Join(names...)
		if !filepath.IsLocal(name) {
			return nil, badTorrent
		}
		list = append(list, choice{Path: name, Size: fi.Length, Index: index})
	}
	if len(list) == 0 {
		return nil, badTorrent
	}
	return list, nil
}

func (m *queue) preview(data []byte, c nodi.Invocation) (json.RawMessage, error) {
	mi, err := metainfo.Load(bytes.NewReader(data))
	if err != nil {
		return nil, invalid
	}
	info, err := mi.UnmarshalInfo()
	if err != nil {
		return nil, invalid
	}
	files, err := choices(&info)
	if err != nil {
		return nil, invalid
	}
	p := &preview{Name: cleanName(info.BestName()), Ticket: rand.Text(), Files: files, data: data, caller: c.Caller}
	m.Lock()
	m.previews[p.Ticket] = p
	m.Unlock()
	time.AfterFunc(30*time.Minute, func() {
		m.Lock()
		delete(m.previews, p.Ticket)
		m.Unlock()
	})
	return nil, json.NewEncoder(c.Write).Encode(p)
}

func (m *queue) inspect(ctx context.Context, raw json.RawMessage, c nodi.Invocation) (json.RawMessage, error) {
	var src struct{ Device, Path string }
	if json.Unmarshal(raw, &src) != nil {
		return nil, invalid
	}
	var reader io.Reader = c.Read
	if src.Path != "" {
		if src.Device == "" || !strings.EqualFold(filepath.Ext(src.Path), ".torrent") {
			return nil, invalid
		}
		file, _, err := nodi.Files.Read(ctx, src.Device, src.Path)
		var failure *nodi.Error
		if errors.As(err, &failure) && failure.Code == nodi.CodeSystemAccessOff {
			return nil, json.NewEncoder(c.Write).Encode(map[string]string{"error": failure.Code})
		}
		if err != nil {
			return nil, err
		}
		reader = file
	}
	// The SDK local database holds at most 256 MiB, including base64 overhead.
	const maxMeta = 192 << 20
	data, err := io.ReadAll(io.LimitReader(reader, maxMeta+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxMeta {
		return nil, &nodi.Error{Code: nodi.CodeTooLarge, Message: "The torrent is too large."}
	}
	return m.preview(data, c)
}

func (m *queue) client(store *pieceStore) (*torrent.Client, error) {
	cfg := torrent.NewDefaultClientConfig()
	cfg.DefaultStorage = store
	cfg.ListenPort = 0
	cfg.NoDefaultPortForwarding = true
	cfg.UploadRateLimiter = m.up
	cfg.DownloadRateLimiter = m.down
	cfg.Seed = false
	cfg.Slogger = slog.New(slog.DiscardHandler)
	cl, err := torrent.NewClient(cfg)
	if err != nil {
		return nil, peerFailure
	}
	return cl, nil
}

func (m *queue) resolve(ctx context.Context, raw json.RawMessage, c nodi.Invocation) (json.RawMessage, error) {
	var src struct{ Link string }
	if json.Unmarshal(raw, &src) != nil || !strings.HasPrefix(strings.ToLower(src.Link), "magnet:") {
		return nil, invalid
	}
	spec, err := torrent.TorrentSpecFromMagnetUri(src.Link)
	if err != nil || (spec.InfoHash.IsZero() && !spec.InfoHashV2.Ok) {
		return nil, invalid
	}
	spec.DisallowDataDownload = true
	spec.DisallowDataUpload = true
	spec.DisableInitialPieceCheck = true
	cl, err := m.client(&pieceStore{})
	if err != nil {
		return nil, err
	}
	defer cl.Close()
	tor, _, err := cl.AddTorrentSpec(spec)
	if err != nil {
		return nil, invalid
	}
	tor.DisallowDataDownload()
	tor.DisallowDataUpload()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(2 * time.Minute):
		return nil, &nodi.Error{Code: nodi.CodeTimeout, Message: "No peers sent the file list."}
	case <-tor.GotInfo():
	}
	mi := tor.Metainfo()
	var data bytes.Buffer
	if err := mi.Write(&data); err != nil {
		return nil, invalid
	}
	return m.preview(data.Bytes(), c)
}

// Store large metainfo in chunks below the SDK's 1 MiB JSON value limit.
func (j *job) metaKey(i int) string { return fmt.Sprintf("meta-%s-%d", j.ID, i) }

func (j *job) storeMeta(ctx context.Context, data []byte) error {
	for len(data) > 0 {
		n := min(len(data), 512<<10)
		if err := nodi.Local.Set(ctx, j.metaKey(j.Chunks), data[:n]); err != nil {
			return err
		}
		j.Chunks++
		data = data[n:]
	}
	return nil
}

func (j *job) loadMeta(ctx context.Context) (*metainfo.MetaInfo, error) {
	var data []byte
	for i := 0; i < j.Chunks; i++ {
		raw, err := nodi.Local.Get(ctx, j.metaKey(i))
		if err != nil {
			return nil, err
		}
		var part []byte
		if json.Unmarshal(raw, &part) != nil {
			return nil, storageFailure
		}
		data = append(data, part...)
	}
	return metainfo.Load(bytes.NewReader(data))
}

func (j *job) forget(ctx context.Context) error {
	if err := nodi.Local.Remove(ctx, "job-"+j.ID); err != nil {
		return err
	}
	for i := 0; i < j.Chunks; i++ {
		nodi.Local.Remove(ctx, j.metaKey(i))
	}
	return nil
}

// Only pieces overlapping a selected file get space in the staging file.
// Boundary bytes stay private until verification, and are never exported.
type pieceStore struct {
	pieces map[int]*piece
	empty  piece
}

type piece struct {
	file   *os.File
	offset int64
	state  atomic.Int32 // 0 recheck on resume, 1 missing, 2 verified
}

func (s *pieceStore) OpenTorrent(_ context.Context, _ *metainfo.Info, _ metainfo.Hash) (storage.TorrentImpl, error) {
	return storage.TorrentImpl{
		Piece: func(p metainfo.Piece) storage.PieceImpl {
			if slot := s.pieces[p.Index()]; slot != nil {
				return slot
			}
			return &s.empty
		},
		Close: func() error { return nil },
	}, nil
}

func (p *piece) ReadAt(b []byte, off int64) (int, error) {
	if p.file == nil {
		return 0, io.EOF
	}
	return p.file.ReadAt(b, p.offset+off)
}

func (p *piece) WriteAt(b []byte, off int64) (int, error) {
	if p.file == nil {
		return 0, os.ErrPermission
	}
	return p.file.WriteAt(b, p.offset+off)
}

func (p *piece) Completion() storage.Completion {
	state := p.state.Load()
	return storage.Completion{Ok: p.file == nil || state != 0, Complete: state == 2}
}

func (p *piece) MarkComplete() error {
	p.state.Store(2)
	return nil
}

func (p *piece) MarkNotComplete() error {
	p.state.Store(1)
	return nil
}

func (t *transfer) torrent(ctx context.Context) error {
	mi, err := t.loadMeta(ctx)
	if err != nil {
		return err
	}
	info, err := mi.UnmarshalInfo()
	if err != nil {
		return badTorrent
	}
	list, err := choices(&info)
	if err != nil {
		return err
	}
	spec, err := torrent.TorrentSpecFromMetaInfoErr(mi)
	if err != nil {
		return badTorrent
	}
	names := make(map[int]string)
	for _, v := range list {
		names[v.Index] = v.Path
	}
	files := info.UpvertedFiles()
	f, err := t.part()
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	store := &pieceStore{pieces: make(map[int]*piece)}
	var next int64
	for _, index := range t.Selected {
		if names[index] == "" {
			return badTorrent
		}
		fi := files[index]
		if fi.Length == 0 {
			continue
		}
		for i := fi.BeginPieceIndex(info.PieceLength); i < fi.EndPieceIndex(info.PieceLength); i++ {
			if store.pieces[i] != nil {
				continue
			}
			p := &piece{file: f, offset: next}
			if next >= st.Size() {
				p.state.Store(1)
			}
			store.pieces[i] = p
			next += info.PieceLength
		}
	}
	if err = t.receive(ctx, store, spec); err != nil {
		return err
	}
	t.State = "saving"
	if err = t.progress(t.Total, true); err != nil {
		return err
	}
	// The peer client has closed. Export only the requested ranges of verified pieces.
	for n, index := range t.Selected {
		if err = ctx.Err(); err != nil {
			return err
		}
		if n < len(t.Files) {
			continue
		}
		fi := files[index]
		var offset int64
		if fi.Length > 0 {
			offset = store.pieces[fi.BeginPieceIndex(info.PieceLength)].offset + fi.TorrentOffset%info.PieceLength
		}
		if err = t.export(ctx, names[index], io.NewSectionReader(f, offset, fi.Length), fi.Length); err != nil {
			return err
		}
	}
	if err = f.Close(); err != nil {
		return err
	}
	if err = t.Part.remove(t.root); err != nil {
		return err
	}
	t.Part = ownedFile{}
	return nil
}

func (t *transfer) receive(ctx context.Context, s *pieceStore, spec *torrent.TorrentSpec) error {
	cl, err := t.queue.client(s)
	if err != nil {
		return err
	}
	defer cl.Close()
	tor, _, err := cl.AddTorrentSpec(spec)
	if err != nil {
		return badTorrent
	}
	failed := make(chan error, 1)
	tor.SetOnWriteChunkError(func(err error) {
		select {
		case failed <- err:
		default:
		}
	})
	files := tor.Files()
	for _, i := range t.Selected {
		files[i].Download()
	}
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-failed:
			return err
		case <-ticker.C:
			var done int64
			for _, i := range t.Selected {
				done += files[i].BytesCompleted()
			}
			if err := t.progress(done, false); err != nil {
				return err
			}
			if done == t.Total {
				verified := true
				for _, p := range s.pieces {
					if p.state.Load() != 2 {
						verified = false
						break
					}
				}
				if verified {
					tor.DisallowDataUpload()
					return nil
				}
			}
		}
	}
}

func (t *transfer) export(ctx context.Context, name string, src io.Reader, length int64) error {
	if dir := filepath.Dir(name); dir != "." {
		if err := t.root.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}
	tmp, f, err := create(t.root, "."+rand.Text()+".part")
	if err != nil {
		return err
	}
	defer func() { f.Close(); tmp.remove(t.root) }()
	for length > 0 {
		if err = ctx.Err(); err != nil {
			return err
		}
		n, err := io.CopyN(f, src, min(length, 1<<20))
		if err != nil {
			return err
		}
		length -= n
	}
	if err = f.Sync(); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	out, err := publish(t.root, tmp, name)
	if err != nil {
		return err
	}
	t.Files = append(t.Files, out)
	return t.save(context.Background())
}
