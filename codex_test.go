package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestCodexRolloutReadsAsAChat(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "rollout.jsonl")
	rollout := []string{
		`{"timestamp":"2026-10-30T10:00:00.000Z","type":"session_meta","payload":{"id":"0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b","cwd":"/work/app","cli_version":"0.156.1"}}`,
		`{"timestamp":"2026-10-30T10:00:00.100Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>cwd</environment_context>"}]}}`,
		`{"timestamp":"2026-10-30T10:00:01.000Z","type":"turn_context","payload":{"cwd":"/work/app","model":"gpt-6-astra","summary":"none","collaboration_mode":{"mode":"default","settings":{"model":"gpt-6-astra","reasoning_effort":"high"}}}}`,
		`{"timestamp":"2026-10-30T10:00:01.000Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-10-30T10:00:01.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for /work/app\n\nbe nice"}]}}`,
		`{"timestamp":"2026-10-30T10:00:01.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"fix the failing test"}]}}`,
		`{"timestamp":"2026-10-30T10:00:02.000Z","type":"response_item","payload":{"type":"reasoning","summary":[],"encrypted_content":"x"}}`,
		`{"timestamp":"2026-10-30T10:00:03.000Z","type":"response_item","payload":{"type":"reasoning","summary":[{"type":"summary_text","text":"**Looking at tests**"}],"encrypted_content":"x"}}`,
		`{"timestamp":"2026-10-30T10:00:04.000Z","type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"go test ./...\",\"workdir\":\"/work/app\"}","call_id":"call_1"}}`,
		`{"timestamp":"2026-10-30T10:00:09.000Z","type":"response_item","payload":{"type":"function_call_output","call_id":"call_1","output":"Process exited with code 1\nOutput:\nFAIL x"}}`,
		`{"timestamp":"2026-10-30T10:00:10.000Z","type":"response_item","payload":{"type":"custom_tool_call","status":"completed","call_id":"call_2","name":"apply_patch","input":"*** Begin Patch\n*** Update File: x.go\n@@\n a := 1\n-b := 2\n+b := 3\n*** End Patch"}}`,
		`{"timestamp":"2026-10-30T10:00:10.500Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call_2","output":"Success. Updated the following files:\nM x.go"}}`,
		`{"timestamp":"2026-10-30T10:00:11.000Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":41000},"model_context_window":272000}}}`,
		`{"timestamp":"2026-10-30T10:00:12.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Fixed: b is 3 now."}]}}`,
		`{"timestamp":"2026-10-30T10:00:12.000Z","type":"event_msg","payload":{"type":"agent_message","message":"Fixed: b is 3 now."}}`,
	}
	os.WriteFile(src, []byte(strings.Join(rollout, "\n")+"\n"), 0o600)
	c := codexMirrors{dir: filepath.Join(dir, "copies")}
	m := c.sync(src, filepath.Join(dir, "copies", "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl"))
	if m.cwd != "/work/app" || m.model != "gpt-6-astra" || m.used != 41000 || m.window != 272000 {
		t.Fatalf("state: %+v", m)
	}
	lines, _ := readFrom(m.out, 0)
	if _, final := lastTurn(lines); final {
		t.Fatal("the turn is still going")
	}
	items, title := parseChat(lines)
	if title != "fix the failing test" {
		t.Errorf("title %q", title)
	}
	var got []string
	for _, it := range items {
		got = append(got, it.K+":"+it.Name+":"+it.Text)
	}
	want := []string{"user::fix the failing test", "model:high:gpt-6-astra", "think::**Looking at tests**", "tool:Bash:go test ./...",
		"result::Process exited with code 1\nOutput:\nFAIL x", "tool:Edit:x.go", "result::Success. Updated the following files:\nM x.go", "text::Fixed: b is 3 now."}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("items:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if !items[4].Err || items[6].Err {
		t.Error("only the failed command is an error")
	}
	if items[5].Add != 1 || items[5].Del != 1 {
		t.Errorf("the patch's diff: %+v", items[5])
	}

	// the turn ends: only the new entries are copied, and the chat says it's over
	f, _ := os.OpenFile(src, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(`{"timestamp":"2026-10-30T10:00:13.000Z","type":"event_msg","payload":{"type":"task_complete","last_agent_message":"Fixed"}}` + "\n")
	f.Close()
	c.sync(src, filepath.Join(dir, "copies", "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl"))
	lines, _ = readFrom(m.out, 0)
	if _, final := lastTurn(lines); !final {
		t.Fatal("the turn ended")
	}
	items, _ = parseChat(lines)
	if n := len(items); n != len(want)+1 || items[n-1].Text != "Worked for 12s" {
		t.Fatalf("after the turn: %d items, last %+v", n, items[n-1])
	}
}

