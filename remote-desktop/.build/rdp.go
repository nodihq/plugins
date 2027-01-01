package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/asn1"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"strings"
	"time"

	"github.com/nodihq/sdk"
)

const (
	rdpHandshakeTimeout = 15 * time.Second
	maxCleanPathRequest = 16 << 10
	maxConfirmSize      = 4 << 10
	cleanPathVersion    = 3390

	protocolTLS      = 1
	protocolHybrid   = 2
	protocolHybridEx = 8
)

// The window looks for these messages.
var (
	errNotRDP              = &nodi.Error{Code: nodi.CodeFailed, Message: "not an RDP server"}
	errUnsupportedSecurity = &nodi.Error{Code: nodi.CodeFailed, Message: "unsupported RDP security"}
	errTLS                 = &nodi.Error{Code: nodi.CodeFailed, Message: "TLS handshake failed"}
	errCertChanged         = &nodi.Error{Code: nodi.CodeFailed, Message: "server certificate changed"}
	errServerClosed        = &nodi.Error{Code: nodi.CodeFailed, Message: "server closed the connection"}
	errBadCleanPath        = &nodi.Error{Code: nodi.CodeBadRequest, Message: "invalid RDP handshake"}
)

// probeRequest is an X.224 Connection Request that offers TLS and CredSSP
// (MS-RDPBCGR 2.2.1.1).
var probeRequest = []byte{
	3, 0, 0, 19, // TPKT
	14, 0xe0, 0, 0, 0, 0, 0, // X.224
	1, 0, 8, 0, protocolTLS | protocolHybrid | protocolHybridEx, 0, 0, 0, // RDP_NEG_REQ
}

// cleanPathRequest and cleanPathResponse are the two halves of IronRDP's
// RDCleanPath message that a successful handshake needs.
type cleanPathRequest struct {
	Version           int    `asn1:"explicit,tag:0"`
	Destination       string `asn1:"explicit,optional,tag:2"`
	ProxyAuth         string `asn1:"explicit,optional,tag:3"`
	ServerAuth        string `asn1:"explicit,optional,tag:4"`
	PreconnectionBlob string `asn1:"explicit,optional,tag:5"`
	X224              []byte `asn1:"explicit,optional,tag:6"`
}

type cleanPathResponse struct {
	Version    int      `asn1:"explicit,tag:0"`
	X224       []byte   `asn1:"explicit,tag:6"`
	CertChain  [][]byte `asn1:"explicit,tag:7"`
	ServerAddr string   `asn1:"explicit,tag:9,utf8"`
}

type rdpConnectRequest struct {
	connectRequest
	Fingerprint string `json:"fingerprint"`
}

type rdpProbeResult struct {
	Fingerprint string `json:"fingerprint"`
	KeyType     string `json:"keyType"`
	Security    string `json:"security"`
}

func handleRDPProbe(ctx context.Context, input json.RawMessage, _ nodi.Invocation) (json.RawMessage, error) {
	req, err := parseConnectRequest(input)
	if err != nil {
		return nil, err
	}
	conn, err := dialTCP(ctx, req.Host, req.Port)
	if err != nil {
		return nil, classifyDialError(ctx, err)
	}
	defer conn.Close()
	result, err := probeRDP(ctx, conn, req.Host)
	if err != nil {
		return nil, err
	}
	return json.Marshal(result)
}

func handleRDPConnect(ctx context.Context, input json.RawMessage, in nodi.Invocation) (json.RawMessage, error) {
	if !in.TwoWay {
		return nil, &nodi.Error{Code: nodi.CodeBadRequest, Message: "two-way call required"}
	}
	var req rdpConnectRequest
	if err := decodeInput(input, &req); err != nil {
		return nil, err
	}
	if err := req.validate(); err != nil {
		return nil, err
	}
	if req.Fingerprint == "" {
		return nil, &nodi.Error{Code: nodi.CodeInvalidInput, Message: "invalid fingerprint"}
	}
	conn, err := dialTCP(ctx, req.Host, req.Port)
	if err != nil {
		return nil, classifyDialError(ctx, err)
	}
	if err := in.Start(nil); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return nil, connectRDP(ctx, conn, req, in.Read, in.Write)
}

func probeRDP(ctx context.Context, conn net.Conn, host string) (rdpProbeResult, error) {
	secure, _, protocol, err := secureRDP(ctx, conn, host, probeRequest)
	if err != nil {
		return rdpProbeResult{}, err
	}
	cert := secure.ConnectionState().PeerCertificates[0]
	security := "credssp"
	if protocol == protocolTLS {
		security = "tls"
	}
	return rdpProbeResult{
		Fingerprint: fingerprint(cert.Raw),
		KeyType:     cert.PublicKeyAlgorithm.String(),
		Security:    security,
	}, nil
}

