// Tests for hookstate.go: the event sequences Claude Code 2.1.336 really emitted (recorded on a scratch session and
// scrubbed: times relative, ids made up) folded into states, the merge with Claude's session file, the script the
// hooks run, and the registration in settings.json.

package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// hkSeq is one recorded moment: the events so far, the state and detail they must give.
type hkSeq struct {
	ev            hkEvent
	state, detail string
}

// hkRun feeds a recorded sequence one event at a time and checks the state after each.
func hkRun(t *testing.T, name string, seq []hkSeq) {
	t.Helper()
	var evs []hkEvent
	for i, s := range seq {
		evs = append(evs, s.ev)
		v := hkReduce(evs)
		if s.state == "" {
			continue
		}
		if v.State != s.state || v.Detail != s.detail {
			t.Errorf("%s, after event %d (%s): got %s/%q, want %s/%q", name, i, s.ev.E, v.State, v.Detail, s.state, s.detail)
		}
	}
}

func TestHkReduceRecordedClasses(t *testing.T) {
	const sub = "a0000000000000001" // Claude Code's own suggestion agent, and a real subagent: their events never move the session
	hkRun(t, "a turn with tools", []hkSeq{
		{hkEvent{T: 9444, E: "SessionStart", D: "startup"}, "ready", "Ready"},
		{hkEvent{T: 20964, E: "UserPromptSubmit"}, "working", "Thinking"},
		{hkEvent{T: 22875, E: "PreToolUse", Tool: "Bash", U: "t1", D: "ls -la"}, "working", "Running Bash: ls -la"},
		{hkEvent{T: 23216, E: "PostToolUse", Tool: "Bash", U: "t1", D: "ls -la"}, "working", "Thinking"},
		{hkEvent{T: 25579, E: "PreToolUse", Tool: "Bash", U: "t3", D: "sleep 8 && echo ok"}, "working", "Running Bash: sleep 8 && echo ok"},
		{hkEvent{T: 33652, E: "PostToolUse", Tool: "Bash", U: "t3"}, "working", "Thinking"},
		{hkEvent{T: 34626, E: "Stop"}, "waiting", ""},
		{hkEvent{T: 35735, E: "SubagentStop", A: sub}, "waiting", ""},
		{hkEvent{T: 115209, E: "Notification", N: "idle_prompt"}, "waiting", ""},
	})
	hkRun(t, "a permission, approved", []hkSeq{
		{hkEvent{T: 420963, E: "UserPromptSubmit"}, "working", "Thinking"},
		{hkEvent{T: 422372, E: "PreToolUse", Tool: "Write", U: "w1", D: "report.html"}, "working", "Running Write: report.html"},
		{hkEvent{T: 422467, E: "PermissionRequest", Tool: "Write", D: "report.html"}, "asking", "Needs permission: Write report.html"},
		{hkEvent{T: 428471, E: "Notification", N: "permission_prompt", D: "Claude needs your permission"}, "asking", "Needs permission: Write report.html"},
		{hkEvent{T: 451391, E: "PostToolUse", Tool: "Write", U: "w1"}, "working", "Thinking"},
		{hkEvent{T: 452675, E: "Stop"}, "waiting", ""},
	})
	hkRun(t, "a question (AskUserQuestion)", []hkSeq{
		{hkEvent{T: 483795, E: "UserPromptSubmit"}, "working", "Thinking"},
		{hkEvent{T: 485153, E: "PreToolUse", Tool: "AskUserQuestion", U: "q1", D: "Which colour do you prefer?"}, "asking", "Asked you: Which colour do you prefer?"},
		{hkEvent{T: 485217, E: "PermissionRequest", Tool: "AskUserQuestion", D: "Which colour do you prefer?"}, "asking", "Asked you: Which colour do you prefer?"},
		{hkEvent{T: 491216, E: "Notification", N: "permission_prompt"}, "asking", "Asked you: Which colour do you prefer?"},
		{hkEvent{T: 514628, E: "PostToolUse", Tool: "AskUserQuestion", U: "q1"}, "working", "Thinking"},
		{hkEvent{T: 515720, E: "Stop"}, "waiting", ""},
	})
	hkRun(t, "two background commands", []hkSeq{
		{hkEvent{T: 677043, E: "UserPromptSubmit"}, "working", "Thinking"},
		{hkEvent{T: 678391, E: "PreToolUse", Tool: "Bash", U: "b1", D: "./ticker.sh"}, "working", "Running Bash: ./ticker.sh"},
		{hkEvent{T: 678472, E: "PostToolUse", Tool: "Bash", U: "b1"}, "working", "Thinking"},
		{hkEvent{T: 679678, E: "Stop", BG: []hkTask{{"shell", "Start ticker.sh in the background"}, {"shell", "Start signin.sh in the background"}}}, "background", "Turn over · 2 background commands still running"},
		{hkEvent{T: 739723, E: "Notification", N: "idle_prompt"}, "background", "Turn over · 2 background commands still running"}, // sent though shells run
		{hkEvent{T: 778642, E: "UserPromptSubmit"}, "working", "Thinking"},                                          // one ended: Claude starts a turn itself
		{hkEvent{T: 780260, E: "Stop", BG: []hkTask{{"shell", "Start signin.sh in the background"}}}, "background", "Turn over · 1 background command still running: Start signin.sh in the background"},
		{hkEvent{T: 828742, E: "UserPromptSubmit"}, "working", "Thinking"},
		{hkEvent{T: 829812, E: "Stop"}, "waiting", ""},
	})
	hkRun(t, "a background subagent", []hkSeq{
		{hkEvent{T: 722803, E: "UserPromptSubmit"}, "working", "Thinking"},
		{hkEvent{T: 724972, E: "PreToolUse", Tool: "Agent", U: "g1", D: "Run build.sh and report output"}, "working", "Running Agent: Run build.sh and report output"},
		{hkEvent{T: 725030, E: "PostToolUse", Tool: "Agent", U: "g1"}, "working", "Thinking"},
		{hkEvent{T: 726188, E: "Stop", BG: []hkTask{{"subagent", "Run build.sh and report output"}}}, "background", "Turn over · 1 background agent still running: Run build.sh and report output"},
		{hkEvent{T: 726487, E: "PreToolUse", A: "a1b2c3d4e5f6a7b8c", Tool: "Bash", U: "s1", D: "./build.sh"}, "background", "Turn over · 1 background agent still running: Run build.sh and report output"},
		{hkEvent{T: 816851, E: "PostToolUse", A: "a1b2c3d4e5f6a7b8c", Tool: "Bash", U: "s1"}, "background", "Turn over · 1 background agent still running: Run build.sh and report output"},
		{hkEvent{T: 818354, E: "UserPromptSubmit"}, "working", "Thinking"},
		{hkEvent{T: 820033, E: "Stop"}, "waiting", ""},
	})
	hkRun(t, "an API error", []hkSeq{
		{hkEvent{T: 835270, E: "SessionStart", D: "startup"}, "ready", "Ready"},
		{hkEvent{T: 840718, E: "UserPromptSubmit"}, "working", "Thinking"},
		{hkEvent{T: 841259, E: "StopFailure", Err: "model_not_found"}, "error", "Error: model not found"},
		{hkEvent{T: 901248, E: "Notification", N: "idle_prompt"}, "error", "Error: model not found"},
		{hkEvent{T: 902000, E: "UserPromptSubmit"}, "working", "Thinking"},
		{hkEvent{T: 903000, E: "StopFailure", Err: "rate_limit"}, "error", "Error: rate limited"},
		{hkEvent{T: 904000, E: "StopFailure", Err: "some_new_error"}, "error", "Error: some new error"},
	})
	hkRun(t, "a /compact after an interrupted turn: interrupted it stays", []hkSeq{
		{hkEvent{T: 1, E: "PostToolUseFailure", Tool: "Bash", U: "x1", Intr: true}, "ready", "Interrupted"},
		{hkEvent{T: 2, E: "PreCompact", D: "manual"}, "compacting", "Compacting…"},
		{hkEvent{T: 3, E: "SessionStart", D: "compact"}, "compacting", "Compacting…"},
		{hkEvent{T: 4, E: "PostCompact", D: "manual"}, "ready", "Interrupted"},
	})
	hkRun(t, "a /compact after an Esc the events never saw", []hkSeq{
		{hkEvent{T: 1, E: "UserPromptSubmit"}, "working", "Thinking"},
		{hkEvent{T: 9, E: "PreCompact", D: "manual"}, "compacting", "Compacting…"},
		{hkEvent{T: 20, E: "PostCompact", D: "manual"}, "ready", "Interrupted"},
	})
	hkRun(t, "a manual /compact", []hkSeq{
		{hkEvent{T: 874267, E: "Stop", D: "Want me to merge it?"}, "waiting", ""},
		{hkEvent{T: 874268, E: "PreCompact", D: "manual"}, "compacting", "Compacting…"},
		{hkEvent{T: 888695, E: "SubagentStop", A: "a0000000000000002"}, "compacting", "Compacting…"},
		{hkEvent{T: 888750, E: "SessionStart", D: "compact"}, "compacting", "Compacting…"},
		{hkEvent{T: 888789, E: "PostCompact", D: "manual"}, "waiting", ""},
	})
	hkRun(t, "an idle compaction between turns", []hkSeq{
		{hkEvent{T: 1, E: "Stop", BG: []hkTask{{"shell", "tail the log"}}}, "background", "Turn over · 1 background command still running: tail the log"},
		{hkEvent{T: 2, E: "PreCompact", D: "auto"}, "compacting", "Compacting…"},
		{hkEvent{T: 3, E: "PostCompact", D: "auto"}, "background", "Turn over · 1 background command still running: tail the log"},
	})
	hkRun(t, "an automatic compaction mid-turn", []hkSeq{
		{hkEvent{T: 1, E: "UserPromptSubmit"}, "working", "Thinking"},
		{hkEvent{T: 2, E: "PreCompact", D: "auto"}, "compacting", "Compacting…"},
		{hkEvent{T: 3, E: "PostCompact", D: "auto"}, "working", "Thinking"},
	})
	hkRun(t, "parallel tools", []hkSeq{
		{hkEvent{T: 1, E: "PreToolUse", Tool: "Read", U: "r1", D: "a.go"}, "working", "Running Read: a.go"},
		{hkEvent{T: 2, E: "PreToolUse", Tool: "Bash", U: "r2", D: "go test ./..."}, "working", "Running Bash: go test ./..."},
		{hkEvent{T: 3, E: "PostToolUse", Tool: "Bash", U: "r2"}, "working", "Running Read: a.go"},
		{hkEvent{T: 4, E: "PostToolUseFailure", Tool: "Read", U: "r1"}, "working", "Thinking"},
	})
	hkRun(t, "an interrupt the hook saw, an MCP form, exit", []hkSeq{
		{hkEvent{T: 1, E: "PreToolUse", Tool: "Bash", U: "x1", D: "make"}, "working", "Running Bash: make"},
		{hkEvent{T: 2, E: "PostToolUseFailure", Tool: "Bash", U: "x1", Intr: true}, "ready", "Interrupted"},
		{hkEvent{T: 3, E: "Elicitation", D: "Please provide your username"}, "asking", "Needs your answer: Please provide your username"},
		{hkEvent{T: 4, E: "ElicitationResult"}, "working", "Thinking"},
		{hkEvent{T: 5, E: "PermissionRequest", Tool: "ExitPlanMode"}, "asking", "Asked you to approve its plan"},
		{hkEvent{T: 6, E: "SessionStart", D: "resume"}, "waiting", ""},
		{hkEvent{T: 404283, E: "SessionEnd", D: "prompt_input_exit"}, "exited", "Exited"},
	})
}