func TestCodexMenusReadOffItsScreen(t *testing.T) {
	models := "› /model\n  Select Model and Effort\n› 1. GPT-6-Astra (current)\n  2. GPT-6-Sol\n  3. GPT-6-Luna\n  enter select · esc back\n"
	rows, at, ok := codexMenu(models, "Select Model and Effort")
	if !ok || at != 0 || len(rows) != 3 || codexRow(rows, "GPT-6-Sol") != 1 || codexRow(rows, "GPT-6") != 0 {
		t.Fatalf("models: %q at %d", rows, at)
	}
	levels := "  Select Reasoning Level for GPT-6-Astra\n  1. Low               Fast responses with\n                       lighter reasoning\n› 2. Medium (default)  Balances speed and\n  3. High              Greater reasoning depth\n  4. Extra high        Extra high reasoning\n  5. More reasoning…   Max and Ultra consume\n  enter default · s session · esc back\n"
	rows, at, ok = codexMenu(levels, "Select Reasoning Level")
	if !ok || at != 1 || codexRow(rows, codexLevel["xhigh"][0]) != 3 || codexRow(rows, codexLevel["ultra"][0]) != 4 {
		t.Fatalf("levels: %q at %d", rows, at)
	}
	if _, _, ok := codexMenu("› Ask Codex to do anything", "Select Reasoning Level"); ok {
		t.Fatal("no menu on screen")
	}
}

func TestAFileACommandWroteIsTheSessionsFile(t *testing.T) {
	dir := t.TempDir()
	made, read := filepath.Join(dir, "plan.html"), filepath.Join(dir, "old.md")
	os.WriteFile(made, []byte("<h1>plan</h1>"), 0o600)
	os.WriteFile(read, []byte("# old"), 0o600)
	old := time.Now().Add(-2 * time.Hour)
	os.Chtimes(read, old, old)
	ts := time.Now().UTC().Format(time.RFC3339)
	tr := filepath.Join(dir, "s.jsonl")
	os.WriteFile(tr, []byte(`{"type":"assistant","timestamp":"`+ts+`","cwd":"`+dir+`","message":{"content":[{"type":"tool_use","id":"x","name":"Bash","input":{"command":"cat old.md > /dev/null; cat > plan.html <<'EOF'\n<h1>plan</h1>\nEOF"}}]}}`+"\n"), 0o600)
	c := artifactCache{scans: map[string]*artScan{}}
	files := c.scan(tr)
	if a := files[made]; a == nil || !a.Created || a.Mentioned {
		t.Fatalf("the file it wrote: %+v", a)
	}
	if files[read] != nil {
		t.Fatal("a file it only read is not its file")
	}
}

// An edit a code-mode script made comes as a FileChange: each file shows as a Write or an Edit with its diff.
func TestCodexFileChangeShowsItsDiff(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "rollout.jsonl")
	rollout := []string{
		`{"timestamp":"2026-10-30T10:00:00.000Z","type":"session_meta","payload":{"id":"0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c","cwd":"/work/app"}}`,
		`{"timestamp":"2026-10-30T10:00:01.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"edit them"}]}}`,
		`{"timestamp":"2026-10-30T10:00:02.000Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"FileChange","id":"exec-1","changes":{"/w/b.go":{"type":"update","unified_diff":"@@ -1,2 +1,2 @@\n a := 1\n-b := 2\n+b := 3\n"},"/w/a.txt":{"type":"add","content":"hi\n"}}}}}`,
	}
	os.WriteFile(src, []byte(strings.Join(rollout, "\n")+"\n"), 0o600)
	c := codexMirrors{dir: filepath.Join(dir, "copies")}
	m := c.sync(src, filepath.Join(dir, "copies", "x.jsonl"))
	lines, _ := readFrom(m.out, 0)
	items, _ := parseChat(lines)
	var got []string
	for _, it := range items {
		if it.K == "tool" {
			got = append(got, it.Name+":"+it.Path)
		}
	}
	if strings.Join(got, "|") != "Write:/w/a.txt|Edit:/w/b.go" {
		t.Fatalf("tools: %v", got)
	}
}

