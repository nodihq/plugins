package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"
)

type settings struct {
	Name     string `json:"name"`
	Method   string `json:"method"`
	Address  string `json:"address"`
	Port     int    `json:"port"`
	Codes    string `json:"codes"`
	Contains string `json:"contains"`
	Minutes  int    `json:"minutes"`
	Channel  string `json:"channel"`
	Mute     bool   `json:"mute"`
}

// maxTime is the last second of the year 9999. Timers cannot be set after it.
const maxTime = 253402300799

var channelID = regexp.MustCompile("^[a-z0-9-]{1,64}$")

func (s *settings) valid() bool {
	s.Name = strings.TrimSpace(s.Name)
	s.Address = strings.TrimSpace(s.Address)
	if s.Name == "" || utf8.RuneCountInString(s.Name) > 160 || strings.IndexFunc(s.Name, unicode.IsControl) >= 0 ||
		s.Minutes < 1 || int64(s.Minutes) > (maxTime-time.Now().Unix())/60 || (s.Channel != "" && !channelID.MatchString(s.Channel)) {
		return false
	}
	switch s.Method {
	case "http":
		s.Port = 0
		if s.Codes == "" {
			s.Codes = "200-399"
		}
		u, err := url.Parse(s.Address)
		return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" && len(s.Address) <= 16384 && len(s.Contains) <= 65536 && len(s.Codes) <= 512 && validCodes(s.Codes, 0)
	case "tcp":
		s.Codes, s.Contains = "", ""
		if strings.HasPrefix(s.Address, "[") && strings.HasSuffix(s.Address, "]") {
			s.Address = s.Address[1 : len(s.Address)-1]
		}
		return s.Port > 0 && s.Port <= 65535 && s.Address != "" && len(s.Address) <= 255 && !strings.ContainsAny(s.Address, " /\\?#@\t\r\n") && (!strings.Contains(s.Address, ":") || net.ParseIP(s.Address) != nil)
	}
	return false
}

// A zero status validates the whole set without matching a response.
func validCodes(codes string, status int) bool {
	matched := status == 0
	for _, part := range strings.Split(codes, ",") {
		a, b, ranged := strings.Cut(strings.TrimSpace(part), "-")
		lo, err := strconv.Atoi(strings.TrimSpace(a))
		if err != nil || lo < 100 || lo > 599 {
			return false
		}
		hi := lo
		if ranged {
			hi, err = strconv.Atoi(strings.TrimSpace(b))
			if err != nil || hi < lo || hi > 599 {
				return false
			}
		}
		matched = matched || (status >= lo && status <= hi)
	}
	return matched
}

type result struct {
	Started int64
	Queued  bool
	At      int64
	MS      int64
	Reason  string
	Reached bool
	Cert    string
	Expiry  int64
}

func (r *result) certificate(state *tls.ConnectionState) {
	if state == nil || len(state.PeerCertificates) == 0 || r.Cert != "" {
		return
	}
	leaf := state.PeerCertificates[0]
	sum := sha256.Sum256(leaf.Raw)
	r.Cert = hex.EncodeToString(sum[:])
	r.Expiry = leaf.NotAfter.Unix()
}

func probe(parent context.Context, s settings) (r result) {
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	start := time.Now()
	r.Started = start.Unix()
	defer func() {
		r.At = time.Now().Unix()
		r.MS = max(1, time.Since(start).Milliseconds())
	}()
	if s.Method == "tcp" {
		conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort(s.Address, strconv.Itoa(s.Port)))
		if err != nil {
			r.failure(err)
			return
		}
		conn.Close()
		r.Reached = true
		return
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.Address, nil)
	if err != nil {
		r.Reason = "Invalid address"
		return
	}
	redirectLimit := false
	client := http.Client{Timeout: 10 * time.Second, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		r.Reached = true
		r.certificate(req.Response.TLS)
		req.Header.Del("Referer")
		if len(via) >= 10 {
			redirectLimit = true
			return http.ErrUseLastResponse
		}
		return nil
	}}
	resp, err := client.Do(req)
	if err != nil {
		r.failure(err)
		return
	}
	defer resp.Body.Close()
	r.Reached = true
	r.certificate(resp.TLS)
	switch {
	case redirectLimit:
		r.Reason = "Too many redirects"
	case !validCodes(s.Codes, resp.StatusCode):
		r.Reason = fmt.Sprintf("HTTP %d", resp.StatusCode)
	case s.Contains != "":
		body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if err != nil {
			r.failure(err)
		} else if !bytes.Contains(body, []byte(s.Contains)) {
			r.Reason = "Required text missing"
		}
	}
	return
}

// Never put transport error strings in logs, history or alerts. They can contain the URL.
func (r *result) failure(err error) {
	var cert *tls.CertificateVerificationError
	var invalid x509.CertificateInvalidError
	var network net.Error
	var dns *net.DNSError
	switch {
	case errors.As(err, &cert):
		r.Reached = true
		if len(cert.UnverifiedCertificates) > 0 {
			r.Expiry = cert.UnverifiedCertificates[0].NotAfter.Unix()
		}
		r.Reason = "Certificate verification failed"
		if errors.As(err, &invalid) && invalid.Reason == x509.Expired {
			r.Reason = "Certificate outside its validity period"
		}
	case errors.As(err, &network) && network.Timeout():
		r.Reason = "Timed out"
	case errors.As(err, &dns):
		r.Reason = "Host lookup failed"
	case r.Reached:
		r.Reason = "Response interrupted"
	default:
		r.Reason = "Connection failed"
	}
}

// No application data is sent. Bound the whole probe, including unreachable networks.
func connected(ctx context.Context) bool {
	addrs := []string{"1.1.1.1:443", "8.8.8.8:443", "223.5.5.5:443", "[2606:4700:4700::1111]:443"}
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	var success atomic.Bool
	parallel(len(addrs), func(i int) {
		conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", addrs[i])
		if err == nil {
			conn.Close()
			success.Store(true)
			cancel()
		}
	})
	return success.Load()
}
