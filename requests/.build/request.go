package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

type field struct {
	ID, Name, Value     string
	File, Secret, Local bool
}

type request struct {
	Scope, Env, URL, Method, Body, Mode string
	Vars, Headers, Fields               []field
	Auth                                struct {
		Type, User, Value string
		Local             bool
	}
	Dropped *struct {
		Name string
		Size int64
	}
	Timeout          float64
	Follow, Insecure bool
}

var variable = regexp.MustCompile(`\{\{([^{}]+)\}\}`)
var methodName = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")
var missing = errors.New("Fill in missing variables or credentials for this device.")
var badAddress = errors.New("Enter an HTTP or HTTPS address without embedded credentials.")

type substitution struct {
	values   vault
	private  map[string]bool
	masks    []string
	err      error
	expanded int
}

func (s *substitution) expand(text string, history, query bool) string {
	return variable.ReplaceAllStringFunc(text, func(token string) string {
		name := strings.TrimSpace(token[2 : len(token)-2])
		value, ok := s.values[name]
		if !ok {
			s.err = missing
			return token
		}
		if s.private[name] {
			if history {
				return token
			}
			s.masks = append(s.masks, value)
		}
		s.expanded += len(value)
		if s.expanded > 1<<20 {
			s.err = errors.New("Substituted values exceed 1 MB. Use a file for a large body.")
			return ""
		}
		if query {
			return url.QueryEscape(value)
		}
		return value
	})
}

func (s *substitution) address(text string, history bool) string {
	base, query, ok := strings.Cut(text, "?")
	base = s.expand(base, history, false)
	if ok {
		base += "?" + s.expand(query, history, true)
	}
	return base
}

// Resolve once. A variable value is literal, even if it contains braces.
func (in *request) resolve(ctx context.Context) (string, []string, error) {
	env, err := readVault(ctx, in.Env)
	if err != nil {
		return "", nil, missing
	}
	credentials, err := readVault(ctx, in.Scope)
	if err != nil {
		return "", nil, missing
	}
	s := substitution{values: vault{}, private: map[string]bool{}}
	for _, v := range in.Vars {
		if v.Secret {
			s.private[v.Name] = true
			if value, ok := env[v.ID]; ok {
				s.values[v.Name] = value
			}
		} else {
			s.values[v.Name] = v.Value
		}
	}
	expand := func(text string) string { return s.expand(text, false, false) }
	credential := func(key, value string, local bool) string {
		if local {
			var ok bool
			value, ok = credentials[key]
			if !ok {
				s.err = missing
			}
		}
		value = expand(value)
		s.masks = append(s.masks, value)
		return value
	}
	address := s.address(in.URL, true)
	s.expanded = 0
	in.URL = s.address(in.URL, false)
	for i, h := range in.Headers {
		name := strings.TrimSpace(expand(h.Name))
		in.Headers[i].Name = name
		switch strings.ToLower(name) {
		case "authorization", "proxy-authorization", "cookie":
			in.Headers[i].Value = credential(h.ID, h.Value, h.Local)
		default:
			if h.Local {
				in.Headers[i].Value = credential(h.ID, h.Value, true)
			} else {
				in.Headers[i].Value = expand(h.Value)
			}
		}
	}
	if in.Auth.Type != "none" {
		in.Auth.User = expand(in.Auth.User)
		in.Auth.Value = credential(in.Auth.Type, in.Auth.Value, in.Auth.Local)
	}
	in.Body = expand(in.Body)
	for i, f := range in.Fields {
		in.Fields[i].Name = expand(f.Name)
		in.Fields[i].Value = expand(f.Value)
	}
	return address, s.masks, s.err
}

// Each part uses a fresh section reader on redirect. Upload files never have
// to be read into memory, even when a 307 or 308 repeats the body.
type payload struct {
	parts       []func() io.Reader
	files       []*os.File
	size        int64
	contentType string
}

func (p *payload) close() {
	for _, f := range p.files {
		f.Close()
	}
	p.files = nil
	p.parts = nil
}
func (p *payload) text(text string) {
	p.parts = append(p.parts, func() io.Reader { return strings.NewReader(text) })
	p.size += int64(len(text))
}
func (p *payload) file(name string) error {
	if !filepath.IsAbs(name) {
		home, err := os.UserHomeDir()
		if err != nil {
			return errors.New("Enter the full file path.")
		}
		name = filepath.Join(home, strings.TrimPrefix(filepath.ToSlash(name), "~/"))
	}
	info, err := os.Stat(name)
	if errors.Is(err, os.ErrNotExist) {
		return errors.New("File not found on the sending device.")
	}
	if errors.Is(err, os.ErrPermission) {
		return errors.New("Permission denied reading the file.")
	}
	if err != nil || !info.Mode().IsRegular() {
		return errors.New("Choose a regular file on the sending device.")
	}
	f, err := os.Open(name)
	if err != nil {
		return errors.New("The file could not be opened. Check its permissions.")
	}
	p.addFile(f, info.Size())
	return nil
}