// A newer Codex runs its conversations in one shared daemon: each pane gets the thread its title names, else the
// first one started in its folder since its Codex started that no other pane has.
func TestCodexAssignTellsThePanesApart(t *testing.T) {
	threads := []codexMeta{
		{id: "a1", cwd: "/w/app", created: 103},
		{id: "b1", cwd: "/w/app", created: 203},
		{id: "s1", cwd: "/w/app", created: 150, sub: true}, // a subagent's: never a pane's own
		{id: "x1", cwd: "/w/other", created: 205},
		{id: "old", cwd: "/w/app", created: 10}, // resumed
	}
	names := map[string]string{"a1": "Fix the build", "f": "Fix", "old": "Plan the release", "s1": "helper"}
	threads = append(threads, codexMeta{id: "f", cwd: "/w/else", created: 5})
	cases := []struct {
		name   string
		panes  []codexPane
		expect map[string]string
	}{
		{"named and unnamed", []codexPane{{key: "b", cwd: "/w/app", since: 200, title: "⠸ app"}, {key: "a", cwd: "/w/app", since: 100, title: "⠸ Fix the build | app"}},
			map[string]string{"a": "a1", "b": "b1"}},
		{"neither named yet: by start", []codexPane{{key: "b", cwd: "/w/app", since: 200}, {key: "a", cwd: "/w/app", since: 100}},
			map[string]string{"a": "a1", "b": "b1"}},
		{"a resumed thread, by its name", []codexPane{{key: "a", cwd: "/w/app", since: 300, title: "Plan the release | app"}},
			map[string]string{"a": "old"}},
		{"a newer Codex takes nothing older", []codexPane{{key: "c", cwd: "/w/app", since: 250}}, map[string]string{}},
	}
	for _, c := range cases {
		got := codexAssign(c.panes, threads, names)
		if len(got) != len(c.expect) {
			t.Errorf("%s: %v", c.name, got)
		}
		for k, v := range c.expect {
			if got[k] != v {
				t.Errorf("%s: %s got %q, want %q", c.name, k, got[k], v)
			}
		}
	}
}

