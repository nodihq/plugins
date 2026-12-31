package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/nodihq/sdk"
)

const versions = ".nodi-versions"
const tempPrefix = ".nodi-backup-"

type place struct {
	Device string `json:"device"`
	Path   string `json:"path"`
}
type info struct {
	Name any    `json:"name"`
	Kind string `json:"kind"`
	Size int64  `json:"size"`
	Time int64  `json:"time"`
}
type page struct {
	Entries []info `json:"entries"`
	More    bool   `json:"more"`
}

var drive = regexp.MustCompile(`^[a-zA-Z]:\\`)
var temporary = regexp.MustCompile(`^\.nodi-backup-[a-z0-9]{26,}\.(tmp|old)$`)
var windowsDevice = regexp.MustCompile(`(?i)^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$`)
var invalidName = errors.New("This name cannot be used on the destination.")
var unsafePath = errors.New("Choose a full folder path without links or backup metadata.")
var missing = errors.New("The file or folder is missing.")
var changed = errors.New("The file changed while it was being read.")
var conflict = errors.New("The destination name is taken or changed during the copy.")

func reason(err error) string {
	var e *nodi.Error
	if !errors.As(err, &e) {
		return err.Error()
	}
	switch e.Code {
	case nodi.CodeNotFound:
		return missing.Error()
	case nodi.CodeDenied:
		return "Access denied. Check the plugin permissions."
	case nodi.CodeSystemAccessOff:
		return "Turn on system access on the device."
	case nodi.CodeLoginRequired:
		return e.Message
	case nodi.CodeUnavailable, nodi.CodeTimeout:
		return "The device is offline or unreachable."
	case nodi.CodeInvalidInput:
		return invalidName.Error()
	case nodi.CodeTooLarge:
		return "There is not enough room for backup records."
	case nodi.CodeBusy:
		return "The device is busy. Try again."
	default:
		return "The file operation failed. Check permissions and available space."
	}
}

func reserved(name string) bool {
	lower := strings.ToLower(name)
	return lower == versions || temporary.MatchString(lower) || strings.HasPrefix(lower, ".nodi-part-")
}

func (p place) sep() string {
	if strings.HasPrefix(p.Path, "/") {
		return "/"
	}
	return `\`
}

func (p place) accepts(name string) bool {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\x00") {
		return false
	}
	if p.sep() == "/" {
		return true
	}
	base, _, _ := strings.Cut(name, ".")
	return !strings.ContainsAny(name, `\<>:"|?*`) && strings.TrimRight(name, ". ") == name &&
		!windowsDevice.MatchString(strings.TrimRight(base, " ")) &&
		strings.IndexFunc(name, func(r rune) bool { return r < 32 }) < 0
}

// All relative paths use slash separators. A literal backslash remains a
// single filename character on Unix and is refused on a Windows target.
func (p place) child(rel string) place {
	sep := p.sep()
	p.Path = strings.TrimSuffix(p.Path, sep) + sep + strings.ReplaceAll(rel, "/", sep)
	return p
}

func relative(dir, name string) string {
	if dir == "" {
		return name
	}
	return dir + "/" + name
}

func (p place) parts() (place, []string, error) {
	n := 1
	if drive.MatchString(p.Path) {
		n = 3
	} else if !strings.HasPrefix(p.Path, "/") {
		return place{}, nil, unsafePath
	}
	if p.Device == "" {
		return place{}, nil, unsafePath
	}
	root := place{p.Device, p.Path[:n]}
	if len(p.Path) == n {
		return root, nil, nil
	}
	names := strings.Split(p.Path[n:], p.sep())
	for _, name := range names {
		if !p.accepts(name) || reserved(name) {
			return place{}, nil, unsafePath
		}
	}
	return root, names, nil
}

func overlaps(a, b place) bool {
	if a.Device != b.Device {
		return false
	}
	x := strings.ToLower(strings.TrimSuffix(a.Path, a.sep()) + a.sep())
	y := strings.ToLower(strings.TrimSuffix(b.Path, b.sep()) + b.sep())
	return strings.HasPrefix(x, y) || strings.HasPrefix(y, x)
}

