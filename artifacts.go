package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Artifacts: the files a session wrote or edited (Write/Edit/MultiEdit/NotebookEdit), or handed over by
// naming them in a message (a script's report), read from its transcript and its subagents' transcripts,
// with where they stand on disk now.

// Artifact is one file a session touched, with what it did to it and where the file stands on disk now.
type Artifact struct {
	Path      string `json:"path"`
	Created   bool   `json:"created"` // its first touch in the session was a Write
	Edits     int    `json:"edits"`
	Add       int    `json:"add"`
	Del       int    `json:"del"`
	Last      int64  `json:"last"`
	Exists    bool   `json:"exists"`
	Size      int64  `json:"size"`
	InTree    bool   `json:"inTree"`              // inside the session's checkout (its worktree)
	Mentioned bool   `json:"mentioned,omitempty"` // only named in a message, never written by a tool
	first     int64
}

// artScan is the incremental state of one transcript: how far it has been read and the files found so far.
type artScan struct {
	off   int64
	files map[string]*Artifact
}

// artifactCache keeps one incremental scan per transcript file: only appended lines are read.
type artifactCache struct {
	mu    sync.Mutex
	scans map[string]*artScan
}

// editToolNames are the transcript markers of the tools that write files.
var editToolNames = [][]byte{[]byte(`"name":"Write"`), []byte(`"name":"Edit"`), []byte(`"name":"MultiEdit"`), []byte(`"name":"NotebookEdit"`)}

// scan reads the lines added to a transcript since the last call and returns the files it has found so far.
// The caller holds c.mu.
func (c *artifactCache) scan(path string) map[string]*Artifact {
	sc := c.scans[path]
	fi, err := os.Stat(path)
	if sc == nil || (err == nil && fi.Size() < sc.off) { // new, or rewritten
		sc = &artScan{files: map[string]*Artifact{}}
		c.scans[path] = sc
	}
	if err != nil || fi.Size() == sc.off {
		return sc.files
	}
	f, err := os.Open(path)
	if err != nil {
		return sc.files
	}
	defer f.Close()
	f.Seek(sc.off, 0)
	br := bufio.NewReaderSize(f, 1<<20)
	for {
		line, err := br.ReadBytes('\n')
		if err != nil {
			break // a partial last line waits for the next scan
		}
		sc.off += int64(len(line))
		if !bytes.Contains(line, []byte(`"tool_use"`)) {
			if bytes.Contains(line, []byte(`"type":"assistant"`)) && bytes.Contains(line, []byte(`"type":"text"`)) {
				sc.mentions(line)
			}
			continue
		}
		hit := false
		for _, n := range editToolNames {
			hit = hit || bytes.Contains(line, n)
		}
		var e tEntry
		if bash := bytes.Contains(line, []byte(`"name":"Bash"`)); (!hit && !bash) || json.Unmarshal(line, &e) != nil {
			continue
		} else if bash {
			sc.wrote(e)
		}
		t := unixOf(e.Timestamp)
		_, bs := blocks(e.Message.Content)
		for _, b := range bs {
			p, _, add, del, ok := editDiff(b.Name, b.Input)
			if b.Type != "tool_use" || !ok || p == "" {
				continue
			}
			a := sc.files[p]
			if a == nil {
				a = &Artifact{Path: p, Created: b.Name == "Write", first: t}
				sc.files[p] = a
			}
			a.Edits++
			a.Add += add
			a.Del += del
			a.Last = max(a.Last, t)
		}
	}
	return sc.files
}

// wrote records the documents a shell command names that changed since it ran (or while it ran: a command's time
// can be when it finished): a heredoc, a redirect, a script's output. Codex writes every file this way.
func (sc *artScan) wrote(e tEntry) {
	t := unixOf(e.Timestamp)
	_, bs := blocks(e.Message.Content)
	for _, b := range bs {
		cmd, _ := b.Input["command"].(string)
		if b.Type != "tool_use" || b.Name != "Bash" || cmd == "" {
			continue
		}
		for _, p := range mentionedFiles(cmd, e.Cwd, homeDir, 0) {
			if fi, err := os.Stat(p); err != nil || fi.ModTime().Unix() < t-600 {
				continue // only read, or changed before it
			}
			if a := sc.files[p]; a != nil {
				a.Edits++
				a.Mentioned = false
				a.Last = max(a.Last, t)
			} else {
				sc.files[p] = &Artifact{Path: p, Created: true, Edits: 1, Last: t, first: t}
			}
		}
	}
}

// mentions records the documents an assistant message names (see mentionedFiles).
func (sc *artScan) mentions(line []byte) {
	var e tEntry
	if json.Unmarshal(line, &e) != nil {
		return
	}
	t := unixOf(e.Timestamp)
	_, bs := blocks(e.Message.Content)
	for _, b := range bs {
		if b.Type != "text" {
			continue
		}
		for _, p := range mentionedFiles(b.Text, e.Cwd, homeDir, t) {
			if a := sc.files[p]; a != nil {
				a.Last = max(a.Last, t)
			} else {
				sc.files[p] = &Artifact{Path: p, Mentioned: true, Last: t, first: t}
			}
		}
	}
}

