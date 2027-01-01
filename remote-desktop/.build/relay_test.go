package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/nodihq/sdk"
)

const testStreamWindow = 256 << 10

// creditPipe models Nodi's bounded two-way stream (256 KiB credit window).
// Write blocks when unconsumed bytes reach window, and Read returns credit as
// bytes are drained. Canceling ctx unblocks both Read and Write.
type creditPipe struct {
	ctx    context.Context
	window int
	mu     sync.Mutex
	cond   *sync.Cond
	buf    bytes.Buffer
	maxBuf int
	closed bool
}

func newCreditPipe(ctx context.Context, window int) *creditPipe {
	p := &creditPipe{ctx: ctx, window: window}
	p.cond = sync.NewCond(&p.mu)
	go func() {
		<-ctx.Done()
		p.mu.Lock()
		p.cond.Broadcast()
		p.mu.Unlock()
	}()
	return p
}

func (p *creditPipe) Write(data []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	written := 0
	for len(data) > 0 {
		for p.buf.Len() >= p.window && !p.closed && p.ctx.Err() == nil {
			p.cond.Wait()
		}
		if err := p.ctx.Err(); err != nil {
			return written, err
		}
		if p.closed {
			return written, io.ErrClosedPipe
		}
		room := p.window - p.buf.Len()
		n := min(room, len(data), copyChunkSize)
		p.buf.Write(data[:n])
		if p.buf.Len() > p.maxBuf {
			p.maxBuf = p.buf.Len()
		}
		written += n
		data = data[n:]
		p.cond.Broadcast()
	}
	return written, nil
}

func (p *creditPipe) Read(out []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for p.buf.Len() == 0 && !p.closed && p.ctx.Err() == nil {
		p.cond.Wait()
	}
	if p.buf.Len() > 0 {
		n, _ := p.buf.Read(out)
		p.cond.Broadcast()
		return n, nil
	}
	if p.closed {
		return 0, io.EOF
	}
	return 0, p.ctx.Err()
}

func (p *creditPipe) Close() error {
	p.mu.Lock()
	p.closed = true
	p.cond.Broadcast()
	p.mu.Unlock()
	return nil
}

func (p *creditPipe) buffered() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.buf.Len()
}

func (p *creditPipe) peakBuffered() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.maxBuf
}

func TestParseConnectRequest(t *testing.T) {
	valid := []struct {
		raw  string
		host string
		port int
	}{
		{`{"host":"localhost","port":5900}`, "localhost", 5900},
		{`{"host":"192.168.1.25","port":5901}`, "192.168.1.25", 5901},
		{`{"host":"::1","port":3389}`, "::1", 3389},
		{`{"host":"host.local","port":1}`, "host.local", 1},
		{`{"host":"host.local","port":65535}`, "host.local", 65535},
	}
	for _, tc := range valid {
		req, err := parseConnectRequest(json.RawMessage(tc.raw))
		if err != nil {
			t.Fatalf("parseConnectRequest(%s) unexpected error: %v", tc.raw, err)
		}
		if req.Host != tc.host || req.Port != tc.port {
			t.Fatalf("got %+v, want %s:%d", req, tc.host, tc.port)
		}
	}

	invalid := []string{
		`{}`,
		`{"host":"","port":5900}`,
		`{"host":" local","port":5900}`,
		`{"host":"a b","port":5900}`,
		`{"host":"host\n","port":5900}`,
		`{"host":"localhost","port":0}`,
		`{"host":"localhost","port":-1}`,
		`{"host":"localhost","port":65536}`,
		`{"host":"localhost","port":5900,"extra":true}`,
		`{"host":"localhost","port":5900} {}`,
		`not-json`,
	}
	for _, raw := range invalid {
		_, err := parseConnectRequest(json.RawMessage(raw))
		if err == nil {
			t.Fatalf("parseConnectRequest(%s) succeeded, want error", raw)
		}
		var apiErr *nodi.Error
		if !errors.As(err, &apiErr) || apiErr.Code != nodi.CodeInvalidInput {
			t.Fatalf("parseConnectRequest(%s) error = %v, want INVALID_INPUT", raw, err)
		}
	}
}

