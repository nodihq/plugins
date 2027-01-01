package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/nodihq/sdk"
)

const (
	maxSearchFile = 2 << 20
	maxResults    = 1000
)

type entry struct {
	Name json.RawMessage
	Kind string
	Size int64
}

type result struct {
	Path   string `json:"path"`
	Line   int    `json:"line"`
	Column int    `json:"column"`
	End    int    `json:"end"`
	Text   string `json:"text"`
}

type searcher struct {
	out     *json.Encoder
	pattern *regexp.Regexp
	count   int
	skipped int
	buffer  []byte
}

func search(ctx context.Context, req request, call nodi.Invocation) error {
	query := req.Query
	if !req.Regex {
		query = regexp.QuoteMeta(query)
	}
	if !req.Sensitive {
		query = "(?i)" + query
	}
	re, err := regexp.Compile(query)
	if err != nil {
		return &nodi.Error{Code: nodi.CodeInvalidInput, Message: "Invalid regular expression."}
	}
	s := searcher{pattern: re, out: json.NewEncoder(call.Write)}
	sep := "/"
	if !strings.HasPrefix(req.Path, "/") {
		sep = "\\"
	}
	// A stack of page cursors avoids retaining complete directory listings.
	type cursor struct {
		Path  string          `json:"path"`
		After json.RawMessage `json:"after,omitempty"`
	}
	stack := []cursor{{Path: req.Path}}
	for len(stack) > 0 {
		dir := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		var page struct {
			Entries []entry
			More    bool
		}
		if err := files(ctx, req.Device, "list", dir, &page); err != nil {
			if dir.Path == req.Path || !skippable(err) {
				return err
			}
			s.skipped++
			continue
		}
		if page.More && len(page.Entries) > 0 {
			stack = append(stack, cursor{dir.Path, page.Entries[len(page.Entries)-1].Name})
		}
		for _, item := range page.Entries {
			var name string
			if json.Unmarshal(item.Name, &name) != nil || name == "" || name == "." || name == ".." ||
				strings.ContainsAny(name, "/\\\x00") {
				continue
			}
			path := strings.TrimSuffix(dir.Path, sep) + sep + name
			switch item.Kind {
			case "dir":
				if name == ".git" || name == "node_modules" {
					continue
				}
				stack = append(stack, cursor{Path: path})
			case "file":
				if item.Size > maxSearchFile {
					continue
				}
				data, err := s.load(ctx, req.Device, path)
				if err != nil {
					if !skippable(err) {
						return err
					}
					s.skipped++
					continue
				}
				if data == nil || bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
					continue
				}
				if err := s.lines(path, bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))); err != nil {
					return err
				}
				if s.count == maxResults {
					return s.out.Encode(map[string]bool{"limited": true})
				}
			}
		}
	}
	return s.out.Encode(map[string]int{"skipped": s.skipped})
}

func skippable(err error) bool {
	var failure *nodi.Error
	return errors.As(err, &failure) && (failure.Code == nodi.CodeNotFound || failure.Code == nodi.CodeFailed || failure.Code == nodi.CodeInvalidInput)
}

func (s *searcher) load(ctx context.Context, device, path string) ([]byte, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	file, size, err := nodi.Files.Read(ctx, device, path)
	if err != nil || size > maxSearchFile {
		return nil, err
	}
	// Reuse space between files. Validate the whole file before emitting hits.
	if s.buffer == nil {
		s.buffer = make([]byte, maxSearchFile+1)
	}
	n, err := io.ReadFull(file, s.buffer)
	if err == io.EOF || err == io.ErrUnexpectedEOF {
		return s.buffer[:n], nil
	}
	return nil, err
}

// Monaco columns count UTF-16 units, while regexp returns byte offsets.
func units(b []byte) int {
	n := 0
	for len(b) > 0 {
		r, size := utf8.DecodeRune(b)
		n += utf16.RuneLen(r)
		b = b[size:]
	}
	return n
}

func (s *searcher) lines(path string, data []byte) error {
	for number := 1; len(data) > 0; number++ {
		i := bytes.IndexAny(data, "\r\n")
		if i < 0 {
			i = len(data)
		}
		line := data[:i]
		if hit := s.pattern.FindIndex(line); hit != nil {
			col := 1 + units(line[:hit[0]])
			start, end := max(0, hit[0]-64), min(i, hit[0]+192)
			for start > 0 && !utf8.RuneStart(line[start]) {
				start--
			}
			for end < i && !utf8.RuneStart(line[end]) {
				end++
			}
			row := result{path, number, col, col + units(line[hit[0]:hit[1]]), string(line[start:end])}
			if err := s.out.Encode(row); err != nil {
				return err
			}
			s.count++
			if s.count == maxResults {
				break
			}
		}
		if i == len(data) {
			break
		}
		data = data[i:]
		if bytes.HasPrefix(data, []byte("\r\n")) {
			data = data[2:]
		} else {
			data = data[1:]
		}
	}
	return nil
}