// TestHkLast: Claude Code writes the reply to the transcript a moment after the Stop hook; until then the page reads
// the Stop's closing words, so a reply ending in a question is never shown as done with the previous reply's text.
func TestHkLast(t *testing.T) {
	v := hkReduce([]hkEvent{{T: 1000, E: "UserPromptSubmit"}, {T: 3000, E: "Stop", D: "Want me to keep going?"}})
	ag := &agentInfo{cp: claudeProc{Status: "idle", SinceMs: 3010}, tail: tailInfo{claude: "The build is green."}, hook: v}
	if got := hkLast(ag); got != "Want me to keep going?" {
		t.Fatalf("before the transcript has it: %q", got)
	}
	ag.tail.claude = "Lighthouses stand on rocks. … through every storm.\n\nWant me to keep going?"
	if got := hkLast(ag); got != ag.tail.claude {
		t.Fatalf("once it has it, the transcript's own head and tail: %q", got)
	}
	ag.hook = hkReduce([]hkEvent{{T: 3000, E: "Stop", D: "Want me to keep going?"}, {T: 4000, E: "UserPromptSubmit"}})
	if got := hkLast(ag); got != ag.tail.claude {
		t.Fatal("a new turn drops the old closing words")
	}
}

func TestHkReduceSince(t *testing.T) {
	v := hkReduce([]hkEvent{{T: 10_000, E: "UserPromptSubmit"}, {T: 20_000, E: "PreToolUse", Tool: "Bash", U: "1"}, {T: 30_000, E: "Stop"}})
	if v.Since != 30 || v.At != 30_000 {
		t.Fatalf("done since the Stop: got since %d at %d", v.Since, v.At)
	}
	v = hkReduce([]hkEvent{{T: 10_000, E: "UserPromptSubmit"}, {T: 20_000, E: "PreToolUse", Tool: "Bash", U: "1"}})
	if v.Since != 10 || v.At != 20_000 {
		t.Fatalf("working since the prompt, not the latest tool: got since %d at %d", v.Since, v.At)
	}
	v = hkReduce([]hkEvent{{T: 10_000, E: "UserPromptSubmit"}, {T: 20_000, E: "PreToolUse", Tool: "Bash", U: "1"}, {T: 300_000, E: "UserPromptSubmit"}})
	if v.Since != 300 {
		t.Fatalf("a turn an Esc ended leaves the log at working: the next prompt still starts the clock again, got %d", v.Since)
	}
	if v := hkReduce([]hkEvent{{T: 5, E: "Notification", N: "auth_success"}}); v.At != 0 {
		t.Fatalf("an event that says nothing of the state must not count as news: %+v", v)
	}
}

