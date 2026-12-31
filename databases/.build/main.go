package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"strings"
	"sync"

	"github.com/nodihq/sdk"
)

type object = map[string]any
type problem string

func (e problem) Error() string { return string(e) }

const cannotConnect = problem("Couldn’t connect to the database. Check the server and port.")
const invalid = problem("Check the connection and selection.")

func token() string { var b [16]byte; rand.Read(b[:]); return hex.EncodeToString(b[:]) }

type request struct {
	ID, File, Catalog, Schema, Table, Level string
	Profile                                 profile
	Page                                    int
	Sort, Direction                         string
	Filters                                 []struct{ Column, Op, Value string }
	Result, Destination, Path               string
	Download                                bool
	Row, Column                             int
}

type call struct {
	context.Context
	nodi.Invocation
	request
	p   profile
	out *json.Encoder
}

func (c *call) send(v any) error { return c.out.Encode(v) }

func main() {
	// Driver diagnostics must never reach the plugin log.
	log.SetOutput(io.Discard)
	if sink, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0); err == nil {
		os.Stderr = sink
	}
	for _, op := range []string{"connections", "store", "remove", "test", "browse", "value", "save", "query", "export"} {
		if err := nodi.On(op, func(ctx context.Context, input json.RawMessage, in nodi.Invocation) (out json.RawMessage, err error) {
			c := &call{Context: ctx, Invocation: in}
			if in.TwoWay {
				c.out = json.NewEncoder(in.Write)
			}
			defer func() {
				if recover() != nil {
					err = problem("The database driver stopped.")
				}
				if err != nil {
					var api *nodi.Error
					if errors.As(err, &api) && api.Code == nodi.CodeLoginRequired {
						err = api
						return
					}
					msg := object{"error": explain(err, c.p)}
					if in.TwoWay {
						err = c.send(msg)
					} else {
						out, err = json.Marshal(msg)
					}
				}
			}()
			decoder := json.NewDecoder(bytes.NewReader(input))
			decoder.DisallowUnknownFields()
			if decoder.Decode(&c.request) != nil {
				return nil, invalid
			}
			v, err := c.run(op)
			if err != nil || v == nil {
				return nil, err
			}
			return json.Marshal(v)
		}); err != nil {
			return
		}
	}
	_ = nodi.Main()
}

func (c *call) run(op string) (any, error) {
	switch op {
	case "connections":
		keys, err := nodi.Local.List(c)
		if err != nil {
			return nil, err
		}
		// Page the actual list so a restored window can read it without a login prompt.
		if c.Page < 0 || c.Page > len(keys) {
			return nil, invalid
		}
		items := []json.RawMessage{}
		size := 0
		for i := c.Page; i < len(keys); i++ {
			p, err := lookup(c, keys[i])
			if err != nil {
				continue
			}
			item, err := json.Marshal(p.public())
			if err != nil {
				return nil, err
			}
			if size+len(item) > 1<<20-1024 && len(items) > 0 {
				return object{"items": items, "next": i}, nil
			}
			items = append(items, item)
			size += len(item) + 1
		}
		return object{"items": items}, nil
	case "store", "remove", "test":
		return c.configure(op)
	case "value":
		return nil, c.value()
	case "export":
		if c.Result != "" {
			return nil, c.exportResult()
		}
	}
	if c.File != "" {
		if op != "browse" && op != "export" {
			return nil, problem("Files opened directly are read-only.")
		}
		c.p = profile{Kind: "sqlite", Path: c.File, Direct: true}
	} else {
		p, err := lookup(c, c.ID)
		if err != nil {
			return nil, err
		}
		c.p = p
	}
	if c.Catalog != "" && c.p.Kind != "sqlite" && c.p.Kind != "oracle" {
		c.p.Database = c.Catalog
	}
	if op == "query" {
		return nil, c.query()
	}
	conn, err := c.p.connect(c, op != "save")
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if c.p.Kind == "mysql" {
		conn.stop = c.p.watchMySQL(c, conn)
	}
	switch op {
	case "browse":
		return nil, c.browse(conn)
	case "save":
		return nil, c.save(conn)
	case "export":
		return nil, c.exportTable(conn)
	}
	return nil, invalid
}

