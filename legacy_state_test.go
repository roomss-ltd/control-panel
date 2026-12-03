package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// legacyServer starts a panel on the state folder dir, as main does.
func legacyServer(dir string) *server {
	s := newServer(config{addr: "127.0.0.1:0", auditFile: filepath.Join(dir, "audit.jsonl"), ciDir: filepath.Join(dir, "ci"),
		statusDir: filepath.Join(dir, "status"), home: dir, pinFile: filepath.Join(dir, "pin")})
	s.sys.sockDir = filepath.Join(dir, "zellij-sockets")
	os.MkdirAll(s.sys.sockDir, 0o755)
	return s
}

// notes.json as earlier versions of the panel wrote it (made up here, no real state copied): the earlier shape (notes,
// seen, next), plus the fields a later version kept for its threads (floor, ref, exit) and one it never had. The
// current panel loads every note and then keeps the newest 200.
func TestLegacyStateFromDeployedPanel(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().Unix()
	var ns []string
	for i := int64(1); i <= 230; i++ {
		ns = append(ns, fmt.Sprintf(`{"id":%d,"t":%d,"kind":"done","level":"ok","title":"note %d","go":"pane:legacy-w:3"}`, i, now-1000+i, i))
	}
	ns = append(ns, fmt.Sprintf(`{"id":231,"t":%d,"kind":"thread","level":"warn","title":"old thread news","go":"thread:legacy","ref":"x","exit":{"state":"working","tab":"T"}}`, now))
	writeFile(t, filepath.Join(dir, "notes.json"), `{"notes":[`+strings.Join(ns, ",")+`],"seen":200,"next":231,"floor":3,"later":"x"}`)

	s := legacyServer(dir)
	if latest, unread := s.notes.badge(); latest != 231 || unread != 31 || len(s.notes.Notes) != 231 {
		t.Fatalf("loaded: latest %d unread %d notes %d, want every legacy note", latest, unread, len(s.notes.Notes))
	}
	s.notes.mu.Lock()
	x := s.notes.add(time.Now(), "done", "ok", "first after deploy", "", "pane:legacy-w:3")
	id, kept, first := x.ID, len(s.notes.Notes), s.notes.Notes[0].ID
	s.notes.saveLocked()
	s.notes.mu.Unlock()
	if id != 232 || kept != maxNotes || first != 33 {
		t.Fatalf("the first note after the upgrade: id %d, %d kept from #%d; want #232, the newest %d", id, kept, first, maxNotes)
	}
	b, _ := os.ReadFile(filepath.Join(dir, "notes.json"))
	if strings.Contains(string(b), `"floor"`) || strings.Contains(string(b), `"later"`) {
		t.Fatalf("the saved notes keep fields nothing reads: %.300s", b)
	}
}

// threads.json and featsup.json from the removed threads and feature supervisor, left in the state folder: the panel
// starts, runs and saves its own state without reading or rewriting either.
func TestLegacyStateIgnoresThreadsAndFeatsup(t *testing.T) {
	dir := t.TempDir()
	threads := `[{"id":"legacy-done","title":"Shipped","status":"done","team":"legacy-done","plan":[{"text":"Ship it","state":"done"}]}]`
	featsup := `{"holds":5,"future":{"a":1}}`
	writeFile(t, filepath.Join(dir, "threads.json"), threads)
	writeFile(t, filepath.Join(dir, "featsup.json"), featsup)
	old := time.Now().Add(-time.Hour)
	for _, f := range []string{"threads.json", "featsup.json"} {
		os.Chtimes(filepath.Join(dir, f), old, old)
	}

	s := legacyServer(dir)
	s.observeTeams(time.Now(), terms(agentPane(1, "working", ""), agentPane(2, "waiting", "")), CI{}, Resources{})
	s.observeTeams(time.Now(), terms(agentPane(1, "waiting", ""), agentPane(2, "waiting", "")), CI{}, Resources{})
	if latest, _ := s.notes.badge(); latest != 1 {
		t.Fatalf("the notes don't work beside the leftovers: latest %d", latest)
	}
	for f, want := range map[string]string{"threads.json": threads, "featsup.json": featsup} {
		p := filepath.Join(dir, f)
		b, _ := os.ReadFile(p)
		fi, err := os.Stat(p)
		if err != nil || string(b) != want || fi.ModTime().After(old.Add(time.Minute)) {
			t.Fatalf("%s was touched: %v %q", f, err, b)
		}
	}
}
