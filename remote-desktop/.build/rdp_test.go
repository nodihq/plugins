package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/asn1"
	"errors"
	"io"
	"math/big"
	"net"
	"testing"
	"time"

	"github.com/nodihq/sdk"
)

func confirmPacket(kind byte, value byte) []byte {
	return []byte{3, 0, 0, 19, 14, 0xd0, 0, 0, 0, 0, 0, kind, 0, 8, 0, value, 0, 0, 0}
}

func testCertificate(t *testing.T, serial int64) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(serial), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// rdpServer answers the X.224 request and, with a certificate, starts TLS.
// The channel gives everything it received after that.
func rdpServer(t *testing.T, confirm []byte, cert *tls.Certificate) (net.Conn, <-chan []byte) {
	t.Helper()
	client, server := startTCPPair(t)
	received := make(chan []byte, 1)
	go func() {
		defer server.Close()
		request := make([]byte, 19)
		if _, err := io.ReadFull(server, request); err != nil {
			received <- nil
			return
		}
		_, _ = server.Write(confirm)
		if cert == nil {
			received <- nil
			return
		}
		secure := tls.Server(server, &tls.Config{Certificates: []tls.Certificate{*cert}})
		if err := secure.Handshake(); err != nil {
			received <- nil
			return
		}
		data := make([]byte, 5)
		n, _ := io.ReadFull(secure, data)
		if n == len(data) {
			_, _ = secure.Write([]byte("world"))
		}
		_ = secure.Close()
		received <- data[:n]
	}()
	return client, received
}

