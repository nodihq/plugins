package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"mime"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"strconv"
	"strings"
	"time"

	"github.com/nodihq/sdk"
)

func (c channel) addresses() (*mail.Address, []*mail.Address, error) {
	from := c.From
	if from == "" {
		from = c.Account
	}
	if strings.ContainsAny(from+c.To, "\r\n") {
		return nil, nil, invalid("Keep email addresses on one line.")
	}
	sender, err := mail.ParseAddress(from)
	if err != nil || strings.ContainsAny(sender.Address+sender.Name, "\r\n") {
		return nil, nil, invalid("Enter a valid sender address.")
	}
	recipients, err := mail.ParseAddressList(c.To)
	if err != nil || len(recipients) == 0 {
		return nil, nil, invalid("Enter recipient addresses separated by commas.")
	}
	for _, recipient := range recipients {
		if strings.ContainsAny(recipient.Address+recipient.Name, "\r\n") {
			return nil, nil, invalid("Keep recipient addresses on one line.")
		}
	}
	return sender, recipients, nil
}

func (c *channel) prepareEmail(old channel) error {
	c.Server = strings.TrimSpace(c.Server)
	if c.Server == "" || strings.ContainsAny(c.Server, " /\\?#@\t\r\n") ||
		(strings.Contains(c.Server, ":") && net.ParseIP(c.Server) == nil) {
		return invalid("Enter the SMTP server name without a port.")
	}
	if c.Port < 1 || c.Port > 65535 {
		return invalid("Enter an SMTP port from 1 to 65535.")
	}
	switch c.Encryption {
	case "TLS", "STARTTLS", "None":
	default:
		return invalid("Choose TLS, STARTTLS or None.")
	}
	if c.Secret == "" {
		c.Secret = old.Secret
	}
	c.Account = strings.TrimSpace(c.Account)
	if c.Encryption != "None" && c.Account == "" && c.Secret != "" {
		return invalid("Enter your SMTP account.")
	}
	_, _, err := c.addresses()
	return err
}

func mailContent(msg message, sender *mail.Address, recipients []*mail.Address) []byte {
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "Date: %s\r\nFrom: %s\r\n", time.Now().Format(time.RFC1123Z), sender.String())
	to := make([]string, len(recipients))
	for i, addr := range recipients {
		to[i] = addr.String()
	}
	fmt.Fprintf(&buf, "To: %s\r\n", strings.Join(to, ",\r\n "))
	subject := mime.BEncoding.Encode("UTF-8", msg.Title)
	fmt.Fprintf(&buf, "Subject: %s\r\n", strings.ReplaceAll(subject, "?= =?UTF-8?b?", "?=\r\n =?UTF-8?b?"))
	buf.WriteString("MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n")
	buf.WriteString("Content-Transfer-Encoding: quoted-printable\r\n\r\n")
	body := msg.Text
	if msg.URL != "" {
		body += "\r\n\r\n" + msg.URL
	}
	writer := quotedprintable.NewWriter(&buf)
	writer.Write([]byte(body))
	writer.Close()
	return buf.Bytes()
}

// Some submission servers advertise LOGIN without PLAIN.
type loginAuth struct {
	user, secret string
	step         int
}

func (a *loginAuth) Start(server *smtp.ServerInfo) (string, []byte, error) {
	if !server.TLS {
		return "", nil, errors.New("TLS required")
	}
	return "LOGIN", nil, nil
}

func (a *loginAuth) Next(_ []byte, more bool) ([]byte, error) {
	if !more {
		return nil, nil
	}
	a.step++
	switch a.step {
	case 1:
		return []byte(a.user), nil
	case 2:
		return []byte(a.secret), nil
	default:
		return nil, errors.New("unexpected SMTP challenge")
	}
}

func mailError(err error) *nodi.Error {
	var reply *textproto.Error
	if errors.As(err, &reply) {
		return failed(fmt.Sprintf("The mail server rejected the request (%d).", reply.Code))
	}
	return connectionError(err)
}

func (c channel) mail(ctx context.Context, msg message) *nodi.Error {
	sender, recipients, err := c.addresses()
	if err != nil {
		return failed("Check the sender and recipient addresses.")
	}
	var dialer net.Dialer
	socket, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(c.Server, strconv.Itoa(c.Port)))
	if err != nil {
		return unavailable()
	}
	defer socket.Close()
	stop := context.AfterFunc(ctx, func() { socket.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	socket.SetDeadline(deadline)
	config := &tls.Config{ServerName: c.Server}
	conn := socket
	if c.Encryption == "TLS" {
		conn = tls.Client(socket, config)
	}
	client, err := smtp.NewClient(conn, c.Server)
	if err != nil {
		return mailError(err)
	}
	defer client.Close()
	if err := client.Hello("localhost"); err != nil {
		return mailError(err)
	}
	if c.Encryption == "STARTTLS" {
		if ok, _ := client.Extension("STARTTLS"); !ok {
			return failed("The mail server does not offer STARTTLS.")
		}
		if err := client.StartTLS(config); err != nil {
			return mailError(err)
		}
	}
	if c.Encryption != "None" && c.Account != "" {
		ok, methods := client.Extension("AUTH")
		if !ok {
			return failed("The mail server does not offer authentication.")
		}
		var auth smtp.Auth = smtp.PlainAuth("", c.Account, c.Secret, c.Server)
		methods = " " + strings.ToUpper(methods) + " "
		if !strings.Contains(methods, " PLAIN ") && strings.Contains(methods, " LOGIN ") {
			auth = &loginAuth{user: c.Account, secret: c.Secret}
		}
		if err := client.Auth(auth); err != nil {
			var reply *textproto.Error
			if errors.As(err, &reply) {
				return failed("The mail server rejected the sign-in.")
			}
			return connectionError(err)
		}
	}
	if err := client.Mail(sender.Address); err != nil {
		return mailError(err)
	}
	for _, to := range recipients {
		if err := client.Rcpt(to.Address); err != nil {
			return mailError(err)
		}
	}
	writer, err := client.Data()
	if err != nil {
		return mailError(err)
	}
	if _, err := writer.Write(mailContent(msg, sender, recipients)); err != nil {
		return mailError(err)
	}
	// DATA's final reply determines acceptance, even if the peer closes next.
	if err := writer.Close(); err != nil {
		return mailError(err)
	}
	return nil
}
