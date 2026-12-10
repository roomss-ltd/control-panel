package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// ompCopy writes an omp session file of the given lines, copies it the way the tracker does, and returns the
// copy's state and its lines.
func ompCopy(t *testing.T, lines []string) (codexMirror, [][]byte) {
	t.Helper()
	dir := t.TempDir()
	src := filepath.Join(dir, "2026-11-02T10-00-00-000Z_0199c0de-0000-7000-8000-000000000001.jsonl")
	os.WriteFile(src, []byte(strings.Join(lines, "\n")+"\n"), 0o600)
	c := codexMirrors{dir: filepath.Join(dir, "copies"), omp: true}
	m := c.sync(src, filepath.Join(dir, "copies", "0199c0de-0000-7000-8000-000000000001.jsonl"))
	out, _ := readFrom(m.out, 0)
	return m, out
}

func TestOmpSessionReadsAsAChat(t *testing.T) {
	m, lines := ompCopy(t, []string{
		`{"type":"title","v":1,"title":"","updatedAt":"2026-11-02T10:00:00.000Z"}`,
		`{"type":"session","version":3,"id":"0199c0de-0000-7000-8000-000000000001","timestamp":"2026-11-02T10:00:00.000Z","cwd":"/work/app"}`,
		`{"type":"model_change","id":"a1","parentId":null,"timestamp":"2026-11-02T10:00:00.010Z","model":"anthropic/claude-opus-5-5"}`,
		`{"type":"thinking_level_change","id":"a2","parentId":"a1","timestamp":"2026-11-02T10:00:00.010Z","thinkingLevel":"high"}`,
		`{"type":"custom","customType":"date-cwd-reminder","id":"a3","parentId":"a2","timestamp":"2026-11-02T10:00:00.020Z","data":{"reminder":"<system-reminder>today</system-reminder>"}}`,
		`{"type":"message","id":"b1","parentId":"a3","timestamp":"2026-11-02T10:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"fix the failing test"}],"attribution":"user"}}`,
		`{"type":"message","id":"b2","parentId":"b1","timestamp":"2026-11-02T10:00:03.000Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"Look at the tests first.","thinkingSignature":"x"},{"type":"toolCall","id":"toolu_01","name":"todo","arguments":{"op":"init","items":["Run the tests","Fix b"]}},{"type":"toolCall","id":"toolu_02","name":"bash","arguments":{"command":"go test ./...","i":"Running the tests"}}],"model":"claude-opus-5-5","stopReason":"toolUse","usage":{"input":10,"output":50,"cacheRead":0,"cacheWrite":12000,"totalTokens":12060}}}`,
		`{"type":"custom","customType":"tool_execution_start","id":"b3","parentId":"b2","timestamp":"2026-11-02T10:00:03.010Z","data":{"toolCallId":"toolu_02"}}`,
		`{"type":"message","id":"b4","parentId":"b3","timestamp":"2026-11-02T10:00:03.020Z","message":{"role":"toolResult","toolCallId":"toolu_01","toolName":"todo","content":[{"type":"text","text":"Remaining items (2)"}],"details":{"op":"init","phases":[{"name":"Tasks","tasks":[{"content":"Run the tests","status":"in_progress"},{"content":"Fix b","status":"pending"}]}]},"isError":false}}`,
		`{"type":"message","id":"b5","parentId":"b4","timestamp":"2026-11-02T10:00:05.000Z","message":{"role":"toolResult","toolCallId":"toolu_02","toolName":"bash","content":[{"type":"text","text":"FAIL x\n\n[exit code 1]"}],"isError":true}}`,
		`{"type":"title_change","id":"b6","parentId":"b5","timestamp":"2026-11-02T10:00:05.100Z","title":"Fix the failing test","source":"auto"}`,
		`{"type":"message","id":"b7","parentId":"b6","timestamp":"2026-11-02T10:00:06.000Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"toolu_03","name":"edit","arguments":{"input":"[x.go#AB12]\nPUT 2.=2:\n+b := 3"}}],"model":"claude-opus-5-5","stopReason":"toolUse","usage":{"input":8,"output":40,"cacheRead":12000,"cacheWrite":300}}}`,
		`{"type":"message","id":"b8","parentId":"b7","timestamp":"2026-11-02T10:00:06.100Z","message":{"role":"toolResult","toolCallId":"toolu_03","toolName":"edit","content":[{"type":"text","text":"[x.go#CD34]\n1:a := 1\n2:b := 3"}],"details":{"diff":" 1|a := 1\n-2|b := 2\n+2|b := 3","path":"/work/app/x.go","op":"update","oldText":"a := 1\nb := 2\n","newText":"a := 1\nb := 3\n"},"isError":false}}`,
		`{"type":"message","id":"b9","parentId":"b8","timestamp":"2026-11-02T10:00:09.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Fixed: b is 3 now."}],"model":"claude-opus-5-5","stopReason":"stop","usage":{"input":6,"output":20,"cacheRead":12300,"cacheWrite":100}}}`,
		`{"type":"model_usage","id":"b10","parentId":"b9","timestamp":"2026-11-02T10:00:09.100Z","purpose":"composer-prediction","model":"claude-opus-5-5"}`,
	})
	if m.cwd != "/work/app" || m.model != "claude-opus-5-5" || m.effort != "high" || m.used != 12406 {
		t.Fatalf("state: cwd %q model %q effort %q used %d", m.cwd, m.model, m.effort, m.used)
	}
	if doing, final := lastTurn(lines); !final || doing != "" {
		t.Fatalf("the turn ended: %q %v", doing, final)
	}
	items, title := parseChat(lines)
	if title != "Fix the failing test" {
		t.Errorf("title %q: omp's own name wins over the first message", title)
	}
	var got []string
	for _, it := range items {
		got = append(got, it.K+":"+it.Name+":"+it.Text)
	}
	want := []string{"user::fix the failing test", "model:high:claude-opus-5-5", "think::Look at the tests first.", "tool:Bash:go test ./...",
		"tool:TodoWrite:", "result::Remaining items (2)", "result::FAIL x\n\n[exit code 1]", "tool:Edit:/work/app/x.go",
		"result::[x.go#CD34]\n1:a := 1\n2:b := 3", "text::Fixed: b is 3 now.", "note::Worked for 8s"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("items:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if !items[6].Err || items[5].Err {
		t.Error("only the failed command is an error")
	}
	if items[7].Add != 1 || items[7].Del != 1 {
		t.Errorf("the edit's diff: %+v", items[7])
	}
	if used, model := contextUse(lines); used != 12406 || model != "claude-opus-5-5" {
		t.Errorf("context %d on %q", used, model)
	}
}

func TestOmpTurnsEndOnAnInterruptOrAnError(t *testing.T) {
	user := `{"type":"message","id":"u1","timestamp":"2026-11-02T10:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"go"}]}}`
	_, lines := ompCopy(t, []string{user,
		`{"type":"message","id":"a1","timestamp":"2026-11-02T10:00:02.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Start"}],"model":"claude-opus-5-5","stopReason":"aborted"}}`})
	if doing, final := lastTurn(lines); !final || doing != "Interrupted" {
		t.Errorf("Esc: %q %v", doing, final)
	}
	_, lines = ompCopy(t, []string{user,
		`{"type":"message","id":"a1","timestamp":"2026-11-02T10:00:02.000Z","message":{"role":"assistant","content":[],"model":"claude-opus-5-5","stopReason":"error","errorMessage":"429 rate limited"}}`})
	if _, final := lastTurn(lines); !final {
		t.Error("an error ends the turn")
	}
	if items, _ := parseChat(lines); len(items) == 0 || !strings.Contains(items[len(items)-1].Text, "429 rate limited") {
		t.Errorf("the error is shown: %+v", items)
	}
	_, lines = ompCopy(t, []string{user})
	if doing, final := lastTurn(lines); final || doing != "Thinking" {
		t.Errorf("working on it: %q %v", doing, final)
	}
}

func TestOmpModelSwitchShowsAtOnce(t *testing.T) {
	_, lines := ompCopy(t, []string{
		`{"type":"model_change","timestamp":"2026-11-02T10:00:00.000Z","model":"anthropic/claude-opus-5-5"}`,
		`{"type":"model_change","timestamp":"2026-11-02T10:00:04.000Z","model":"anthropic/claude-haiku-4-5"}`,
	})
	items, _ := parseChat(lines)
	if len(items) != 1 || items[0].K != "note" || items[0].Text != "Set model to `claude-haiku-4-5`" {
		t.Fatalf("items: %+v", items)
	}
}

func TestOmpSessionPaths(t *testing.T) {
	for path, want := range map[string]string{
		"/home/owner/.omp/agent/sessions/-work-app/2026-11-02T10-00-00-000Z_0199c0de-0000-7000-8000-000000000001.jsonl":                 "0199c0de-0000-7000-8000-000000000001",
		"/home/owner/.omp/profiles/work/agent/sessions/-tmp/2026-11-02T10-00-00-000Z_0199c0de-0000-7000-8000-000000000002.jsonl":        "0199c0de-0000-7000-8000-000000000002",
		"/home/owner/.omp/agent/sessions/-work-app/2026-11-02T10-00-00-000Z_0199c0de-0000-7000-8000-000000000001/changes.jsonl":         "",
		"/home/owner/.omp/agent/sessions/-work-app/0199c0de-0000-7000-8000-000000000001/sub_0199c0de-0000-7000-8000-000000000003.jsonl": "",
		"/home/owner/.claude/projects/-work-app/0199c0de-0000-7000-8000-000000000001.jsonl":                                             "",
	} {
		got := ""
		if m := ompSessionRe.FindStringSubmatch(path); m != nil {
			got = m[1]
		}
		if got != want {
			t.Errorf("%s: %q, want %q", path, got, want)
		}
	}
}

// The ask dialog as omp draws it, with the focus on each step in turn (a 48-column pane).
const (
	ompAskRadio = `
 Let me call the ask tool with that HTML form.
╭─ Ask · 2 of 3 answered ──────────────────────╮
│ Which database?                              │
│ ❯ ◉ Postgres                                 │
│   ○ MySQL                                    │
│   ○ SQLite                                   │
│   ○ Other: type your own                     │
│                                              │
│ ✓ Which auth flows?                          │
│    ✓ Password   OAuth   SSO                  │
│                                              │
│ ○ Name                                       │
│   type your answer                           │
│                                              │
│   Submit                                     │
╰──────────────────────────────────────────────╯
  ⎋ Collecting configuration choices
 ❓ 11s > ◒ Haiku 4.5 > /tmp ▶─7%──────┃─200K─
╰─`
	ompAskChecks = `
╭─ Ask · 2 of 3 answered ──────────────────────╮
│ ✓ Which database?                            │
│    Postgres   ✓ MySQL   SQLite               │
│                                              │
│ Which auth flows?                            │
│ ❯ ☑ Password                                 │
│   ☐ OAuth                                    │
│   ☐ SSO                                      │
│   ☐ Other: type your own                     │
│                                              │
│ ○ Name                                       │
│   type your answer                           │
│                                              │
│   Submit                                     │
╰──────────────────────────────────────────────╯`
	ompAskText = `
╭─ Ask · 2 of 3 answered ──────────────────────╮
│ ✓ Which database?                            │
│    Postgres   ✓ MySQL   SQLite               │
│                                              │
│ ✓ Which auth flows?                          │
│    ✓ Password   ✓ OAuth   SSO                │
│                                              │
│ Project name?                                │
│ ❯ Name                                       │
│   │ demo-app                                 │
│                                              │
│   Submit                                     │
╰──────────────────────────────────────────────╯`
	ompAskSubmit = `
╭─ Ask · 3 of 3 answered ──────────────────────╮
│ ✓ Which database?                            │
│    Postgres   MySQL   ✓ SQLite               │
│                                              │
│ ✓ Which auth flows?                          │
│    ✓ Password   ✓ OAuth   SSO                │
│                                              │
│ ✓ Name                                       │
│   demo-app                                   │
│                                              │
│ ❯ Submit                                     │
│                                              │
╰──────────────────────────────────────────────╯`
)

func TestOmpAskDialogReadsAndAnswers(t *testing.T) {
	keys := func(st []keyStep) string {
		var s []string
		for _, x := range st {
			if x.Text != "" {
				s = append(s, "<"+x.Text+">")
			}
			s = append(s, x.Keys...)
		}
		return strings.Join(s, " ")
	}
	labels := func(p *Prompt) string {
		var s []string
		for _, o := range p.Opts {
			s = append(s, o.Label)
		}
		return strings.Join(s, "|")
	}

	p := ompPrompt(ompAskRadio)
	if p == nil || p.Q != "Which database?" || p.Multi || labels(p) != "Postgres|MySQL|SQLite|Other|"+ompSubmitAll || !p.Opts[0].Sel || !p.Opts[0].Checked || p.Opts[2].Checked || !p.Opts[3].Text {
		t.Fatalf("radio: %+v", p)
	}
	if len(p.Tabs) != 3 || p.Tabs[0].Done || !p.Tabs[1].Done || p.Tabs[2].Done || p.Tabs[2].Label != "Name" || p.Sig == "" {
		t.Fatalf("radio tabs: %+v", p.Tabs)
	}
	for _, c := range []struct {
		a    Answer
		want string
	}{
		{Answer{Choose: "SQLite"}, "Down Down Enter"},
		{Answer{Choose: "Postgres"}, "Enter"},
		{Answer{Choose: "Other", Text: "CockroachDB"}, "Down Down Down Ctrl u <CockroachDB> Enter"},
		{Answer{Choose: ompSubmitAll}, "Tab Tab Tab Enter"},
	} {
		st, err := p.steps(c.a)
		if err != nil || keys(st) != c.want {
			t.Errorf("radio %+v: %q %v, want %q", c.a, keys(st), err, c.want)
		}
	}
	if _, err := p.steps(Answer{Choose: "Other"}); err != errNoText {
		t.Errorf("Other with no words: %v", err)
	}

	p = ompPrompt(ompAskChecks)
	if p == nil || p.Q != "Which auth flows?" || !p.Multi || labels(p) != "Password|OAuth|SSO|Other|"+ompSubmitAll || !p.Opts[0].Checked || p.Opts[1].Checked {
		t.Fatalf("checks: %+v", p)
	}
	for _, c := range []struct {
		a    Answer
		want string
	}{
		{Answer{Checks: []string{"Password", "SSO"}}, "Down Down Space Enter"},
		{Answer{Checks: []string{"OAuth"}}, "Space Down Space Enter"},
		{Answer{Checks: []string{"Password"}, Text: "Magic link"}, "Down Down Down Ctrl u <Magic link> Enter"},
		{Answer{Choose: ompSubmitAll}, "Tab Tab Enter"},
	} {
		st, err := p.steps(c.a)
		if err != nil || keys(st) != c.want {
			t.Errorf("checks %+v: %q %v, want %q", c.a, keys(st), err, c.want)
		}
	}

	p = ompPrompt(ompAskText)
	if p == nil || p.Q != "Project name?" || labels(p) != "Name|"+ompSubmitAll || !p.Opts[0].Text || p.Opts[0].Value != "demo-app" {
		t.Fatalf("text: %+v", p)
	}
	if st, err := p.steps(Answer{Choose: "Name", Text: "other-app"}); err != nil || keys(st) != "Ctrl u <other-app> Enter" {
		t.Errorf("text: %q %v", keys(st), err)
	}

	p = ompPrompt(ompAskSubmit)
	if p == nil || p.Q != "Submit your answers?" || labels(p) != "Submit" || len(p.Review) != 3 ||
		p.Review[0] != (PromptQA{"Which database?", "SQLite"}) || p.Review[1] != (PromptQA{"Which auth flows?", "Password, OAuth"}) || p.Review[2] != (PromptQA{"Name", "demo-app"}) {
		t.Fatalf("submit: %+v", p)
	}
	if st, err := p.steps(Answer{Choose: "Submit"}); err != nil || keys(st) != "Enter" {
		t.Errorf("submit: %q %v", keys(st), err)
	}
	if p := ompPrompt("╭─ Ask · 4 of 4 answered ─╮\n│ ✓ Which repo?  │\n│    ✓ api       │\n╰────────╯"); p != nil {
		t.Errorf("a dialog with nothing in focus: %+v", p)
	}
	if promptOf("omp", "  1. Yes\n❯ 2. No\nEnter to select · Esc to cancel") != nil || promptOf("claude", ompAskRadio) != nil {
		t.Error("each agent's dialog is read by its own reader")
	}
}

func TestOmpAskReadsItsFormAndAnswers(t *testing.T) {
	qs := ompForm(`<form><fieldset><legend>Which database?</legend><label><input type="radio" name="db" value="pg" checked> Postgres &amp; co</label>` +
		`<label><input type="radio" name="db" value="sq"> SQLite</label></fieldset><fieldset><legend>Which auth flows?</legend>` +
		`<label><input type="checkbox" name="auth" value="pw"> Password</label><label><input type="checkbox" name="auth" value="oa"> OAuth</label></fieldset>` +
		`<fieldset><label>Project name <input type="text" name="n"></label></fieldset></form>`)
	b, _ := json.Marshal(qs)
	want := `[{"multiSelect":false,"options":[{"label":"Postgres \u0026 co"},{"label":"SQLite"}],"question":"Which database?"},` +
		`{"multiSelect":true,"options":[{"label":"Password"},{"label":"OAuth"}],"question":"Which auth flows?"},` +
		`{"multiSelect":false,"options":[],"question":"Project name"}]`
	if string(b) != want {
		t.Fatalf("form:\n%s\nwant\n%s", b, want)
	}
	a := ompAnswers(json.RawMessage(`{"answers":[{"name":"db","question":"Which database?","answer":"SQLite"},{"name":"auth","question":"Which auth flows?","answer":["Password","OAuth"]}]}`))
	if a != "Which database?\n→ SQLite\n\nWhich auth flows?\n→ Password, OAuth" {
		t.Fatalf("answers: %q", a)
	}
	_, lines := ompCopy(t, []string{
		`{"type":"message","timestamp":"2026-11-02T10:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"pick"}]}}`,
		`{"type":"message","timestamp":"2026-11-02T10:00:02.000Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"toolu_09","name":"ask","arguments":{"html":"<form><fieldset><legend>Which database?</legend><label><input type=\"radio\" name=\"db\"> SQLite</label></fieldset></form>","i":"Choosing"}}],"model":"claude-opus-5-5","stopReason":"toolUse"}}`,
	})
	if doing, final := lastTurn(lines); final || doing != "AskUserQuestion: Which database?" {
		t.Fatalf("waiting on its answer: %q %v", doing, final)
	}
}

func TestOmpSubagentsAreListedAndNamed(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "sessions", "-work", "2026-11-02T10-00-00-000Z_0199c0de-0000-7000-8000-000000000001.jsonl")
	os.MkdirAll(strings.TrimSuffix(src, ".jsonl"), 0o700)
	lines := []string{
		`{"type":"session","timestamp":"2026-11-02T10:00:00.000Z","cwd":"/work"}`,
		`{"type":"message","timestamp":"2026-11-02T10:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"audit it"}]}}`,
		`{"type":"message","timestamp":"2026-11-02T10:00:02.000Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"toolu_07","name":"task","arguments":{"context":"# Goal","tasks":[{"name":"DeadCode","agent":"scout","task":"# Target\nFind unused modules under app/, the scripts nobody calls, and the settings keys no code reads; list each with its evidence and a one-line fix."},{"name":"Docs","task":"# Target\nCheck the docs."}],"i":"Spawning"}}],"model":"claude-opus-5-5","stopReason":"toolUse"}}`,
		`{"type":"message","timestamp":"2026-11-02T10:00:03.000Z","message":{"role":"toolResult","toolCallId":"toolu_07","toolName":"task","content":[{"type":"text","text":"Spawned 2 background agents."}],"isError":false}}`,
		`{"type":"model_usage","timestamp":"2026-11-02T10:00:03.500Z","purpose":"task-label","model":"claude-haiku-4-5","completion":{"prompt":"<user>\n# Target\nFind unused modules under app/, the scripts nobody calls, and  the\nsettings keys no code reads; list each with its evidence and a one-line fix.\n# Change\n…","reply":"<title>Audit the code for dead modules</title>"}}`,
		`{"type":"message","timestamp":"2026-11-02T10:00:03.700Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"toolu_0a","name":"write","arguments":{"path":"agent://all","content":"Skip vendored code."}},{"type":"toolCall","id":"toolu_0b","name":"write","arguments":{"path":"proc://Docs/kill","content":""}}],"model":"claude-opus-5-5","stopReason":"toolUse"}}`,
		`{"type":"message","timestamp":"2026-11-02T10:00:04.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Both are running."}],"model":"claude-opus-5-5","stopReason":"stop"}}`,
	}
	os.WriteFile(src, []byte(strings.Join(lines, "\n")+"\n"), 0o600)
	sub := `{"type":"session","timestamp":"2026-11-02T10:00:02.500Z","cwd":"/work","parentSession":"x","forkTrigger":"task"}` + "\n" +
		`{"type":"message","timestamp":"2026-11-02T10:00:02.600Z","message":{"role":"user","content":[{"type":"text","text":"Find unused modules"}]}}` + "\n" +
		`{"type":"message","timestamp":"2026-11-02T10:00:05.000Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"toolu_08","name":"bash","arguments":{"command":"ls app"}}],"model":"claude-opus-5-5","stopReason":"toolUse"}}` + "\n"
	os.WriteFile(filepath.Join(strings.TrimSuffix(src, ".jsonl"), "DeadCode.jsonl"), []byte(sub), 0o600)

	tr := &termTracker{omp: codexMirrors{dir: filepath.Join(dir, "copies"), omp: true}}
	m := tr.omp.sync(src, filepath.Join(dir, "copies", "0199c0de-0000-7000-8000-000000000001.jsonl"))
	now := time.Now()
	tr.ompSubagents(src, m, now)
	var c subagentCache
	subs := c.list(m.out, false, now)
	if len(subs) != 1 || subs[0].ID != "DeadCode" || subs[0].Desc != "DeadCode: Audit the code for dead modules" || subs[0].Type != "scout" || !subs[0].BG || subs[0].Doing != "Bash: ls app" {
		t.Fatalf("subagents: %+v", subs)
	}
	if p, s, err := subagentPath(m.out, "", "toolu_07-DeadCode"); err != nil || s.ID != "DeadCode" || filepath.Base(p) != "agent-DeadCode.jsonl" {
		t.Fatalf("the chat's row opens its subagent: %q %+v %v", p, s, err)
	}
	out, _ := readFrom(m.out, 0)
	items, _ := parseChat(out)
	var got []string
	for _, it := range items {
		if it.K == "tool" || it.K == "result" {
			got = append(got, it.K+":"+it.Name+":"+it.Text)
		}
	}
	if strings.Join(got, "|") != "tool:Agent:DeadCode|tool:Agent:Docs|result::Spawned 2 background agents.|result::Started in the background|tool:SendMessage:all: Skip vendored code.|tool:TaskStop:Docs" {
		t.Fatalf("task rows: %q", got)
	}
}

