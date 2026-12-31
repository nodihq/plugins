package main

import (
	"context"
	"encoding/json"
	"path"
	"strings"
	"sync"

	"github.com/nodihq/sdk"
)

type row struct {
	Name string `json:"path"`
	Kind string `json:"kind"`
	Size int64  `json:"size"`
	Time int64  `json:"time,omitempty"`
}

type catalog struct {
	sync.Mutex
	rows          []row
	children      map[string][]int
	dirs          map[string]int
	complete      bool
	err           error
	format, stamp string
}

// Each folder has one row, even if the explicit header follows its children.
func (c *catalog) append(parent string, r row) {
	i := len(c.rows)
	c.rows = append(c.rows, r)
	if r.Kind == "dir" {
		c.dirs[r.Name] = i
	}
	c.children[parent] = append(c.children[parent], i)
}

func (c *catalog) add(e entry) error {
	c.Lock()
	defer c.Unlock()
	r := row{e.name, e.kind, e.size, 0}
	if !e.mod.IsZero() {
		r.Time = e.mod.UnixMilli()
	}
	if e.kind == "unsafe" || !safe(e.name) {
		r.Kind = "unsafe"
		c.append(".", r)
		return nil
	}
	parent := path.Dir(e.name)
	if parent != "." {
		var missing []string
		for p := parent; p != "."; p = path.Dir(p) {
			if _, ok := c.dirs[p]; ok {
				break
			}
			missing = append(missing, p)
		}
		for i := len(missing) - 1; i >= 0; i-- {
			p := missing[i]
			c.append(path.Dir(p), row{Name: p, Kind: "dir"})
		}
	}
	if i, ok := c.dirs[e.name]; ok && e.kind == "dir" {
		c.rows[i] = r
		return nil
	}
	c.append(parent, r)
	return nil
}

func (c *catalog) scan(ctx context.Context, s source) {
	var err error
	defer func() {
		if recover() != nil {
			err = damaged
		}
		c.Lock()
		c.complete, c.err = true, err
		c.Unlock()
	}()
	err = walk(ctx, s, true, func(format, stamp string) {
		c.Lock()
		c.format, c.stamp = format, stamp
		c.Unlock()
	}, c.add)
}

type query struct {
	ID, Offset     int
	Folder, Search string
}

type page struct {
	ID      int    `json:"id"`
	Rows    []row  `json:"rows"`
	Next    int    `json:"next"`
	Total   int    `json:"total"`
	Scanned int    `json:"scanned"`
	Done    bool   `json:"done"`
	Single  bool   `json:"single"`
	Format  string `json:"format"`
	Stamp   string `json:"stamp"`
	Error   string `json:"error,omitempty"`
}

type filter struct {
	text string
	upto int
	hits []int
}

func (c *catalog) page(q query, f *filter) page {
	c.Lock()
	defer c.Unlock()
	p := page{ID: q.ID, Rows: []row{}, Scanned: len(c.rows), Done: c.complete, Format: c.format, Stamp: c.stamp, Error: code(c.err)}
	top := c.children["."]
	p.Single = len(top) == 1 && c.rows[top[0]].Kind == "dir"
	if q.Folder == "" {
		q.Folder = "."
	}
	ids := c.children[q.Folder]
	if q.Search != "" {
		if f.text != q.Search {
			*f = filter{text: q.Search}
		}
		needle := strings.ToLower(q.Search)
		for ; f.upto < len(c.rows); f.upto++ {
			if strings.Contains(strings.ToLower(c.rows[f.upto].Name), needle) {
				f.hits = append(f.hits, f.upto)
			}
		}
		ids = f.hits
	}
	p.Total = len(ids)
	n := 0
	for i := max(0, q.Offset); i < len(ids); i++ {
		r := c.rows[ids[i]]
		// Reserve space for JSON escaping, including control characters.
		n += len(r.Name)*6 + 128
		if len(p.Rows) > 0 && (len(p.Rows) == 100 || n > 900<<10) {
			p.Next = i
			break
		}
		p.Rows = append(p.Rows, r)
	}
	return p
}

func browse(ctx context.Context, data json.RawMessage, call nodi.Invocation) (json.RawMessage, error) {
	var s source
	if json.Unmarshal(data, &s) != nil {
		return nil, invalid
	}
	c := &catalog{children: make(map[string][]int), dirs: make(map[string]int)}
	go c.scan(ctx, s)
	in, out := json.NewDecoder(call.Read), json.NewEncoder(call.Write)
	var f filter
	for {
		var q query
		if err := in.Decode(&q); err != nil {
			return nil, err
		}
		p := c.page(q, &f)
		if err := out.Encode(p); err != nil {
			return nil, err
		}
		if p.Error != "" {
			return nil, nil
		}
	}
}