// The daemon holds the rollouts open, not the pane's Codex: the pane still gets its own, and its subagents'.
func TestCodexThreadsFromTheDaemon(t *testing.T) {
	home, work := t.TempDir(), t.TempDir()
	tui := exec.Command("sleep", "30") // the pane's Codex: no rollout of its own
	tui.Dir = work
	if err := tui.Start(); err != nil {
		t.Fatal(err)
	}
	defer tui.Process.Kill()
	time.Sleep(50 * time.Millisecond)
	day := filepath.Join(home, ".codex/sessions/2026/12/01")
	os.MkdirAll(day, 0o700)
	open := func(id, meta string) *os.File { // held open by this process, the daemon
		p := filepath.Join(day, "rollout-2026-12-01T10-00-00-"+id+".jsonl")
		os.WriteFile(p, []byte(`{"timestamp":"2026-12-01T10:00:01Z","type":"session_meta","payload":{`+meta+`}}`+"\n"), 0o600)
		f, err := os.Open(p)
		if err != nil {
			t.Fatal(err)
		}
		return f
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	main, sub := "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a60", "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a61"
	defer open(main, `"id":"`+main+`","cwd":"`+work+`","timestamp":"`+now+`","thread_source":"user"`).Close()
	defer open(sub, `"id":"`+sub+`","cwd":"`+work+`","timestamp":"`+now+`","thread_source":"subagent"`).Close()
	os.MkdirAll(filepath.Join(home, ".codex/app-server-daemon"), 0o700)
	os.WriteFile(filepath.Join(home, ".codex/app-server-daemon/daemon.pid"), []byte(`{"pid":`+strconv.Itoa(os.Getpid())+`}`), 0o600)

	tt := newTermTracker(nil, filepath.Join(home, ".claude/sessions"), newTranscripts(filepath.Join(home, "projects")), &agentsTracker{dir: filepath.Join(home, "status")})
	panes := map[string]paneInfo{"pane:dev-1:3": {Agent: "codex", AgentPID: tui.Process.Pid}}
	rs := tt.codexThreads(panes)["pane:dev-1:3"]
	if len(rs) != 1 || rs[0].id != main {
		t.Fatalf("the pane's thread: %+v", rs)
	}
	// the main thread's copy recorded starting the subagent: its rollout comes too
	subs := filepath.Join(tt.codex.dir, main, "subagents")
	os.MkdirAll(subs, 0o700)
	os.WriteFile(filepath.Join(subs, "agent-"+sub+".meta.json"), []byte(`{}`), 0o600)
	if rs = tt.codexThreads(panes)["pane:dev-1:3"]; len(rs) != 2 || rs[0].id != main || rs[1].id != sub {
		t.Fatalf("with its subagent: %+v", rs)
	}
}

// Codex writes its rollout with your first message: until then it is an agent with no conversation yet, whose chat
// opens empty, ready for that message (as a new Claude's, omp's or agy's).
func TestANewCodexHasAnEmptyChat(t *testing.T) {
	home := t.TempDir()
	tt := newTermTracker(nil, filepath.Join(home, ".claude/sessions"), newTranscripts(filepath.Join(home, "projects")), &agentsTracker{dir: filepath.Join(home, "status")})
	ag := tt.codexAgent(paneInfo{Agent: "codex", AgentPID: os.Getpid(), Cwd: "/w/app"}, nil, nil, time.Now())
	if ag == nil || ag.kind != "codex" || ag.cp.PID != os.Getpid() || ag.path != "" || ag.cp.Status != "idle" {
		t.Fatalf("a new Codex: %+v", ag)
	}
}

// The chat's model menu lists what Codex's own picker lists: its cache, hidden models left out, in its order, each
// with the levels the panel can pick and its default.
func TestCodexModelListIsCodexsOwn(t *testing.T) {
	p := filepath.Join(t.TempDir(), "models_cache.json")
	lv := func(es ...string) string {
		var out []string
		for _, e := range es {
			out = append(out, `{"effort":"`+e+`","description":"x"}`)
		}
		return "[" + strings.Join(out, ",") + "]"
	}
	os.WriteFile(p, []byte(`{"etag":"x","models":[
		{"slug":"gpt-7-luna","display_name":"GPT-7-Luna","description":"Fast","visibility":"list","priority":3,"default_reasoning_level":"medium","supported_reasoning_levels":`+lv("low", "medium", "high")+`},
		{"slug":"gpt-7-astra","display_name":"GPT-7-Astra","description":"Most capable","visibility":"list","priority":1,"default_reasoning_level":"medium","supported_reasoning_levels":`+lv("low", "medium", "high", "xhigh", "max", "ultra", "persistent")+`},
		{"slug":"gpt-auto-review","display_name":"Auto Review","visibility":"hide","priority":2,"supported_reasoning_levels":`+lv("low")+`}]}`), 0o600)
	got := codexModelList(p)
	if len(got) != 2 || got[0]["id"] != "gpt-7-astra" || got[0]["name"] != "GPT-7-Astra" || got[0]["def"] != "medium" || got[1]["id"] != "gpt-7-luna" {
		t.Fatalf("%v", got)
	}
	if e := strings.Join(got[0]["efforts"].([]string), ","); e != "low,medium,high,xhigh,max,ultra" { // not a level it can't pick
		t.Fatalf("efforts %s", e)
	}
	if len(codexModelList(filepath.Join(t.TempDir(), "none.json"))) != 0 {
		t.Fatal("no cache: no list")
	}
}

// A newer Codex says its model and level in thread_settings_applied (the level null: the model's default); its
// turn_context no longer carries a level, so a later turn keeps the one set.
func TestCodexLevelFromItsThreadSettings(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "rollout.jsonl")
	settings := func(lv string) string {
		return `{"timestamp":"2026-12-01T10:00:00.200Z","type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"gpt-7-astra","collaboration_mode":{"mode":"default","settings":{"model":"gpt-7-astra","reasoning_effort":` + lv + `}}}}}`
	}
	rollout := []string{
		`{"timestamp":"2026-12-01T10:00:00.000Z","type":"session_meta","payload":{"id":"0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a70","cwd":"/work/app"}}`,
		`{"timestamp":"2026-12-01T10:00:00.100Z","type":"turn_context","payload":{"cwd":"/work/app","model":"gpt-7-astra","summary":"auto"}}`,
		settings(`null`),
		`{"timestamp":"2026-12-01T10:00:01.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"go"}]}}`,
		`{"timestamp":"2026-12-01T10:00:02.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"one"}]}}`,
		settings(`"high"`),
		`{"timestamp":"2026-12-01T10:00:03.000Z","type":"turn_context","payload":{"cwd":"/work/app","model":"gpt-7-astra","summary":"auto"}}`,
		`{"timestamp":"2026-12-01T10:00:04.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"two"}]}}`,
	}
	os.WriteFile(src, []byte(strings.Join(rollout, "\n")+"\n"), 0o600)
	c := codexMirrors{dir: filepath.Join(dir, "copies")}
	m := c.sync(src, filepath.Join(dir, "copies", "x.jsonl"))
	if m.model != "gpt-7-astra" || m.effort != "high" {
		t.Fatalf("model %q effort %q", m.model, m.effort)
	}
	lines, _ := readFrom(m.out, 0)
	items, _ := parseChat(lines)
	var models []string
	for _, it := range items {
		if it.K == "model" {
			models = append(models, it.Name+":"+it.Text)
		}
	}
	if strings.Join(models, "|") != ":gpt-7-astra|high:gpt-7-astra" {
		t.Fatalf("model items: %v", models)
	}
}

