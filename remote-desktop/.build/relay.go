package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/nodihq/sdk"
)

const (
	defaultDialTimeout = 15 * time.Second
	tcpKeepAlive       = 30 * time.Second
	copyChunkSize      = 32 << 10
	maxHostLength      = 255
)

type connectRequest struct {
	Host string `json:"host"`
	Port int    `json:"port"`
}

func parseConnectRequest(raw json.RawMessage) (connectRequest, error) {
	var req connectRequest
	if err := decodeInput(raw, &req); err != nil {
		return req, err
	}
	return req, req.validate()
}

func decodeInput(raw json.RawMessage, out any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(out); err != nil {
		return &nodi.Error{Code: nodi.CodeInvalidInput, Message: "invalid connection request"}
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return &nodi.Error{Code: nodi.CodeInvalidInput, Message: "invalid connection request"}
	}
	return nil
}

func (r connectRequest) validate() error {
	if err := validateHost(r.Host); err != nil {
		return err
	}
	if r.Port < 1 || r.Port > 65535 {
		return &nodi.Error{Code: nodi.CodeInvalidInput, Message: "port must be between 1 and 65535"}
	}
	return nil
}

func validateHost(host string) error {
	if host == "" || len(host) > maxHostLength {
		return &nodi.Error{Code: nodi.CodeInvalidInput, Message: "invalid host"}
	}
	if strings.TrimSpace(host) != host {
		return &nodi.Error{Code: nodi.CodeInvalidInput, Message: "invalid host"}
	}
	for _, r := range host {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return &nodi.Error{Code: nodi.CodeInvalidInput, Message: "invalid host"}
		}
	}
	return nil
}

func handleConnect(ctx context.Context, input json.RawMessage, in nodi.Invocation) (json.RawMessage, error) {
	if !in.TwoWay {
		return nil, &nodi.Error{Code: nodi.CodeBadRequest, Message: "two-way call required"}
	}
	req, err := parseConnectRequest(input)
	if err != nil {
		return nil, err
	}
	conn, err := dialTCP(ctx, req.Host, req.Port)
	if err != nil {
		return nil, classifyDialError(ctx, err)
	}
	if tc, ok := conn.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
	}
	if err := in.Start(nil); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return nil, relay(ctx, conn, in.Read, in.Write)
}

func dialTCP(ctx context.Context, host string, port int) (net.Conn, error) {
	dialer := &net.Dialer{
		Timeout:   defaultDialTimeout,
		KeepAlive: tcpKeepAlive,
	}
	return dialer.DialContext(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port)))
}

func classifyDialError(ctx context.Context, err error) error {
	if errors.Is(err, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
		return &nodi.Error{Code: nodi.CodeCanceled, Message: "connection canceled"}
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return &nodi.Error{Code: nodi.CodeTimeout, Message: "connection timed out"}
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return &nodi.Error{Code: nodi.CodeTimeout, Message: "connection timed out"}
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		if dnsErr.IsTimeout {
			return &nodi.Error{Code: nodi.CodeTimeout, Message: "host lookup timed out"}
		}
		return &nodi.Error{Code: nodi.CodeNotFound, Message: "host not found"}
	}
	if isConnRefused(err) {
		return &nodi.Error{Code: nodi.CodeUnavailable, Message: "connection refused"}
	}
	if isHostUnreachable(err) {
		return &nodi.Error{Code: nodi.CodeUnavailable, Message: "host unreachable"}
	}
	return &nodi.Error{Code: nodi.CodeUnavailable, Message: "could not connect"}
}

// relay forwards bytes in both directions between conn and the Nodi stream
// using bounded buffers. Backpressure flows directly from streamWrite.Write
// (which blocks when the Nodi stream credit window is full) back to conn.Read,
// and from conn.Write back to streamRead.Read.
func relay(ctx context.Context, conn net.Conn, streamRead io.Reader, streamWrite io.Writer) error {
	var closeOnce sync.Once
	closeConn := func() {
		closeOnce.Do(func() {
			_ = conn.Close()
		})
	}
	defer closeConn()

	done := make(chan struct{})
	ctxDone := make(chan struct{})
	go func() {
		defer close(ctxDone)
		select {
		case <-ctx.Done():
			closeConn()
		case <-done:
		}
	}()

	tcpDone := make(chan error, 1)
	go func() {
		tcpDone <- copyBounded(streamWrite, conn)
	}()

	streamDone := make(chan error, 1)
	go func() {
		streamDone <- copyBounded(conn, streamRead)
	}()

	var relayErr error
	select {
	case err := <-tcpDone:
		closeConn()
		if err == nil {
			if closer, ok := streamWrite.(io.Closer); ok {
				_ = closer.Close()
			}
		}
		relayErr = err
	case err := <-streamDone:
		closeConn()
		relayErr = err
	}
	close(done)
	<-ctxDone

	if ctx.Err() != nil || errors.Is(relayErr, net.ErrClosed) {
		return nil
	}
	if relayErr != nil {
		return &nodi.Error{Code: nodi.CodeFailed, Message: "remote connection lost"}
	}
	return nil
}

func copyBounded(dst io.Writer, src io.Reader) error {
	buf := make([]byte, copyChunkSize)
	for {
		n, readErr := src.Read(buf)
		if n > 0 {
			if _, writeErr := dst.Write(buf[:n]); writeErr != nil {
				return writeErr
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil
			}
			return readErr
		}
	}
}