func startTCPPair(t *testing.T) (client net.Conn, server net.Conn) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()

	srvCh := make(chan net.Conn, 1)
	errCh := make(chan error, 1)
	go func() {
		c, err := ln.Accept()
		if err != nil {
			errCh <- err
			return
		}
		srvCh <- c
	}()

	c, err := dialTCP(context.Background(), "127.0.0.1", ln.Addr().(*net.TCPAddr).Port)
	if err != nil {
		t.Fatalf("dialTCP: %v", err)
	}
	select {
	case err := <-errCh:
		c.Close()
		t.Fatalf("accept: %v", err)
		return nil, nil
	case s := <-srvCh:
		t.Cleanup(func() {
			c.Close()
			s.Close()
		})
		return c, s
	}
}

func TestRelayBidirectional(t *testing.T) {
	clientConn, serverConn := startTCPPair(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientToBackend := newCreditPipe(ctx, testStreamWindow)
	backendToClient := newCreditPipe(ctx, testStreamWindow)

	relayErr := make(chan error, 1)
	go func() {
		relayErr <- relay(ctx, clientConn, clientToBackend, backendToClient)
	}()

	const payloadSize = 1 << 20
	upData := bytes.Repeat([]byte("client->server-0123456789abcdef\n"), payloadSize/32)
	downData := bytes.Repeat([]byte("server->client-fedcba9876543210\n"), payloadSize/32)

	var wg sync.WaitGroup
	wg.Add(4)

	var upGot, downGot [sha256.Size]byte
	var upErr, downErr, sendUpErr, sendDownErr error

	go func() {
		defer wg.Done()
		_, sendUpErr = clientToBackend.Write(upData)
	}()
	go func() {
		defer wg.Done()
		h := sha256.New()
		_, upErr = io.CopyN(h, serverConn, int64(len(upData)))
		copy(upGot[:], h.Sum(nil))
	}()
	go func() {
		defer wg.Done()
		_, sendDownErr = serverConn.Write(downData)
	}()
	go func() {
		defer wg.Done()
		h := sha256.New()
		_, downErr = io.CopyN(h, backendToClient, int64(len(downData)))
		copy(downGot[:], h.Sum(nil))
	}()

	wg.Wait()
	if sendUpErr != nil || upErr != nil || sendDownErr != nil || downErr != nil {
		t.Fatalf("transfer errors: sendUp=%v up=%v sendDown=%v down=%v", sendUpErr, upErr, sendDownErr, downErr)
	}
	if upGot != sha256.Sum256(upData) {
		t.Fatal("client->server digest mismatch")
	}
	if downGot != sha256.Sum256(downData) {
		t.Fatal("server->client digest mismatch")
	}

	_ = clientToBackend.Close()
	select {
	case err := <-relayErr:
		if err != nil {
			t.Fatalf("relay returned error on clean EOF: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("relay did not exit after stream EOF")
	}
}

func TestRelaySlowReaderBackpressure(t *testing.T) {
	clientConn, serverConn := startTCPPair(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientToBackend := newCreditPipe(ctx, testStreamWindow)
	backendToClient := newCreditPipe(ctx, testStreamWindow)

	relayErr := make(chan error, 1)
	go func() {
		relayErr <- relay(ctx, clientConn, clientToBackend, backendToClient)
	}()

	// Send 2 MiB (8x the 256 KiB window) while the stream reader is paused.
	const totalBytes = 2 << 20
	payload := make([]byte, totalBytes)
	for i := range payload {
		payload[i] = byte(i*31 + 7)
	}
	wantSum := sha256.Sum256(payload)

	serverDone := make(chan error, 1)
	go func() {
		_, err := serverConn.Write(payload)
		if err == nil {
			_ = serverConn.Close()
		}
		serverDone <- err
	}()

	// Wait until the 256 KiB window fills up.
	deadline := time.Now().Add(3 * time.Second)
	for backendToClient.buffered() < testStreamWindow && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := backendToClient.buffered(); got != testStreamWindow {
		t.Fatalf("buffered = %d, want full window %d", got, testStreamWindow)
	}

	// Verify backpressure holds while reader is paused (buffer never exceeds window).
	time.Sleep(50 * time.Millisecond)
	if peak := backendToClient.peakBuffered(); peak > testStreamWindow {
		t.Fatalf("peak buffered = %d, exceeds window %d", peak, testStreamWindow)
	}

	// Now drain slowly in 8 KiB increments until EOF.
	h := sha256.New()
	buf := make([]byte, 8<<10)
	var readTotal int
	for {
		n, err := backendToClient.Read(buf)
		if n > 0 {
			h.Write(buf[:n])
			readTotal += n
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("slow read failed after %d bytes: %v", readTotal, err)
		}
	}

	if readTotal != totalBytes {
		t.Fatalf("read %d bytes, want %d", readTotal, totalBytes)
	}
	var gotSum [sha256.Size]byte
	copy(gotSum[:], h.Sum(nil))
	if gotSum != wantSum {
		t.Fatal("slow reader digest mismatch")
	}
	if err := <-serverDone; err != nil {
		t.Fatalf("server write error: %v", err)
	}
	if peak := backendToClient.peakBuffered(); peak > testStreamWindow {
		t.Fatalf("peak buffered = %d, exceeds window %d", peak, testStreamWindow)
	}

	cancel()
	select {
	case err := <-relayErr:
		if err != nil {
			t.Fatalf("relay returned error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("relay did not exit after server EOF")
	}
}

func TestRelayCancelReleasesConnectionAndGoroutines(t *testing.T) {
	// Warm up runtime and measure baseline goroutines.
	runtime.GC()
	base := runtime.NumGoroutine()

	clientConn, serverConn := startTCPPair(t)
	ctx, cancel := context.WithCancel(context.Background())

	clientToBackend := newCreditPipe(ctx, testStreamWindow)
	backendToClient := newCreditPipe(ctx, testStreamWindow)

	relayErr := make(chan error, 1)
	go func() {
		relayErr <- relay(ctx, clientConn, clientToBackend, backendToClient)
	}()

	// Trigger a blocked slow-reader write before canceling to verify cancel
	// unblocks even under full backpressure.
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		chunk := make([]byte, 64<<10)
		for {
			if _, err := serverConn.Write(chunk); err != nil {
				return
			}
		}
	}()

	deadline := time.Now().Add(3 * time.Second)
	for backendToClient.buffered() < testStreamWindow && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}

	cancel()

	select {
	case err := <-relayErr:
		if err != nil {
			t.Fatalf("relay returned error after cancel: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("relay did not exit after context cancellation")
	}

	// Verify server side detects the closed TCP connection promptly.
	select {
	case <-writerDone:
	case <-time.After(5 * time.Second):
		t.Fatal("server TCP connection was not closed after cancel")
	}

	// Verify no goroutines leaked.
	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) {
		if runtime.NumGoroutine() <= base+2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if after := runtime.NumGoroutine(); after > base+2 {
		t.Fatalf("goroutines leaked: before=%d after=%d", base, after)
	}
}

func TestRelayRemoteCloseFlushesAndClosesStream(t *testing.T) {
	clientConn, serverConn := startTCPPair(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientToBackend := newCreditPipe(ctx, testStreamWindow)
	backendToClient := newCreditPipe(ctx, testStreamWindow)

	relayErr := make(chan error, 1)
	go func() {
		relayErr <- relay(ctx, clientConn, clientToBackend, backendToClient)
	}()

	msg := []byte("RFB 003.008\n")
	if _, err := serverConn.Write(msg); err != nil {
		t.Fatalf("server write: %v", err)
	}
	_ = serverConn.Close()

	got, err := io.ReadAll(backendToClient)
	if err != nil {
		t.Fatalf("read all: %v", err)
	}
	if !bytes.Equal(got, msg) {
		t.Fatalf("got %q, want %q", got, msg)
	}

	select {
	case err := <-relayErr:
		if err != nil {
			t.Fatalf("relay returned error on remote close: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("relay did not exit after remote close")
	}
}

func TestDialErrorClassification(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()

	_, err = dialTCP(context.Background(), "127.0.0.1", port)
	if err == nil {
		t.Fatal("expected dial error on closed port")
	}
	classified := classifyDialError(context.Background(), err)
	var apiErr *nodi.Error
	if !errors.As(classified, &apiErr) || apiErr.Code != nodi.CodeUnavailable || apiErr.Message != "connection refused" {
		t.Fatalf("classified = %v, want UNAVAILABLE: connection refused", classified)
	}

	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = dialTCP(canceledCtx, "127.0.0.1", port)
	classified = classifyDialError(canceledCtx, err)
	if !errors.As(classified, &apiErr) || apiErr.Code != nodi.CodeCanceled {
		t.Fatalf("classified canceled = %v, want CANCELED", classified)
	}
}

func TestRelayStreamEOFReturnsImmediatelyWhenWriteBlocked(t *testing.T) {
	runtime.GC()
	base := runtime.NumGoroutine()

	clientConn, serverConn := startTCPPair(t)
	ctx, cancel := context.WithCancel(context.Background())

	clientToBackend := newCreditPipe(ctx, testStreamWindow)
	backendToClient := newCreditPipe(ctx, testStreamWindow)

	relayErr := make(chan error, 1)
	go func() {
		relayErr <- relay(ctx, clientConn, clientToBackend, backendToClient)
	}()

	// Fill the 256 KiB window so tcpToStream blocks inside streamWrite.Write.
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		chunk := make([]byte, 64<<10)
		for {
			if _, err := serverConn.Write(chunk); err != nil {
				return
			}
		}
	}()

	deadline := time.Now().Add(3 * time.Second)
	for backendToClient.buffered() < testStreamWindow && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if backendToClient.buffered() < testStreamWindow {
		cancel()
		t.Fatalf("window did not fill: buffered=%d", backendToClient.buffered())
	}
	// Give tcpToStream a moment to enter blocked Write on the next chunk.
	time.Sleep(30 * time.Millisecond)

	// End the sending direction from the client without draining backendToClient.
	_ = clientToBackend.Close()

	select {
	case err := <-relayErr:
		if err != nil {
			cancel()
			t.Fatalf("relay returned error: %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		cancel()
		t.Fatal("relay blocked waiting for write-stalled tcpToStream after stream EOF")
	}

	// Simulate nodi-sdk canceling ctx when the handler returns.
	cancel()

	select {
	case <-writerDone:
	case <-time.After(3 * time.Second):
		t.Fatal("server TCP connection was not closed")
	}

	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) {
		if runtime.NumGoroutine() <= base+2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if after := runtime.NumGoroutine(); after > base+2 {
		t.Fatalf("goroutines leaked: before=%d after=%d", base, after)
	}
}

func TestRelayTCPResetReturnsFailedNotUnavailable(t *testing.T) {
	clientConn, serverConn := startTCPPair(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientToBackend := newCreditPipe(ctx, testStreamWindow)
	backendToClient := newCreditPipe(ctx, testStreamWindow)

	relayErr := make(chan error, 1)
	go func() {
		relayErr <- relay(ctx, clientConn, clientToBackend, backendToClient)
	}()

	// Force an immediate TCP RST from the remote server.
	tc, ok := serverConn.(*net.TCPConn)
	if !ok {
		t.Fatal("expected *net.TCPConn")
	}
	if err := tc.SetLinger(0); err != nil {
		t.Fatalf("SetLinger(0): %v", err)
	}
	_ = tc.Close()

	select {
	case err := <-relayErr:
		var apiErr *nodi.Error
		if !errors.As(err, &apiErr) || apiErr.Code != nodi.CodeFailed {
			t.Fatalf("relay error on TCP RST = %v, want FAILED", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("relay did not exit after TCP RST")
	}
}