// Codex takes keys typed in a rush, and an Enter right after them, as a paste: the Enter must wait, or /model
// stays typed in its box and no menu opens. A switch that fails leaves nothing typed there.
func TestCodexPickWaitsBeforeEnter(t *testing.T) {
	e := newTestServer(t)
	f := e.fakeZ(map[string]string{})
	const (
		box    = "› Ask Codex to do anything\n"
		typed  = "› /model\n"
		models = "  Select Model and Effort\n› 1. GPT-6.3-Astra (current)\n  2. GPT-6.2-Sol\n  enter select · esc back\n"
		levels = "  Select Reasoning Level for GPT-6.2-Sol\n  1. Low\n› 2. Medium (default)\n  3. High\n  enter default · s session · esc back\n"
	)
	screen, deaf := box, false
	var typedAt, enterAt time.Time
	f.onCall = func(args []string) {
		j := strings.Join(args, " ")
		switch {
		case strings.HasSuffix(j, "write-chars --pane-id terminal_3 -- /model"):
			screen, typedAt = typed, time.Now()
		case strings.HasSuffix(j, "Enter") && screen == typed && !deaf:
			screen, enterAt = models, time.Now()
		case strings.HasSuffix(j, "Enter") && screen == models:
			screen = levels
		case strings.HasSuffix(j, "-- s") && screen == levels:
			screen = box
		case strings.Contains(j, "Backspace") && screen == typed:
			screen = box
		}
		f.answers["--session dev-1 action dump-screen"] = screen
	}
	if err := e.s.codexPick("dev-1", 3, "GPT-6.2-Sol", codexLevel["high"]); err != nil {
		t.Fatal(err)
	}
	if gap := enterAt.Sub(typedAt); gap < codexSettle {
		t.Fatalf("Enter came %v after /model", gap)
	}
	if screen != box {
		t.Fatalf("not back at its box: %q", screen)
	}
	deaf = true // the Enter is lost: no menu, and /model must not stay in its box
	if err := e.s.codexPick("dev-1", 3, "GPT-6.2-Sol", codexLevel["high"]); err == nil {
		t.Fatal("no menu came: an error")
	}
	e.s.codexUnpick("dev-1", 3)
	if screen != box {
		t.Fatalf("left in its box: %q", screen)
	}
}
