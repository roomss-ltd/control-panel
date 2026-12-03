package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Tests of kept code that lived in the feature and thread test files, kept when those files were deleted: pr.go's
// parsePR, the agent model the Terminals page shows (terminals.go) and the zellij socket folder (sys.go).

func TestParsePRCreatedAt(t *testing.T) {
	p, err := parsePR([]byte(`{"number":1,"url":"https://github.com/a/b/pull/1","state":"OPEN","createdAt":"2026-11-08T10:00:00Z"}`))
	if err != nil || p.CreatedAt.Unix() != time.Date(2026, 11, 8, 10, 0, 0, 0, time.UTC).Unix() {
		t.Fatalf("createdAt: %v %v", p.CreatedAt, err)
	}
}

// TAgent.Model is what the transcript's latest real reply ran on: a later synthetic entry or a sidechain doesn't change it.
func TestAgentModelFromTranscript(t *testing.T) {
	dir := t.TempDir()
	claudeDir := filepath.Join(dir, "sessions")
	writeFile(t, filepath.Join(claudeDir, "950.json"), `{"pid":950,"sessionId":"aaaaaaaa-0950","procStart":"7","status":"idle"}`)
	writeFile(t, filepath.Join(dir, "projects", "p", "aaaaaaaa-0950.jsonl"), strings.Join([]string{
		`{"type":"assistant","timestamp":"2026-11-08T10:00:00Z","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":10}}}`,
		`{"type":"assistant","timestamp":"2026-11-08T10:01:00Z","message":{"model":"claude-opus-5-5","usage":{"input_tokens":20}}}`,
		`{"type":"assistant","timestamp":"2026-11-08T10:02:00Z","isSidechain":true,"message":{"model":"claude-haiku-5-5","usage":{"input_tokens":5}}}`,
		`{"type":"assistant","timestamp":"2026-11-08T10:03:00Z","message":{"model":"<synthetic>","usage":{"input_tokens":0}}}`,
	}, "\n")+"\n")
	z, _ := newFakeZellij(map[string]string{"--session s action list-panes": `[{"id":1,"title":"a","tab_id":2,"tab_position":0,"tab_name":"First"}]`})
	tt := newTermTracker(z, claudeDir, newTranscripts(filepath.Join(dir, "projects")), &agentsTracker{dir: filepath.Join(dir, "status")})
	tt.startOf = func(pid int) (procStat, bool) { return procStat{Start: 7, PGRP: pid}, true }
	res := Resources{panes: map[string]paneInfo{"pane:s:1": {Root: 11, Comm: "zsh", Agent: "claude"}}}
	got := tt.update(time.Now(), []string{"s"}, res, func(pid int) string { return map[int]string{950: "pane:s:1"}[pid] }, true)
	a := got.Sessions[0].Tabs[0].Panes[0].Agent
	if a == nil || a.Model != "claude-opus-5-5" {
		t.Fatalf("model: %+v", a)
	}
}

// The panel finds zellij's sessions where zellij puts them: under $TMPDIR (else /tmp), not a fixed /tmp.
func TestSockDirFollowsTmpdir(t *testing.T) {
	d := t.TempDir()
	want := filepath.Join(d, fmt.Sprintf("zellij-%d", os.Getuid()), "contract_version_1")
	os.MkdirAll(want, 0o700)
	t.Setenv("TMPDIR", d)
	t.Setenv("XDG_RUNTIME_DIR", "")
	t.Setenv("ZELLIJ_SOCKET_DIR", "")
	if got := defaultSockDir(); got != want {
		t.Fatalf("socket dir %q, want %q", got, want)
	}
}

// With a systemd login session zellij keeps its sockets under $XDG_RUNTIME_DIR/zellij, not the temp dir.
func TestSockDirFollowsXDGRuntimeDir(t *testing.T) {
	d := t.TempDir()
	want := filepath.Join(d, "zellij", "contract_version_1")
	os.MkdirAll(want, 0o700)
	t.Setenv("XDG_RUNTIME_DIR", d)
	t.Setenv("ZELLIJ_SOCKET_DIR", "")
	if got := defaultSockDir(); got != want {
		t.Fatalf("socket dir %q, want %q", got, want)
	}
}
