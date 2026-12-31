package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"strings"
	"time"
)

type httpFailure struct{ code int }

func (e *httpFailure) Error() string {
	switch e.code {
	case 401, 403:
		return "The server denied access."
	case 404, 410:
		return "The file is no longer available."
	default:
		return fmt.Sprintf("The server returned HTTP %d.", e.code)
	}
}

func validator(h http.Header) string {
	tag := h.Get("ETag")
	if strings.HasPrefix(tag, "\"") {
		return tag
	}
	return h.Get("Last-Modified")
}

func (t *transfer) http(ctx context.Context) error {
	for attempt := 0; ; attempt++ {
		err := t.fetch(ctx)
		var response *httpFailure
		temporary := errors.As(err, &response) && (response.code >= 500 || response.code == 408 || response.code == 429)
		if (err != network && !temporary) || attempt == 3 {
			return err
		}
		t.State = "retrying"
		if err := t.progress(t.Done, true); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second << attempt):
		}
		t.State = "active"
	}
}

func (t *transfer) fetch(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var file *os.File
	var offset int64
	if t.Part.Path != "" {
		f, err := t.part()
		if err != nil {
			return err
		}
		file = f
		defer file.Close()
		st, err := file.Stat()
		if err != nil {
			return err
		}
		if t.Validator != "" {
			offset = st.Size()
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.URL, nil)
	if err != nil {
		return invalid
	}
	req.Header.Set("Accept-Encoding", "identity")
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
		req.Header.Set("If-Range", t.Validator)
	}
	timeout := time.AfterFunc(45*time.Second, cancel)
	res, err := http.DefaultClient.Do(req)
	timeout.Stop()
	if err != nil {
		return network
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusPartialContent {
		var start, end, total int64
		_, err = fmt.Sscanf(res.Header.Get("Content-Range"), "bytes %d-%d/%d", &start, &end, &total)
		if err != nil || offset == 0 || start != offset || end < start || end != total-1 || (t.Total > 0 && total != t.Total) ||
			(res.ContentLength >= 0 && res.ContentLength != total-start) || (validator(res.Header) != "" && validator(res.Header) != t.Validator) {
			t.Validator = ""
			return network
		}
		t.Total = total
	} else if res.StatusCode == http.StatusOK {
		offset = 0
		t.Total = res.ContentLength
		t.Validator = validator(res.Header)
	} else if offset > 0 && (res.StatusCode == 416 || res.StatusCode == 412) {
		t.Validator = ""
		return network
	} else {
		return &httpFailure{res.StatusCode}
	}

	if file == nil {
		_, params, _ := mime.ParseMediaType(res.Header.Get("Content-Disposition"))
		if params["filename"] != "" {
			t.Name = cleanName(params["filename"])
		}
		file, err = t.part()
		if err != nil {
			return err
		}
		defer file.Close()
	}
	if offset == 0 {
		if err = file.Truncate(0); err != nil {
			return err
		}
	}
	if _, err = file.Seek(offset, io.SeekStart); err != nil {
		return err
	}
	if err = t.progress(offset, true); err != nil {
		return err
	}
	buf := make([]byte, 32<<10)
	for {
		timeout.Reset(45 * time.Second)
		n, readErr := res.Body.Read(buf)
		timeout.Stop()
		if n > 0 {
			if err = t.queue.down.WaitN(ctx, n); err != nil {
				return network
			}
			if _, err = file.Write(buf[:n]); err != nil {
				return err
			}
			if err = t.progress(t.Done+int64(n), false); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return network
		}
	}
	if t.Total >= 0 && t.Done != t.Total {
		return network
	}
	if err = file.Sync(); err != nil {
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	out, err := publish(t.root, t.Part, t.Name)
	if err != nil {
		return err
	}
	t.Name = out.Path
	t.Total = t.Done
	t.Files = []ownedFile{out}
	t.Part = ownedFile{}
	return nil
}
