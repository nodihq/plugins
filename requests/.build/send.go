package main

import (
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/nodihq/sdk"
)

const previewLimit = 5 << 20
const fileLimit = 1 << 30

var tooManyRedirects = errors.New("Too many redirects.")

func failure(err error) string {
	var dns *net.DNSError
	var cert *tls.CertificateVerificationError
	var hostname x509.HostnameError
	var authority x509.UnknownAuthorityError
	var invalidCert x509.CertificateInvalidError
	var network net.Error
	var op *net.OpError
	switch {
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &network) && network.Timeout():
		return "The request timed out."
	case errors.Is(err, context.Canceled):
		return "Request canceled."
	case errors.As(err, &dns):
		return "DNS could not resolve the host name."
	case errors.As(err, &hostname):
		return "TLS certificate does not match the host name."
	case errors.As(err, &authority):
		return "TLS certificate was signed by an unknown authority."
	case errors.As(err, &invalidCert):
		if invalidCert.Reason == x509.Expired {
			return "TLS certificate has expired or is not valid yet."
		}
		if invalidCert.Reason == x509.IncompatibleUsage {
			return "TLS certificate is not valid for server authentication."
		}
		return "TLS certificate chain is invalid."
	case errors.As(err, &cert):
		return "TLS certificate verification failed."
	case errors.Is(err, tooManyRedirects):
		return tooManyRedirects.Error()
	case errors.Is(err, badAddress):
		return "The redirect address is invalid."
	case errors.As(err, &op) && op.Op == "dial":
		return "Could not connect to the host. Check the address and port."
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, syscall.ECONNRESET), errors.Is(err, syscall.EPIPE):
		return "The server closed the connection unexpectedly."
	case strings.Contains(err.Error(), "tls:"):
		return "Could not establish a TLS connection."
	default:
		return "The HTTP exchange failed. Check the request and the server."
	}
}

// Mask private values only in the redirect trail. Response headers and
// body belong to the server and must be displayed without substitutions.
func scrubber(secrets []string) *strings.Replacer {
	seen := map[string]bool{}
	var keys []string
	for _, value := range secrets {
		if value == "" {
			continue
		}
		escaped, _ := json.Marshal(value)
		for _, s := range []string{value, url.QueryEscape(value), url.PathEscape(value), string(escaped[1 : len(escaped)-1])} {
			if !seen[s] {
				seen[s] = true
				keys = append(keys, s)
			}
		}
	}
	sort.Slice(keys, func(i, j int) bool { return len(keys[i]) > len(keys[j]) })
	var pairs []string
	for _, k := range keys {
		pairs = append(pairs, k, strings.Repeat("*", len(k)))
	}
	return strings.NewReplacer(pairs...)
}