func (p place) call(ctx context.Context, op string, in map[string]any, out any) error {
	if in == nil {
		in = map[string]any{}
	}
	in["path"] = p.Path
	raw, err := nodi.Devices.Call(ctx, nodi.DeviceCall{Device: p.Device, Capability: "system.files", Version: 1, Operation: op, Input: in})
	if err != nil || out == nil {
		return err
	}
	return json.Unmarshal(raw, out)
}

func (p place) stat(ctx context.Context) (info, error) {
	var out struct {
		Path string
		Info info
	}
	err := p.call(ctx, "stat", nil, &out)
	if err == nil && out.Path != p.Path {
		return info{}, unsafePath
	}
	return out.Info, err
}

func (p place) list(ctx context.Context, after any) (page, error) {
	input := map[string]any{"limit": 250}
	if after != nil && after != "" {
		input["after"] = after
	}
	var out page
	err := p.call(ctx, "list", input, &out)
	if err == nil && out.More && len(out.Entries) == 0 {
		err = errors.New("The folder listing is incomplete.")
	}
	return out, err
}

func (p place) eachPage(ctx context.Context, visit func([]info) error) error {
	var after any
	for {
		pg, err := p.list(ctx, after)
		if err != nil {
			return err
		}
		if err = visit(pg.Entries); err != nil {
			return err
		}
		if !pg.More {
			return nil
		}
		after = pg.Entries[len(pg.Entries)-1].Name
	}
}

func displayName(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	if obj, ok := v.(map[string]any); ok {
		if b, ok := obj["base64"].(string); ok {
			return "[base64 " + b + "]"
		}
	}
	return "[Invalid name]"
}

func byteName(v any) string {
	if obj, ok := v.(map[string]any); ok {
		if b, ok := obj["base64"].(string); ok {
			raw, _ := base64.StdEncoding.DecodeString(b)
			return string(raw)
		}
	}
	return displayName(v)
}

// Walk a sorted directory alongside the source listing, without materializing
// the whole directory. Unlike stat, list reports links without following them.
type cursor struct {
	dir     place
	entries []info
	after   any
	done    bool
}

func (c *cursor) lookup(ctx context.Context, name string) (info, error) {
	for {
		for len(c.entries) > 0 {
			item := c.entries[0]
			key := byteName(item.Name)
			if key == name {
				return item, nil
			}
			if key > name {
				return info{}, nil
			}
			c.entries = c.entries[1:]
		}
		if c.done {
			return info{}, nil
		}
		pg, err := c.dir.list(ctx, c.after)
		if err != nil {
			return info{}, err
		}
		c.entries, c.done = pg.Entries, !pg.More
		if pg.More {
			c.after = pg.Entries[len(pg.Entries)-1].Name
		}
	}
}

func (p place) lookup(ctx context.Context, name string) (info, error) {
	_, n := utf8.DecodeLastRuneInString(name)
	if n == 0 || !p.accepts(name) {
		return info{}, invalidName
	}
	c := cursor{dir: p, after: name[:len(name)-n]}
	return c.lookup(ctx, name)
}

func (p place) checkFolder(ctx context.Context) error {
	root, names, err := p.parts()
	if err != nil {
		return err
	}
	for _, name := range names {
		i, err := root.lookup(ctx, name)
		if err != nil {
			return err
		}
		if i.Kind == "" {
			return missing
		}
		if i.Kind != "dir" {
			return unsafePath
		}
		root = root.child(name)
	}
	i, err := p.stat(ctx)
	if err != nil {
		return err
	}
	if i.Kind != "dir" {
		return unsafePath
	}
	return nil
}

func (p place) mkdir(ctx context.Context) error  { return p.call(ctx, "mkdir", nil, nil) }
func (p place) remove(ctx context.Context) error { return p.call(ctx, "remove", nil, nil) }
func (p place) rename(ctx context.Context, to place) error {
	return p.call(ctx, "rename", map[string]any{"to": to.Path}, nil)
}

func (p place) ensureDir(ctx context.Context, name string) (place, error) {
	i, err := p.lookup(ctx, name)
	if err != nil {
		return place{}, err
	}
	dir := p.child(name)
	switch i.Kind {
	case "":
		return dir, dir.mkdir(ctx)
	case "dir":
		return dir, nil
	default:
		return place{}, conflict
	}
}

func same(a, b info) bool {
	return a.Kind == "file" && b.Kind == "file" && a.Time == b.Time && a.Size == b.Size
}