// connectRDP does the server's half of the handshake that a browser cannot do,
// and then forwards bytes. The window sends credentials only after it gets the
// response, so a server with another certificate never receives any.
func connectRDP(ctx context.Context, conn net.Conn, req rdpConnectRequest, streamRead io.Reader, streamWrite io.Writer) error {
	defer conn.Close()
	x224, err := readCleanPathRequest(streamRead)
	if err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	secure, confirm, _, err := secureRDP(ctx, conn, req.Host, x224)
	if err != nil {
		return err
	}
	certs := secure.ConnectionState().PeerCertificates
	if fingerprint(certs[0].Raw) != req.Fingerprint {
		return errCertChanged
	}
	chain := make([][]byte, len(certs))
	for i, cert := range certs {
		chain[i] = cert.Raw
	}
	response, err := asn1.Marshal(cleanPathResponse{
		Version:    cleanPathVersion,
		X224:       confirm,
		CertChain:  chain,
		ServerAddr: conn.RemoteAddr().String(),
	})
	if err != nil {
		return err
	}
	if _, err := streamWrite.Write(response); err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	return relay(ctx, secure, streamRead, streamWrite)
}

// secureRDP sends an X.224 Connection Request and starts TLS. It accepts any
// certificate: callers compare the fingerprint.
func secureRDP(ctx context.Context, conn net.Conn, host string, request []byte) (*tls.Conn, []byte, uint32, error) {
	ctx, cancel := context.WithTimeout(ctx, rdpHandshakeTimeout)
	defer cancel()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()

	fail := func(err error) (*tls.Conn, []byte, uint32, error) {
		if ctx.Err() != nil {
			err = classifyDialError(ctx, ctx.Err())
		}
		return nil, nil, 0, err
	}

	if _, err := conn.Write(request); err != nil {
		return fail(errServerClosed)
	}
	confirm, protocol, err := readConfirm(conn)
	if err != nil {
		return fail(err)
	}
	config := &tls.Config{
		MinVersion: tls.VersionTLS12,
		// With TLS 1.3, Windows Server 2025 ends the connection unless the window's
		// first message comes right behind the handshake.
		MaxVersion:         tls.VersionTLS12,
		InsecureSkipVerify: true,
	}
	if net.ParseIP(host) == nil {
		config.ServerName = host
	}
	secure := tls.Client(conn, config)
	if err := secure.HandshakeContext(ctx); err != nil {
		return fail(errTLS)
	}
	if !stop() {
		return fail(errServerClosed)
	}
	return secure, confirm, protocol, nil
}

// readConfirm reads the server's X.224 Connection Confirm and returns it
// unchanged with the security protocol the server chose.
func readConfirm(r io.Reader) ([]byte, uint32, error) {
	raw := make([]byte, 4, 19)
	if _, err := io.ReadFull(r, raw); err != nil {
		return nil, 0, errServerClosed
	}
	size := int(binary.BigEndian.Uint16(raw[2:]))
	if raw[0] != 3 || size < 11 || size > maxConfirmSize {
		return nil, 0, errNotRDP
	}
	raw = append(raw, make([]byte, size-4)...)
	if _, err := io.ReadFull(r, raw[4:]); err != nil {
		return nil, 0, errServerClosed
	}
	if raw[5]&0xf0 != 0xd0 {
		return nil, 0, errNotRDP
	}
	// Without a negotiation response the server has only the old RDP security.
	if size < 19 || raw[11] != 2 {
		return nil, 0, errUnsupportedSecurity
	}
	switch protocol := binary.LittleEndian.Uint32(raw[15:]); protocol {
	case protocolTLS, protocolHybrid, protocolHybridEx:
		return raw, protocol, nil
	default:
		return nil, 0, errUnsupportedSecurity
	}
}

// readCleanPathRequest reads exactly one DER message, because what follows it
// belongs to the TLS connection, and returns its X.224 Connection Request.
func readCleanPathRequest(r io.Reader) ([]byte, error) {
	header := make([]byte, 2, 4)
	if _, err := io.ReadFull(r, header); err != nil {
		return nil, errBadCleanPath
	}
	size := int(header[1])
	if size >= 0x80 {
		more := size - 0x80
		if more < 1 || more > 2 {
			return nil, errBadCleanPath
		}
		header = header[:2+more]
		if _, err := io.ReadFull(r, header[2:]); err != nil {
			return nil, errBadCleanPath
		}
		size = 0
		for _, b := range header[2:] {
			size = size<<8 | int(b)
		}
	}
	if header[0] != 0x30 || size > maxCleanPathRequest {
		return nil, errBadCleanPath
	}
	raw := append(header, make([]byte, size)...)
	if _, err := io.ReadFull(r, raw[len(header):]); err != nil {
		return nil, errBadCleanPath
	}
	var request cleanPathRequest
	if rest, err := asn1.Unmarshal(raw, &request); err != nil || len(rest) != 0 {
		return nil, errBadCleanPath
	}
	if request.Version != cleanPathVersion || len(request.X224) == 0 {
		return nil, errBadCleanPath
	}
	return request.X224, nil
}

// fingerprint formats a hash the way the window shows and stores it.
func fingerprint(cert []byte) string {
	sum := sha256.Sum256(cert)
	return "SHA256:" + strings.ReplaceAll(fmt.Sprintf("% x", sum[:]), " ", ":")
}
