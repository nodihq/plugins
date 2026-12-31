package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"

	"github.com/nodihq/sdk"
)

const defaultTemplate = `{"title":"{{title}}","text":"{{text}}","url":"{{url}}"}`

func validURL(address string) bool {
	u, err := url.Parse(address)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" ||
		strings.Contains(address, "\\") || strings.IndexFunc(address, unicode.IsSpace) >= 0 {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		return err == nil && n > 0 && n <= 65535
	}
	return true
}

func (c *channel) prepareBark(old channel) error {
	c.Server = strings.TrimRight(strings.TrimSpace(c.Server), "/")
	if c.Server == "" {
		c.Server = "https://api.day.app"
	}
	u, err := url.Parse(c.Server)
	if err != nil || !validURL(c.Server) || u.User != nil || strings.ContainsAny(c.Server, "?#") {
		return invalid("Enter a Bark server address without credentials, a query or a fragment.")
	}
	c.Key = strings.TrimSpace(c.Key)
	if c.Key == "" {
		c.Key = old.Key
	}
	if c.Key == "" {
		return invalid("Enter a Bark device key.")
	}
	return nil
}

var headerName = regexp.MustCompile("^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$")

func (c *channel) prepareWebhook(old channel) error {
	c.Address = strings.TrimSpace(c.Address)
	if c.Address == "" {
		c.Address = old.Address
	}
	if !validURL(c.Address) {
		return invalid("Enter an HTTP or HTTPS webhook address.")
	}
	switch c.Method {
	case "GET":
		c.Template = ""
	case "POST", "PUT":
		if c.Template == "" {
			c.Template = defaultTemplate
		}
		// A valid JSON document can only contain the literal tokens inside strings.
		sample := message{Title: `"`, Text: "\n", URL: "https://example.org"}
		renderer, _ := substitutions(c.Template, sample)
		if !json.Valid([]byte(c.Template)) || !json.Valid([]byte(renderer.Replace(c.Template))) {
			return invalid("Enter valid JSON with placeholders inside quoted strings.")
		}
	default:
		return invalid("Choose POST, PUT or GET.")
	}
	headers := make(map[string]string)
	for name, value := range c.Headers {
		name = http.CanonicalHeaderKey(strings.TrimSpace(name))
		if !headerName.MatchString(name) {
			return invalid("Enter a valid header name.")
		}
		if _, exists := headers[name]; exists {
			return invalid("Use each header name only once.")
		}
		if value == "" {
			value = old.Headers[name]
		}
		if value == "" || strings.IndexFunc(value, func(r rune) bool {
			return r < 32 && r != '\t' || r == 127
		}) >= 0 {
			return invalid("Enter a single-line value for each header.")
		}
		headers[name] = value
	}
	c.Headers = headers
	return nil
}

func substitutions(template string, msg message) (*strings.Replacer, int64) {
	escape := func(s string) string {
		data, _ := json.Marshal(s)
		return string(data[1 : len(data)-1])
	}
	pairs := []string{"{{title}}", escape(msg.Title), "{{text}}", escape(msg.Text), "{{url}}", escape(msg.URL)}
	length := int64(len(template))
	for i := 0; i < len(pairs); i += 2 {
		length += int64(strings.Count(template, pairs[i])) * int64(len(pairs[i+1])-len(pairs[i]))
	}
	// One pass keeps placeholder text in a notification literal.
	return strings.NewReplacer(pairs...), length
}

// Stream repeated substitutions so a large template cannot multiply a message
// into a large allocation. The same body can be opened for a same-origin 307.
func setWebhookBody(req *http.Request, template string, msg message) {
	replacer, length := substitutions(template, msg)
	req.ContentLength = length
	req.GetBody = func() (io.ReadCloser, error) {
		r, w := io.Pipe()
		go func() {
			_, err := replacer.WriteString(w, template)
			w.CloseWithError(err)
		}()
		return r, nil
	}
	req.Body, _ = req.GetBody()
}

var client = &http.Client{
	Transport: &http.Transport{DisableKeepAlives: true},
	CheckRedirect: func(next *http.Request, via []*http.Request) error {
		first := via[0].URL
		if len(via) >= 10 || next.URL.Scheme != first.Scheme || !strings.EqualFold(next.URL.Host, first.Host) {
			return http.ErrUseLastResponse
		}
		return nil
	},
}

func connectionError(err error) *nodi.Error {
	var cert *tls.CertificateVerificationError
	if errors.As(err, &cert) {
		return failed("Could not verify the server certificate.")
	}
	return unavailable()
}

func (c channel) http(ctx context.Context, msg message) *nodi.Error {
	method, address := c.Method, c.Address
	var body io.Reader
	if c.Type == "bark" {
		method, address = "POST", c.Server+"/push"
		data, _ := json.Marshal(map[string]string{
			"device_key": c.Key, "title": msg.Title, "body": msg.Text, "url": msg.URL,
		})
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, address, body)
	if err != nil {
		return failed("Check the notification server address.")
	}
	if method != "GET" {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.Type == "webhook" {
		for key, value := range c.Headers {
			req.Header.Set(key, value)
		}
		if method != "GET" {
			setWebhookBody(req, c.Template, msg)
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return connectionError(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return failed(fmt.Sprintf("The server answered %d.", resp.StatusCode))
	}
	if c.Type == "bark" {
		var result struct{ Code int }
		err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&result)
		if ctx.Err() != nil {
			return unavailable()
		}
		if err == nil && result.Code != 200 {
			return failed("The Bark server rejected the notification.")
		}
	}
	return nil
}