// ompAskContext is a question with a paragraph of context above its legend, the paragraph wrapped over lines, and a
// text question not yet answered showing its placeholder.
const ompAskContext = `
╭─ Ask · 1 of 3 answered ─────────────────────────────────────╮
│ A teammate already ran a cleanup lane (docs/plans/cleanup/, │
│ three PRs). It stopped before its last level: the rules.    │
│                                                             │
│ How does this work relate to that lane?                     │
│ ❯ ◉ Continue that lane: its rules apply; our ledger becomes │
│     the census for the remaining levels                     │
│   ○ A new lane with its own rules                           │
│   ○ Other: type your own                                    │
│                                                             │
│ ✓ Who decides on the ledger items?                          │
│    ✓ Me (the person in t…   The teammate…   Me for docs…    │
│                                                             │
│ ○ Your name, so decisions can be recorded                   │
│   e.g. Sam                                                  │
│                                                             │
│   Submit                                                    │
╰─────────────────────────────────────────────────────────────╯`

func TestOmpAskQuestionWithContext(t *testing.T) {
	p := ompPrompt(ompAskContext)
	if p == nil || p.Q != "How does this work relate to that lane?" ||
		len(p.Ctx) != 1 || p.Ctx[0] != "A teammate already ran a cleanup lane (docs/plans/cleanup/, three PRs). It stopped before its last level: the rules." {
		t.Fatalf("question and context: %+v", p)
	}
	if len(p.Tabs) != 3 || p.Tabs[0].Label != p.Q || !p.Tabs[1].Done || p.Tabs[2].Done || p.ompLeft != 3 {
		t.Fatalf("steps: %+v %d", p.Tabs, p.ompLeft)
	}
	if len(p.Opts) != 4 || p.Opts[0].Label != "Continue that lane: its rules apply; our ledger becomes the census for the remaining levels" || !p.Opts[0].Checked {
		t.Fatalf("options: %+v", p.Opts)
	}
	sub := ompPrompt(strings.Replace(strings.Replace(ompAskContext, "│ ❯ ◉ Continue", "│ ✓ Relate      ", 1), "│   Submit    ", "│ ❯ Submit    ", 1))
	if sub == nil || sub.Q != "Submit your answers?" || sub.Ctx != nil {
		t.Fatalf("submit: %+v", sub)
	}
	if r := sub.Review[len(sub.Review)-1]; r.A != "" {
		t.Errorf("a placeholder taken for an answer: %+v", r)
	}
}