// TestHkWins: the hook state against Claude's session file, as the recordings showed them racing.
func TestHkWins(t *testing.T) {
	cases := []struct {
		name  string
		v     hkView
		cp    claudeProc
		wants bool
	}{
		{"Esc during a tool: no event, the file went idle later", hkView{At: 538031, State: "working"}, claudeProc{Status: "idle", SinceMs: 550901}, false},
		{"Esc on a permission dialog", hkView{At: 470533, State: "asking"}, claudeProc{Status: "idle", SinceMs: 477364}, false},
		{"permission approved: the tool runs, no event yet", hkView{At: 422467, State: "asking"}, claudeProc{Status: "busy", SinceMs: 451337}, false},
		{"the file says the same in its own words, later", hkView{At: 841259, State: "error"}, claudeProc{Status: "idle", SinceMs: 841272}, true},
		{"the Stop with background commands, the file's shell after it", hkView{At: 679678, State: "background"}, claudeProc{Status: "shell", SinceMs: 679720}, true},
		{"background agents: the file stays busy from the turn's start", hkView{At: 726188, State: "background"}, claudeProc{Status: "busy", SinceMs: 722770}, true},
		{"its background commands ended with no turn: the file went idle", hkView{At: 679678, State: "background"}, claudeProc{Status: "idle", SinceMs: 830000}, false},
		{"a tool after the turn began", hkView{At: 22875, State: "working"}, claudeProc{Status: "busy", SinceMs: 20950}, true},
		{"compacting while the file says busy", hkView{At: 874268, State: "compacting"}, claudeProc{Status: "busy", SinceMs: 874258}, true},
		{"no events", hkView{}, claudeProc{Status: "busy"}, false},
	}
	for _, c := range cases {
		if got := c.v.wins(c.cp); got != c.wants {
			t.Errorf("%s: wins = %v, want %v", c.name, got, c.wants)
		}
	}
}