func cleanPathMessage(t *testing.T, version int, x224 []byte) []byte {
	t.Helper()
	raw, err := asn1.Marshal(struct {
		Version     int    `asn1:"explicit,tag:0"`
		Destination string `asn1:"explicit,tag:2,utf8"`
		ProxyAuth   string `asn1:"explicit,tag:3,utf8"`
		X224        []byte `asn1:"explicit,optional,omitempty,tag:6"`
	}{version, "server:3389", "nodi", x224})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func wantError(t *testing.T, err error, want *nodi.Error) {
	t.Helper()
	var got *nodi.Error
	if !errors.As(err, &got) || *got != *want {
		t.Fatalf("error = %v, want %v", err, want)
	}
}

func TestRDPProbe(t *testing.T) {
	cert := testCertificate(t, 1)
	for protocol, security := range map[byte]string{
		protocolTLS: "tls", protocolHybrid: "credssp", protocolHybridEx: "credssp",
	} {
		conn, received := rdpServer(t, confirmPacket(2, protocol), &cert)
		result, err := probeRDP(t.Context(), conn, "127.0.0.1")
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.Close()
		want := rdpProbeResult{Fingerprint: fingerprint(cert.Certificate[0]), KeyType: "ECDSA", Security: security}
		if result != want {
			t.Fatalf("got %+v, want %+v", result, want)
		}
		if data := <-received; len(data) != 0 {
			t.Fatalf("probe sent %q", data)
		}
	}
}

// Go rejects certificates with negative serial numbers unless go.mod allows them.
func TestRDPProbeNegativeSerial(t *testing.T) {
	cert := testCertificate(t, 1)
	der := bytes.Replace(cert.Certificate[0], []byte{0x02, 0x01, 0x01}, []byte{0x02, 0x01, 0x81}, 1)
	cert.Certificate[0] = der
	conn, _ := rdpServer(t, confirmPacket(2, protocolTLS), &cert)
	defer conn.Close()
	if _, err := probeRDP(t.Context(), conn, "127.0.0.1"); err != nil {
		t.Fatal(err)
	}
}

func TestRDPConnect(t *testing.T) {
	cert := testCertificate(t, 1)
	confirm := confirmPacket(2, protocolHybrid)
	conn, received := rdpServer(t, confirm, &cert)
	addr := conn.RemoteAddr().String()
	up, down := newCreditPipe(t.Context(), 256<<10), newCreditPipe(t.Context(), 256<<10)
	// The bytes after the request must reach the server and not get lost.
	_, _ = up.Write(append(cleanPathMessage(t, cleanPathVersion, probeRequest), "hello"...))

	req := rdpConnectRequest{Fingerprint: fingerprint(cert.Certificate[0])}
	if err := connectRDP(t.Context(), conn, req, up, down); err != nil {
		t.Fatal(err)
	}
	if data := <-received; string(data) != "hello" {
		t.Fatalf("server received %q", data)
	}
	output, _ := io.ReadAll(down)
	var response cleanPathResponse
	rest, err := asn1.Unmarshal(output, &response)
	if err != nil {
		t.Fatal(err)
	}
	if response.Version != cleanPathVersion || !bytes.Equal(response.X224, confirm) ||
		len(response.CertChain) != 1 || !bytes.Equal(response.CertChain[0], cert.Certificate[0]) ||
		response.ServerAddr != addr {
		t.Fatalf("unexpected response %+v", response)
	}
	if string(rest) != "world" {
		t.Fatalf("window received %q", rest)
	}
}

func TestRDPConnectChangedCertificateSendsNothing(t *testing.T) {
	cert := testCertificate(t, 1)
	conn, received := rdpServer(t, confirmPacket(2, protocolHybrid), &cert)
	up, down := newCreditPipe(t.Context(), 256<<10), newCreditPipe(t.Context(), 256<<10)
	_, _ = up.Write(append(cleanPathMessage(t, cleanPathVersion, probeRequest), "hello"...))

	req := rdpConnectRequest{Fingerprint: fingerprint([]byte("another certificate"))}
	wantError(t, connectRDP(t.Context(), conn, req, up, down), errCertChanged)
	if data := <-received; len(data) != 0 {
		t.Fatalf("server received %q", data)
	}
	if down.buffered() != 0 {
		t.Fatal("window received a response")
	}
}

func TestRDPCancelWhileServerIsSilent(t *testing.T) {
	conn, server := startTCPPair(t)
	defer server.Close()
	ctx, cancel := context.WithCancel(t.Context())
	go func() {
		_, _ = io.ReadFull(server, make([]byte, 19))
		cancel()
	}()
	start := time.Now()
	_, err := probeRDP(ctx, conn, "127.0.0.1")
	var apiErr *nodi.Error
	if !errors.As(err, &apiErr) || apiErr.Code != nodi.CodeCanceled {
		t.Fatalf("error = %v, want CANCELED", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("cancel took %v", elapsed)
	}
	_ = server.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := server.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
		t.Fatalf("connection still open: %v", err)
	}
}

func TestRDPServerErrors(t *testing.T) {
	for name, tc := range map[string]struct {
		answer []byte
		want   *nodi.Error
	}{
		"closed":            {nil, errServerClosed},
		"closed midway":     {confirmPacket(2, protocolTLS)[:7], errServerClosed},
		"closed before TLS": {confirmPacket(2, protocolTLS), errTLS},
		"VNC":               {[]byte("RFB 003.008\n"), errNotRDP},
		"wrong packet":      {[]byte{3, 0, 0, 11, 6, 0x80, 0, 0, 0, 0, 0}, errNotRDP},
		"refused":           {confirmPacket(3, 2), errUnsupportedSecurity},
		"old security":      {confirmPacket(2, 0), errUnsupportedSecurity},
		"no negotiation":    {[]byte{3, 0, 0, 11, 6, 0xd0, 0, 0, 0, 0, 0}, errUnsupportedSecurity},
	} {
		t.Run(name, func(t *testing.T) {
			conn, _ := rdpServer(t, tc.answer, nil)
			defer conn.Close()
			_, err := probeRDP(t.Context(), conn, "127.0.0.1")
			wantError(t, err, tc.want)
		})
	}
}

func TestReadCleanPathRequestRejects(t *testing.T) {
	valid := cleanPathMessage(t, cleanPathVersion, probeRequest)
	for name, raw := range map[string][]byte{
		"empty":         nil,
		"text":          []byte("GET / HTTP/1.1\r\n"),
		"truncated":     valid[:len(valid)-1],
		"too long":      {0x30, 0x82, 0xff, 0xff},
		"length of 4":   {0x30, 0x84, 0, 0, 0, 1},
		"other version": cleanPathMessage(t, cleanPathVersion-1, probeRequest),
		"no X.224":      cleanPathMessage(t, cleanPathVersion, nil),
	} {
		if _, err := readCleanPathRequest(bytes.NewReader(raw)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