// TestOmpLive: the reply an omp is writing (its extension's live file) reads as the chat's items: its thoughts, words
// and calls, less a subagent call. A missing file, or one an omp that died mid-reply left behind, reads as none.
func TestOmpLive(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "0199c0de-0000-7000-8000-000000000001.json")
	now := time.Now()
	if got := ompLive(f, now); got != nil {
		t.Fatalf("no file: %+v", got)
	}
	os.WriteFile(f, []byte(`{"type":"message","timestamp":"2026-11-02T10:00:04.000Z","message":{"role":"assistant","model":"claude-opus-5-5","content":[`+
		`{"type":"thinking","thinking":"Now I'm laying out the rows"},{"type":"text","text":"Writing the page."},`+
		`{"type":"toolCall","id":"toolu_09","name":"task","arguments":{"tasks":[]}},`+
		`{"type":"toolCall","id":"toolu_10","name":"write","arguments":{"path":"/work/desk.html","content":"<!doctype html>"}}]}}`), 0o600)
	var got []string
	for _, it := range ompLive(f, now) {
		got = append(got, it.K+":"+it.Name+":"+it.Text)
	}
	if want := []string{"think::Now I'm laying out the rows", "text::Writing the page.", "tool:Write:/work/desk.html"}; !slices.Equal(got, want) {
		t.Fatalf("live items: got %q, want %q", got, want)
	}
	if got := ompLive(f, now.Add(ompLiveOld+time.Second)); got != nil {
		t.Fatalf("an old file is a dead omp's: %+v", got)
	}
}