// TestPaneStateFromHooks: what the Terminals page shows once the hook events win, and the fallbacks without them.
func TestPaneStateFromHooks(t *testing.T) {
	now := time.Unix(1796396900, 0)
	in := paneInfo{Root: 11, Comm: "zsh", Agent: "claude", Output: now.Unix()}
	ms := now.UnixMilli()
	cases := []struct {
		name          string
		ag            *agentInfo
		in            paneInfo
		state, detail string
	}{
		{"running a tool", &agentInfo{cp: claudeProc{Status: "busy", SinceMs: ms - 9000}, hook: hkView{At: ms - 1000, State: "working", Detail: "Running Bash: go test ./...", Since: now.Unix() - 9}},
			in, "working", "Running Bash: go test ./..."},
		{"done: its title, as before", &agentInfo{cp: claudeProc{Status: "idle", SinceMs: ms - 900}, tail: tailInfo{title: "Fix CI"}, hook: hkView{At: ms - 1000, State: "waiting"}},
			in, "waiting", "Fix CI"},
		{"failed", &agentInfo{cp: claudeProc{Status: "idle", SinceMs: ms - 900}, hook: hkView{At: ms - 1000, State: "error", Detail: "Error: rate limited"}},
			in, "error", "Error: rate limited"},
		{"a long silent tool, idle CPU: stalled", &agentInfo{cp: claudeProc{Status: "busy", SinceMs: ms - 3600_000}, tail: tailInfo{mtime: now.Add(-time.Hour)}, hook: hkView{At: ms - 1800_000, State: "working", Detail: "Running Bash: x"}},
			paneInfo{Agent: "claude", Output: now.Unix() - 1800, CPU: 0.1}, "stalled", "No activity for 30m"},
		{"between turns on a background agent, the file still busy", &agentInfo{cp: claudeProc{Status: "busy", SinceMs: ms - 9000}, hook: hkView{At: ms - 5000, State: "background", Detail: "Turn over · 1 background agent still running"}},
			in, "background", "Turn over · 1 background agent still running"},
		{"Esc during a tool: the file went idle with no Stop", &agentInfo{cp: claudeProc{Status: "idle", SinceMs: ms - 100}, path: "/x.jsonl", tail: tailInfo{doing: "Interrupted", final: true, title: "Fix CI"}, hook: hkView{At: ms - 5000, State: "working", Detail: "Running Bash: make"}},
			in, "ready", "Interrupted"},
		{"Esc while it thinks: no Stop, and nothing in the transcript yet", &agentInfo{cp: claudeProc{Status: "idle", SinceMs: ms - 100}, path: "/x.jsonl", tail: tailInfo{final: true, title: "Fix CI"}, hook: hkView{At: ms - 3000, State: "working", Detail: "Thinking"}},
			in, "ready", "Interrupted"},
		{"Esc on a permission dialog", &agentInfo{cp: claudeProc{Status: "idle", SinceMs: ms - 100}, hook: hkView{At: ms - 7000, State: "asking", Detail: "Needs permission: Write notes.txt"}},
			in, "ready", "Interrupted"},
		{"its background commands ended without a turn", &agentInfo{cp: claudeProc{Status: "idle", SinceMs: ms - 100}, tail: tailInfo{title: "Fix CI"}, hook: hkView{At: ms - 90000, State: "background", Detail: "Waiting on 1 background command"}},
			in, "waiting", "Fix CI"},
		{"no hooks: busy but its turn is over, background agents run", &agentInfo{cp: claudeProc{Status: "busy"}, path: "/x.jsonl", tail: tailInfo{final: true}, subs: []Subagent{{ID: "a", BG: true}, {ID: "b", BG: true}}},
			in, "background", "Turn over · 2 background agents still running"},
	}
	for _, c := range cases {
		if _, state, det, _ := paneState(zPane{}, c.in, c.ag, nil, nil, now, 0); state != c.state || det != c.detail {
			t.Errorf("%s: got %s/%q, want %s/%q", c.name, state, det, c.state, c.detail)
		}
	}
}