func (p *payload) addFile(f *os.File, size int64) {
	p.files = append(p.files, f)
	p.parts = append(p.parts, func() io.Reader { return io.NewSectionReader(f, 0, size) })
	p.size += size
}

func (p *payload) receive(src io.Reader, size int64) error {
	f, err := temporary()
	if err != nil {
		return errors.New("Could not create a temporary request file.")
	}
	p.addFile(f, size)
	// Leave the stream open. A later read owns the response lifetime.
	if _, err = io.CopyN(f, src, size); err != nil {
		return errors.New("Could not read the dropped file.")
	}
	return nil
}
func (p *payload) open() (io.ReadCloser, error) {
	var parts []io.Reader
	for _, part := range p.parts {
		parts = append(parts, part())
	}
	return io.NopCloser(io.MultiReader(parts...)), nil
}
func (p *payload) build(in request) error {
	switch in.Mode {
	case "none":
	case "json":
		if !json.Valid([]byte(in.Body)) {
			var syntax *json.SyntaxError
			var raw json.RawMessage
			if err := json.Unmarshal([]byte(in.Body), &raw); errors.As(err, &syntax) {
				prefix := in.Body[:max(0, syntax.Offset-1)]
				line := 1 + strings.Count(prefix, "\n")
				column := len(prefix) - strings.LastIndex(prefix, "\n")
				return errors.New(fmt.Sprintf("Invalid JSON after substitution at line %d, column %d.", line, column))
			}
			return errors.New("The substituted body is not valid JSON.")
		}
		p.contentType = "application/json"
		p.text(in.Body)
	case "text":
		p.contentType = "text/plain; charset=utf-8"
		p.text(in.Body)
	case "file":
		p.contentType = "application/octet-stream"
		if in.Dropped == nil {
			return p.file(in.Body)
		}
	case "form":
		p.contentType = "application/x-www-form-urlencoded"
		for i, f := range in.Fields {
			if i > 0 {
				p.text("&")
			}
			p.text(url.QueryEscape(f.Name) + "=" + url.QueryEscape(f.Value))
		}
	case "multipart":
		var buf bytes.Buffer
		w := multipart.NewWriter(&buf)
		p.contentType = w.FormDataContentType()
		for _, f := range in.Fields {
			if strings.ContainsAny(f.Name, "\r\n") || f.File && strings.ContainsAny(f.Value, "\r\n") {
				return errors.New("Invalid multipart field.")
			}
			if f.File {
				if _, err := w.CreateFormFile(f.Name, filepath.Base(f.Value)); err != nil {
					return err
				}
				p.text(buf.String())
				buf.Reset()
				if err := p.file(f.Value); err != nil {
					return err
				}
			} else if err := w.WriteField(f.Name, f.Value); err != nil {
				return err
			}
		}
		if err := w.Close(); err != nil {
			return err
		}
		p.text(buf.String())
	default:
		return errors.New("Choose a request body type.")
	}
	return nil
}

func (p *payload) prepare(ctx context.Context, in request) (*http.Request, error) {
	if !methodName.MatchString(in.Method) {
		return nil, errors.New("Enter a valid HTTP method.")
	}
	req, err := http.NewRequestWithContext(ctx, in.Method, in.URL, nil)
	if err != nil || req.URL.Hostname() == "" || req.URL.User != nil || (req.URL.Scheme != "http" && req.URL.Scheme != "https") {
		return nil, badAddress
	}
	if err = p.build(in); err != nil {
		return nil, err
	}
	if p.size > 0 {
		req.GetBody = p.open
		req.Body, _ = p.open()
		req.ContentLength = p.size
	}
	for _, h := range in.Headers {
		if !methodName.MatchString(h.Name) || strings.ContainsAny(h.Value, "\r\n\x00") {
			return nil, errors.New("Check header names and values.")
		}
		if strings.EqualFold(h.Name, "host") {
			req.Host = h.Value
		} else {
			req.Header.Add(h.Name, h.Value)
		}
	}
	if p.contentType != "" && (req.Header.Get("Content-Type") == "" || in.Mode == "multipart") {
		req.Header.Set("Content-Type", p.contentType)
	}
	switch in.Auth.Type {
	case "bearer":
		req.Header.Set("Authorization", "Bearer "+in.Auth.Value)
	case "basic":
		req.SetBasicAuth(in.Auth.User, in.Auth.Value)
	case "none":
	default:
		return nil, errors.New("Choose an authentication method.")
	}
	return req, nil
}