// TestOmpLiveInstall: the extension goes into omp's folder only where omp is, is rewritten when it changed, and a
// file of the same name that isn't the panel's stays as it is.
func TestOmpLiveInstall(t *testing.T) {
	home := t.TempDir()
	f := filepath.Join(home, ompLiveName)
	if changed, err := ompLiveInstall(home); changed || err != nil {
		t.Fatalf("no omp: %v %v", changed, err)
	}
	if _, err := os.Stat(f); err == nil {
		t.Fatal("written without omp")
	}
	os.MkdirAll(filepath.Join(home, ".omp/agent"), 0o755)
	if changed, err := ompLiveInstall(home); !changed || err != nil {
		t.Fatalf("first install: %v %v", changed, err)
	}
	if b, _ := os.ReadFile(f); !bytes.Equal(b, ompLiveSrc) || !bytes.HasPrefix(b, []byte(ompLiveMark)) {
		t.Fatalf("installed: %.80q", b)
	}
	if changed, err := ompLiveInstall(home); changed || err != nil {
		t.Fatalf("unchanged: %v %v", changed, err)
	}
	os.WriteFile(f, []byte(ompLiveMark+" an older version\n"), 0o644)
	if changed, err := ompLiveInstall(home); !changed || err != nil {
		t.Fatalf("outdated: %v %v", changed, err)
	}
	own := []byte("// the owner's own extension\n")
	os.WriteFile(f, own, 0o644)
	if changed, err := ompLiveInstall(home); changed || err == nil {
		t.Fatalf("the owner's file: %v %v", changed, err)
	}
	if b, _ := os.ReadFile(f); !bytes.Equal(b, own) {
		t.Fatal("the owner's file was overwritten")
	}
}