// TestHkLogView reads a log the way the script writes it: a cut first line after a trim is skipped, a change is read.
func TestHkLogView(t *testing.T) {
	dir := t.TempDir()
	sid := "0c9e6a2f-7d41-4f4e-9a15-3f4f7c2b8d10"
	p := filepath.Join(dir, sid+".jsonl")
	writeFile(t, p, `"e":"Stop"}`+"\n"+`{"t":1000,"e":"UserPromptSubmit"}`+"\n"+`{"t":2000,"e":"PreToolUse","tool":"Bash","u":"1","d":"go vet ."}`+"\n")
	h := &hkLog{dir: dir}
	now := time.Now()
	if v := h.view(sid, now); v.State != "working" || v.Detail != "Running Bash: go vet ." {
		t.Fatalf("got %+v", v)
	}
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(`{"t":3000,"e":"Stop","bg":[{"k":"monitor","d":"tail the log"},{"k":"subagent","d":"x"}]}` + "\n")
	f.Close()
	os.Chtimes(p, now, now.Add(time.Second))
	if v := h.view(sid, now); v.State != "background" || v.Detail != "Turn over · 1 background command and 1 agent still running" {
		t.Fatalf("after a Stop: got %+v", v)
	}
	if v := h.view("../etc/passwd", now); v.At != 0 {
		t.Fatal("a session id that isn't one must never reach a path")
	}
}