func send(ctx context.Context, raw json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
	var in request
	if !call.TwoWay || json.Unmarshal(raw, &in) != nil || in.Timeout <= 0 || in.Timeout > float64((1<<63-1)/time.Second) {
		return nil, invalid
	}
	enc := json.NewEncoder(call.Write)
	enc.SetEscapeHTML(false)
	fail := func(reason string) (json.RawMessage, error) { return nil, enc.Encode(map[string]any{"error": reason}) }
	var body payload
	defer body.close()
	if in.Dropped != nil {
		if in.Mode != "file" || in.Dropped.Size < 0 || in.Dropped.Name == "" {
			return nil, invalid
		}
		if err := body.receive(call.Read, in.Dropped.Size); err != nil {
			return fail(err.Error())
		}
	}
	address, masks, err := in.resolve(ctx)
	if err != nil {
		return fail(err.Error())
	}
	req, err := body.prepare(ctx, in)
	if err != nil {
		return fail(err.Error())
	}
	for _, key := range []string{"Authorization", "Proxy-Authorization", "Cookie"} {
		for _, value := range req.Header.Values(key) {
			masks = append(masks, value)
			if key != "Cookie" {
				if _, token, ok := strings.Cut(value, " "); ok {
					masks = append(masks, token)
				}
			}
		}
	}
	clean := scrubber(masks)
	transport := &http.Transport{
		Proxy: nil, ForceAttemptHTTP2: true,
		DisableCompression: true,
		TLSClientConfig:    &tls.Config{InsecureSkipVerify: in.Insecure},
	}
	defer transport.CloseIdleConnections()
	redirects := []string{}
	crossed := false
	client := http.Client{Transport: transport}
	client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		if !in.Follow {
			return http.ErrUseLastResponse
		}
		if len(via) >= 10 {
			return tooManyRedirects
		}
		if next.URL.User != nil || (next.URL.Scheme != "http" && next.URL.Scheme != "https") {
			return badAddress
		}
		prev := via[len(via)-1].URL
		if !strings.EqualFold(next.URL.Host, prev.Host) || next.URL.Scheme != prev.Scheme {
			crossed = true
		}
		// Go can reapply original headers on later hops, including subdomains.
		if crossed {
			for _, key := range []string{"Authorization", "Proxy-Authorization", "Cookie", "Cookie2", "Referer"} {
				next.Header.Del(key)
			}
		}
		redirects = append(redirects, clean.Replace(next.URL.String()))
		return nil
	}
	// A client timeout would also stop a long download. Stop the timer
	// at the final response headers while keeping user cancellation live.
	network, cancel := context.WithCancel(ctx)
	defer cancel()
	started := time.Now()
	timer := time.AfterFunc(time.Duration(in.Timeout*float64(time.Second)), cancel)
	res, err := client.Do(req.WithContext(network))
	if !timer.Stop() {
		if res != nil {
			res.Body.Close()
		}
		err = context.DeadlineExceeded
	}
	if err != nil {
		_ = remember(ctx, started, &in, address, 0, time.Since(started).Milliseconds())
		return fail(failure(err))
	}
	defer res.Body.Close()
	decode := res.Body != http.NoBody && res.ContentLength != 0 && res.Request.Method != http.MethodHead &&
		strings.EqualFold(strings.TrimSpace(res.Header.Get("Content-Encoding")), "gzip")
	if err = enc.Encode(map[string]any{
		"status": res.StatusCode, "protocol": res.Proto, "headers": res.Header,
		"redirects": redirects, "contentType": res.Header.Get("Content-Type"), "gzip": decode,
	}); err != nil {
		return nil, err
	}
	f, err := temporary()
	if err != nil {
		return fail("Could not create a temporary response file.")
	}
	defer f.Close()
	wire := &countingReader{src: res.Body}
	size, reason := receive(f, wire, decode, enc)
	res.Body.Close()
	cancel()
	body.close()
	transport.CloseIdleConnections()
	elapsed := time.Since(started).Milliseconds()
	historyErr := remember(ctx, started, &in, address, res.StatusCode, elapsed)
	if reason != "" {
		return fail(reason)
	}
	data, err := io.ReadAll(io.NewSectionReader(f, 0, min(size, previewLimit)))
	if err != nil {
		return fail("Could not read the response file.")
	}
	for len(data) > 0 {
		n := min(len(data), 24<<10)
		if err = enc.Encode(map[string][]byte{"chunk": data[:n]}); err != nil {
			return nil, err
		}
		data = data[n:]
	}
	id := rand.Text()
	responses.Store(id, responseFile{call.Caller.Device, f, size})
	defer responses.Delete(id)
	if err = enc.Encode(map[string]any{"id": id, "size": size, "transferred": wire.total, "ms": elapsed, "historyError": historyErr != nil}); err != nil {
		return nil, err
	}
	// The window owns the descriptor through this stream. Closing the call on
	// replacement, tab close or page unload releases it without another action.
	var end [1]byte
	_, _ = call.Read.Read(end[:])
	return nil, nil
}

type countingReader struct {
	src   io.Reader
	total int64
}

func (r *countingReader) Read(buf []byte) (int, error) {
	n, err := r.src.Read(buf)
	r.total += int64(n)
	return n, err
}

func receive(f *os.File, wire *countingReader, decode bool, enc *json.Encoder) (int64, string) {
	var src io.Reader = wire
	if decode {
		reader, err := gzip.NewReader(wire)
		if err != nil {
			return 0, "Could not read the gzip response header."
		}
		defer reader.Close()
		src = reader
	}
	var size int64
	var last time.Time
	buf := make([]byte, 64<<10)
	for {
		n, err := src.Read(buf)
		if n > 0 {
			size += int64(n)
			if size > fileLimit {
				return size, "Response exceeds 1 GB. The partial file was removed."
			}
			if _, e := f.Write(buf[:n]); e != nil {
				return size, "Could not write the response. Check free space on the device."
			}
			if time.Since(last) >= 100*time.Millisecond {
				if e := enc.Encode(map[string]int64{"size": size, "transferred": wire.total}); e != nil {
					return size, "Request canceled."
				}
				last = time.Now()
			}
		}
		if err == io.EOF {
			return size, ""
		}
		if err != nil {
			if errors.Is(err, gzip.ErrChecksum) || errors.Is(err, gzip.ErrHeader) {
				return size, "The gzip response is damaged."
			}
			return size, failure(err)
		}
	}
}