var configLock sync.Mutex

func lookup(ctx context.Context, id string) (profile, error) {
	var p profile
	b, err := nodi.Local.Get(ctx, id)
	if err != nil {
		return p, err
	}
	if id == "" || json.Unmarshal(b, &p) != nil || p.ID != id {
		return p, problem("This connection no longer exists.")
	}
	return p, nil
}

func (c *call) configure(op string) (any, error) {
	if op != "test" {
		configLock.Lock()
		defer configLock.Unlock()
	}
	if op == "remove" {
		if c.ID == "" {
			return nil, invalid
		}
		return nil, nodi.Local.Remove(c, c.ID)
	}
	p := c.Profile
	if p.ID != "" {
		old, err := lookup(c, p.ID)
		if err != nil {
			return nil, err
		}
		if p.Secret == "" && p.Kind != "sqlite" {
			if p.Host != old.Host || p.Port != old.Port || p.Kind != old.Kind {
				return nil, problem("Enter the password again for the new server.")
			}
			p.Secret = old.Secret
		}
	} else {
		p.ID = token()
	}
	if p.Kind == "sqlite" {
		p = profile{Kind: p.Kind, Path: p.Path, ID: p.ID, Name: p.Name}
	} else {
		p.Path = ""
	}
	c.p = p
	if err := p.validate(); err != nil {
		return nil, err
	}
	if op == "test" {
		conn, err := p.connect(c, true)
		if err == nil {
			conn.Close()
		}
		return nil, err
	}
	if strings.TrimSpace(p.Name) == "" {
		return nil, problem("Enter a connection name.")
	}
	return p.public(), nodi.Local.Set(c, p.ID, p)
}

func explain(err error, p profile) string {
	var known problem
	if errors.As(err, &known) {
		return string(known)
	}
	var sdk *nodi.Error
	if errors.As(err, &sdk) {
		switch sdk.Code {
		case nodi.CodeLoginRequired:
			return sdk.Message
		case nodi.CodeSystemAccessOff:
			return "System access is off on the destination device."
		case nodi.CodeDenied:
			return "Access denied."
		case nodi.CodeNotFound:
			return "The file or folder was not found."
		case nodi.CodeUnavailable:
			return "The device is offline."
		case nodi.CodeCanceled:
			return "Canceled."
		}
		return "Could not save the file or settings. Check permissions and whether the name is in use."
	}
	if errors.Is(err, context.Canceled) {
		return "Canceled."
	}
	detail := err.Error()
	if p.Secret != "" {
		detail = strings.ReplaceAll(detail, p.Secret, "…")
	}
	return detail
}

// Only connection setup failures are classified by message. A statement can
// include any of these words or numbers in an identifier or a rejected value.
func connectionProblem(err error) problem {
	var known problem
	if errors.As(err, &known) {
		return known
	}
	msg := strings.ToLower(err.Error())
	has := func(words ...string) bool {
		for _, w := range words {
			if strings.Contains(msg, w) {
				return true
			}
		}
		return false
	}
	switch {
	case errors.Is(err, context.Canceled):
		return "Canceled."
	case has("certificate", "x509", "tls:", "ssl handshake", "ora-29024"):
		return "The server certificate could not be verified."
	case has("authentication", "password", "login failed", "ora-01017", "1045", "28p01", "invalid credentials"):
		return "Check the username and password."
	case has("unknown database", "invalid catalog name", "does not exist (sqlstate 3d000)", "3d000", "cannot open database", "ora-12514", "database does not exist", "code: 81"):
		return "The database does not exist."
	case has("permission", "denied", "not authorized", "insufficient privileges", "readonly database", "not enough privileges", "42501", "ora-01031"):
		return "You don’t have permission for this operation."
	case has("locked", "sqlite_busy", "in use"):
		return "The database file is busy."
	case has("not a database", "malformed", "sqlite_notadb"):
		return "This is not a valid SQLite database."
	case has("no such file", "unable to open database", "cannot find the file"):
		return "The database file was not found or can’t be opened."
	default:
		return cannotConnect
	}
}