// TestHkScript runs the hook script itself on the JSON Claude Code sends: one short line per event in the session's
// file, nothing on stdout, exit 0 whatever comes in, and no logging outside zellij.
func TestHkScript(t *testing.T) {
	if _, err := exec.LookPath("jq"); err != nil {
		t.Skip("jq not installed")
	}
	state := t.TempDir()
	settings := filepath.Join(t.TempDir(), "settings.json")
	if _, err := hkInstall(settings, state); err != nil {
		t.Fatal(err)
	}
	script, dir := hkPaths(state)
	sid := "11111111-2222-4333-8444-555555555555"
	run := func(input string, zellij bool) string {
		t.Helper()
		c := exec.Command("sh", "-c", hkCommand(script))
		c.Env = []string{"PATH=" + os.Getenv("PATH")}
		if zellij {
			c.Env = append(c.Env, "ZELLIJ_SESSION_NAME=s")
		}
		c.Stdin = strings.NewReader(input)
		var out, errb bytes.Buffer
		c.Stdout, c.Stderr = &out, &errb
		if err := c.Run(); err != nil {
			t.Fatalf("exit: %v (%s)", err, errb.String())
		}
		return out.String()
	}
	big := strings.Repeat("x", 1<<20) // a megabyte tool output: never stored
	inputs := []string{
		`{"session_id":"` + sid + `","hook_event_name":"UserPromptSubmit","prompt":"secret prompt text"}`,
		`{"session_id":"` + sid + `","hook_event_name":"PreToolUse","tool_name":"Bash","tool_use_id":"toolu_1","tool_input":{"command":"go test ./...\necho more","description":"Run the tests"}}`,
		`{"session_id":"` + sid + `","hook_event_name":"PostToolUse","tool_name":"Bash","tool_use_id":"toolu_1","tool_input":{"command":"go test"},"tool_response":{"stdout":"` + big + `"}}`,
		`{"session_id":"` + sid + `","hook_event_name":"PermissionRequest","tool_name":"Write","tool_input":{"file_path":"/w/report.html","content":"<h1>hi</h1>"}}`,
		`{"session_id":"` + sid + `","hook_event_name":"PreToolUse","tool_name":"AskUserQuestion","tool_use_id":"toolu_2","tool_input":{"questions":[{"question":"Which colour?","options":[]}]}}`,
		`{"session_id":"` + sid + `","hook_event_name":"Notification","notification_type":"permission_prompt","message":"Claude needs your permission"}`,
		`{"session_id":"` + sid + `","hook_event_name":"Stop","stop_hook_active":false,"last_assistant_message":"I renamed the files.\n\nShould I also update the imports?\n","background_tasks":[{"id":"1","type":"shell","status":"running","description":"Start signin.sh","command":"./signin.sh"},{"id":"2","type":"shell","status":"completed","description":"old"}]}`,
		`{"session_id":"` + sid + `","hook_event_name":"StopFailure","error":"rate_limit","error_details":"429 Too Many Requests"}`,
		`{"session_id":"` + sid + `","hook_event_name":"PreToolUse","agent_id":"agent-1","tool_name":"Bash","tool_use_id":"toolu_3","tool_input":{"command":"ls"}}`,
		`{"session_id":"../../etc/x","hook_event_name":"Stop"}`,
		`not json at all`,
		``,
	}
	for _, in := range inputs {
		if out := run(in, true); out != "" {
			t.Fatalf("the hook printed %q: a UserPromptSubmit hook's stdout reaches the model", out)
		}
	}
	if run(`{"session_id":"`+sid+`","hook_event_name":"Stop"}`, false) != "" {
		t.Fatal("printed outside zellij")
	}
	b, err := os.ReadFile(filepath.Join(dir, sid+".jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(b, []byte("secret prompt")) || bytes.Contains(b, []byte("xxxx")) || bytes.Contains(b, []byte("<h1>")) || bytes.Contains(b, []byte("echo more")) {
		t.Fatalf("the log kept a prompt, a tool's output or input:\n%s", b)
	}
	var evs []hkEvent
	for _, l := range bytes.Split(bytes.TrimSpace(b), []byte("\n")) {
		var e hkEvent
		if err := json.Unmarshal(l, &e); err != nil {
			t.Fatalf("bad line %q: %v", l, err)
		}
		evs = append(evs, e)
	}
	if len(evs) != 8 {
		t.Fatalf("want 8 events (a subagent's, the stray id and the garbage dropped, the Stop outside zellij unlogged), got %d:\n%s", len(evs), b)
	}
	want := []hkEvent{
		{E: "UserPromptSubmit"},
		{E: "PreToolUse", Tool: "Bash", U: "toolu_1", D: "go test ./..."},
		{E: "PostToolUse", Tool: "Bash", U: "toolu_1", D: "go test"},
		{E: "PermissionRequest", Tool: "Write", D: "report.html"},
		{E: "PreToolUse", Tool: "AskUserQuestion", U: "toolu_2", D: "Which colour?"},
		{E: "Notification", N: "permission_prompt", D: "Claude needs your permission"},
		{E: "Stop", D: "Should I also update the imports?", BG: []hkTask{{"shell", "Start signin.sh"}}},
		{E: "StopFailure", Err: "rate_limit", D: "429 Too Many Requests"},
	}
	for i, w := range want {
		e := evs[i]
		if e.T < time.Now().Add(-time.Minute).UnixMilli() {
			t.Errorf("event %d: time %d is not now in ms", i, e.T)
		}
		e.T = 0
		if b1, _ := json.Marshal(e); string(b1) != func() string { b2, _ := json.Marshal(w); return string(b2) }() {
			t.Errorf("event %d: got %s, want %s", i, b1, func() string { b2, _ := json.Marshal(w); return string(b2) }())
		}
	}
	if out := run(`{"session_id":"`+sid+`","hook_event_name":"Stop"}`, true); out != "" {
		t.Fatal(out)
	}
	if b2, _ := os.ReadFile(filepath.Join(dir, sid+".jsonl")); !bytes.HasSuffix(b2, []byte(`"e":"Stop"}`+"\n")) {
		t.Fatalf("a Stop with no reply text is still logged: %s", b2[len(b2)-60:])
	}
	os.Remove(script)
	if out := run(`{"session_id":"`+sid+`","hook_event_name":"Stop"}`, true); out != "" {
		t.Fatalf("with the script gone the hook must still exit 0 silently, got %q", out)
	}
}

// TestHkInstall merges into a settings file that has the owner's own hooks and other keys: theirs stay, in their
// order; a second run changes nothing; remove takes back exactly what install added.
func TestHkInstall(t *testing.T) {
	state := t.TempDir()
	settings := filepath.Join(t.TempDir(), "settings.json")
	owner := `{
  "model": "some-model",
  "hooks": {
    "PreToolUse": [ { "hooks": [ { "type": "command", "command": "/home/owner/zj-hook.sh" } ] } ],
    "UserPromptSubmit": [ { "hooks": [ { "type": "command", "command": "/opt/panel/control-panel btw-hook" } ] } ],
    "Stop": [ { "matcher": "", "hooks": [ { "type": "command", "command": "/home/owner/zj-hook.sh" }, { "type": "command", "command": "'/old/state/cp-state-hook.sh'" } ] } ]
  },
  "theme": "auto"
}`
	writeFile(t, settings, owner)
	changed, err := hkInstall(settings, state)
	if err != nil || !changed {
		t.Fatalf("install: %v %v", changed, err)
	}
	b, _ := os.ReadFile(settings)
	var got struct {
		Model string
		Hooks map[string][]struct {
			Matcher *string
			Hooks   []struct {
				Type, Command string
				Timeout       int
			}
		}
	}
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	script, _ := hkPaths(state)
	for _, ev := range hkEvents {
		n := 0
		for _, g := range got.Hooks[ev] {
			for _, h := range g.Hooks {
				if h.Command == hkCommand(script) && h.Type == "command" && h.Timeout == 5 {
					n++
				}
			}
		}
		if n != 1 {
			t.Errorf("%s: the panel's hook is there %d times", ev, n)
		}
	}
	if s := string(b); !strings.Contains(s, "/home/owner/zj-hook.sh") || !strings.Contains(s, "btw-hook") || strings.Contains(s, "/old/state/") ||
		strings.Index(s, `"model"`) > strings.Index(s, `"hooks"`) || strings.Index(s, `"hooks"`) > strings.Index(s, `"theme"`) ||
		strings.Index(s, `"PreToolUse"`) > strings.Index(s, `"UserPromptSubmit"`) {
		t.Fatalf("the owner's hooks, keys and their order must stay; the old panel entry goes:\n%s", s)
	}
	if len(got.Hooks["Stop"]) != 2 || got.Hooks["Stop"][0].Matcher == nil || len(got.Hooks["Stop"][0].Hooks) != 1 {
		t.Fatalf("the owner's Stop group keeps its matcher and its own hook: %+v", got.Hooks["Stop"])
	}
	if baks, _ := filepath.Glob(settings + ".bak-cp-*"); len(baks) != 1 {
		t.Fatalf("backups: %v", baks)
	} else if bk, _ := os.ReadFile(baks[0]); string(bk) != owner {
		t.Fatal("the backup is not the file as it was")
	}
	if fi, err := os.Stat(script); err != nil || fi.Mode().Perm()&0o100 == 0 {
		t.Fatalf("script: %v %v", fi, err)
	}
	if changed, err := hkInstall(settings, state); err != nil || changed {
		t.Fatalf("a second install must change nothing: %v %v", changed, err)
	}
	if changed, err := hkRemove(settings, state); err != nil || !changed {
		t.Fatalf("remove: %v %v", changed, err)
	}
	b, _ = os.ReadFile(settings)
	if strings.Contains(string(b), hkScriptName) || !strings.Contains(string(b), "/home/owner/zj-hook.sh") || !strings.Contains(string(b), "btw-hook") {
		t.Fatalf("remove: \n%s", b)
	}
	if _, err := os.Stat(script); err == nil {
		t.Fatal("remove leaves the script")
	}
	var after map[string]map[string]json.RawMessage
	json.Unmarshal(b, &after)
	if _, ok := after["hooks"]["SessionEnd"]; ok {
		t.Fatal("an event list that held only the panel's hook must go")
	}
	writeFile(t, settings, "{ not json")
	if _, err := hkInstall(settings, state); err == nil {
		t.Fatal("a settings file that doesn't parse must be left alone, with an error")
	}
	if b, _ := os.ReadFile(settings); string(b) != "{ not json" {
		t.Fatal("it was touched")
	}
	fresh := filepath.Join(t.TempDir(), "new.json")
	if changed, err := hkInstall(fresh, state); err != nil || !changed {
		t.Fatalf("a missing settings file is created: %v %v", changed, err)
	}
}