// lines: the lines a session and its subagents wrote and removed with their edit tools. Each transcript is read
// only from where the last look stopped, so it's cheap to ask on every tick.
func (c *artifactCache) lines(transcript string) (add, del int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.scans == nil {
		c.scans = map[string]*artScan{}
	}
	subs, _ := filepath.Glob(filepath.Join(strings.TrimSuffix(transcript, ".jsonl"), "subagents", "agent-*.jsonl"))
	for _, p := range append([]string{transcript}, subs...) {
		for _, a := range c.scan(p) {
			add, del = add+a.Add, del+a.Del
		}
	}
	return add, del
}

// list merges the session transcript's and its subagents' files; root is the session's checkout.
func (c *artifactCache) list(transcript, root string) []Artifact {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.scans == nil {
		c.scans = map[string]*artScan{}
	}
	subs, _ := filepath.Glob(filepath.Join(strings.TrimSuffix(transcript, ".jsonl"), "subagents", "agent-*.jsonl"))
	merged := map[string]*Artifact{}
	for _, p := range append([]string{transcript}, subs...) {
		for k, a := range c.scan(p) {
			m := merged[k]
			if m == nil {
				cp := *a
				merged[k] = &cp
				continue
			}
			m.Edits, m.Add, m.Del, m.Last = m.Edits+a.Edits, m.Add+a.Add, m.Del+a.Del, max(m.Last, a.Last)
			m.Mentioned = m.Mentioned && a.Mentioned
			if a.first < m.first {
				m.first, m.Created = a.first, a.Created
			}
		}
	}
	out := make([]Artifact, 0, len(merged))
	for _, a := range merged {
		if fi, err := os.Stat(a.Path); err == nil && !fi.IsDir() {
			a.Exists, a.Size = true, fi.Size()
		}
		a.InTree = root != "" && strings.HasPrefix(a.Path, root+"/")
		out = append(out, *a)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Last != out[j].Last {
			return out[i].Last > out[j].Last
		}
		return out[i].Path < out[j].Path
	})
	return out
}

// ---- endpoints ----

// paneArtifacts resolves the request's pane to its agent session and lists that session's files.
func (s *server) paneArtifacts(r *http.Request) (TPane, []Artifact, bool) {
	session, pane, err := paneParams(r)
	if err != nil {
		return TPane{}, nil, false
	}
	p, ok := s.term.pane(session, pane)
	if !ok || p.Agent == nil || p.Agent.path == "" {
		return TPane{}, nil, false
	}
	root := ""
	if p.Git != nil {
		root = p.Git.Root
	}
	return p, s.arts.list(p.Agent.path, root), true
}

// paneFiles serves the list of a pane's session files, with the checkout they belong to.
func (s *server) paneFiles(w http.ResponseWriter, r *http.Request) {
	p, files, ok := s.paneArtifacts(r)
	if !ok {
		writeJSON(w, 404, map[string]any{"error": "no session files for this pane"})
		return
	}
	var g GitInfo
	if p.Git != nil {
		g = *p.Git
	}
	writeJSON(w, 200, map[string]any{"files": files, "root": g.Root, "branch": g.Branch, "worktree": g.Worktree})
}

// sessionFile returns ?path= when it is one of the pane session's own files (never a secret path).
func (s *server) sessionFile(r *http.Request) (string, bool) {
	_, files, ok := s.paneArtifacts(r)
	want := r.URL.Query().Get("path")
	found := false
	for _, a := range files {
		found = found || (ok && a.Path == want)
	}
	for _, q := range s.secretPaths() { // a message naming ~/.ssh/… doesn't make it downloadable
		found = found && want != q && !strings.HasPrefix(want, q+"/")
	}
	return want, found
}

// paneFileComments keeps review comments for one of the session's HTML pages in "<page>.comments.json"
// beside it. The page itself runs sandboxed (no storage, no network), so the preview relays its
// comments here by postMessage: GET loads them, POST {"comments": [...]} replaces them.
func (s *server) paneFileComments(w http.ResponseWriter, r *http.Request) {
	page, found := s.sessionFile(r)
	if ext := strings.ToLower(filepath.Ext(page)); !found || (ext != ".html" && ext != ".htm") {
		http.NotFound(w, r)
		return
	}
	store := page + ".comments.json"
	if r.Method == http.MethodGet {
		b, err := os.ReadFile(store)
		if os.IsNotExist(err) {
			writeJSON(w, 200, map[string]any{"comments": []any{}})
			return
		}
		var v struct {
			Comments []json.RawMessage `json:"comments"`
		}
		if err != nil || json.Unmarshal(b, &v) != nil {
			writeJSON(w, 500, map[string]any{"error": "comments file unreadable"})
			return
		}
		writeJSON(w, 200, map[string]any{"comments": v.Comments, "file": store})
		return
	}
	var v struct {
		Comments []json.RawMessage `json:"comments"`
	}
	if err := readJSONN(r, &v, 2<<20); err != nil || v.Comments == nil {
		writeJSON(w, 400, map[string]any{"error": "want {\"comments\": [...]} under 2 MB"})
		return
	}
	b, _ := json.MarshalIndent(map[string]any{"page": page, "saved_at": time.Now().UTC().Format(time.RFC3339), "comments": v.Comments}, "", "  ")
	if err := writeFileAtomic(store, b, 0o644); err != nil { // the page's folder may hold links a repo planted
		writeJSON(w, 500, map[string]any{"error": "could not write the comments file"})
		return
	}
	writeJSON(w, 200, map[string]any{"saved": len(v.Comments), "file": store})
}
