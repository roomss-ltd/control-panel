package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// devinItems is the chat a copy reads as, one "kind:name:text" per item (the model line left out), with its title.
func devinItems(t *testing.T, path string) ([]string, string, [][]byte) {
	t.Helper()
	lines, _ := readFrom(path, 0)
	items, title := parseChat(lines)
	var got []string
	for _, it := range items {
		if it.K != "model" {
			got = append(got, it.K+":"+it.Name+":"+it.Text)
		}
	}
	return got, title, lines
}

// The made-up store (testdata/devin) holds one session whose first turn is in the database file and the rest in its
// log: the copy reads the first turn as a chat (without Devin's setup, the reply it saved twice, or its subagent's
// conversation), then gains the rest on its end once the log is there, the conversation before the compaction kept.
func TestDevinSessionReadsAsAChat(t *testing.T) {
	db := devinStore(t, false)
	c := devinMirrors{dir: filepath.Join(t.TempDir(), "copies")}
	m := c.sync(db, "brisk-otter")
	got, title, first := devinItems(t, m.out)
	want := []string{"user::Fix the login bug", "think::Where is the login code?", "text::Looking around.", "tool:Bash:ls",
		"result::login.go\nmain.go", "tool:Read:/home/u/repo/login.go", "tool:Edit:/home/u/repo/login.go",
		"result::<file-view/>", "result::The file was edited.", "text::Fixed it.", "note::Worked for 7s"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("first turn:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if title != "Fix the login bug" || m.used != 15000 || m.model != "swe-2-high" {
		t.Fatalf("title %q, context %d, model %q", title, m.used, m.model)
	}
	if doing, final := lastTurn(first); !final || doing != "" {
		t.Fatalf("the turn ended: %q %v", doing, final)
	}

	b, _ := os.ReadFile(filepath.Join("testdata", "devin", "sessions.db-wal"))
	os.WriteFile(db+"-wal", b, 0o600)
	m = c.sync(db, "brisk-otter")
	all, title, lines := devinItems(t, m.out)
	if len(lines) <= len(first) || string(lines[len(first)-1]) != string(first[len(first)-1]) {
		t.Fatalf("the copy is added to, not written again: %d lines, then %d", len(first), len(lines))
	}
	more := []string{"user::Now add a test", "tool:Bash:go test ./...", "result::FAIL login_test.go", "note::Compacted",
		"tool:TodoWrite:", "result::Todos updated", "tool:AskUserQuestion:Table test or one case?"}
	if strings.Join(all[len(want):], "|") != strings.Join(more, "|") {
		t.Fatalf("after the log:\n%s\nwant:\n%s", strings.Join(all[len(want):], "\n"), strings.Join(more, "\n"))
	}
	if title != "Fix the login bug and add a test" {
		t.Errorf("title %q: Devin's own, as it renames the session", title)
	}
	if doing, final := lastTurn(lines); final || !strings.HasPrefix(doing, "AskUserQuestion:") {
		t.Errorf("a question waiting on its answer: %q %v", doing, final)
	}
	items, _ := parseChat(lines)
	for _, it := range items {
		if it.K == "result" && it.Err != (it.Text == "FAIL login_test.go") {
			t.Errorf("only the command that exited 1 failed: %+v", it)
		}
	}

	// a panel started after the compaction copies the whole conversation at once, the part before it included
	fresh := devinMirrors{dir: filepath.Join(t.TempDir(), "copies")}
	if got, _, _ := devinItems(t, fresh.sync(db, "brisk-otter").out); strings.Join(got, "|") != strings.Join(all, "|") {
		t.Fatalf("copied at once:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(all, "\n"))
	}
}

// Devin holds a lock on its session (session_locks/<id>.lock beside sessions.db) for as long as it is in it.
func TestDevinSessionFollowsItsLock(t *testing.T) {
	cli := filepath.Join(t.TempDir(), ".local/share/devin/cli")
	os.MkdirAll(filepath.Join(cli, "session_locks"), 0o700)
	f, err := os.Create(filepath.Join(cli, "session_locks", "brisk-otter.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if db, id, ok := devinSession(os.Getpid()); !ok || id != "brisk-otter" || db != filepath.Join(cli, "sessions.db") {
		t.Fatalf("%q %q %v", db, id, ok)
	}
}

// A Devin not in a session yet is an agent with no conversation: its chat opens empty, ready for your first message
// (as a new Claude's, Codex's, omp's or agy's).
func TestANewDevinHasAnEmptyChat(t *testing.T) {
	home := t.TempDir()
	tt := newTermTracker(nil, filepath.Join(home, ".claude/sessions"), newTranscripts(filepath.Join(home, "projects")), &agentsTracker{dir: filepath.Join(home, "status")})
	ag := tt.devinAgent(paneInfo{Agent: "devin", AgentPID: os.Getpid(), Cwd: "/w/app"}, time.Now())
	if ag == nil || ag.agentKind() != "devin" || ag.cp.PID != os.Getpid() || ag.path != "" || ag.cp.Status != "idle" {
		t.Fatalf("a new Devin: %+v", ag)
	}
}

// A pane's Devin is followed through its lock to its session: the chat opens on the copy, and a question waiting on
// its answer makes it ask. Devin's session ids are words ("brisk-otter"), not the UUIDs Claude and Codex use.
func TestADevinInAPaneShowsItsChat(t *testing.T) {
	home := t.TempDir()
	cli := filepath.Join(home, ".local/share/devin/cli")
	os.MkdirAll(filepath.Join(cli, "session_locks"), 0o700)
	for _, f := range []string{"sessions.db", "sessions.db-wal"} {
		b, _ := os.ReadFile(filepath.Join("testdata", "devin", f))
		os.WriteFile(filepath.Join(cli, f), b, 0o600)
	}
	lock, err := os.Create(filepath.Join(cli, "session_locks", "brisk-otter.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	tt := newTermTracker(nil, filepath.Join(home, ".claude/sessions"), newTranscripts(filepath.Join(home, "projects")), &agentsTracker{dir: filepath.Join(home, "status")})
	ag := tt.devinAgent(paneInfo{Agent: "devin", AgentPID: os.Getpid(), Cwd: "/w"}, time.Now())
	if ag.path == "" || ag.cp.SessionID != "brisk-otter" || ag.cp.Cwd != "/home/u/repo" {
		t.Fatalf("the pane's chat: path %q, session %q, cwd %q", ag.path, ag.cp.SessionID, ag.cp.Cwd)
	}
	if ag.cp.Status != "waiting" || ag.tail.title != "Fix the login bug and add a test" || ag.tail.ctx != 15000 {
		t.Fatalf("status %q, title %q, context %d", ag.cp.Status, ag.tail.title, ag.tail.ctx)
	}
}
