package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// agyCopy copies an agy step log (lines) the way the tracker does and returns the copy's state and lines.
func agyCopy(t *testing.T, lines []string) (codexMirror, [][]byte) {
	t.Helper()
	dir := t.TempDir()
	src := filepath.Join(dir, "transcript_full.jsonl")
	os.WriteFile(src, []byte(strings.Join(lines, "\n")+"\n"), 0o600)
	c := codexMirrors{dir: filepath.Join(dir, "copies"), agy: true}
	m := c.sync(src, filepath.Join(dir, "copies", "0199c0de-0000-7000-8000-000000000002.jsonl"))
	out, _ := readFrom(m.out, 0)
	return m, out
}

func TestAgyLogReadsAsAChat(t *testing.T) {
	m, lines := agyCopy(t, []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-02T10:00:00Z","content":"<USER_REQUEST>\nfix the failing test\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-02T11:00:00+01:00.\n</ADDITIONAL_METADATA>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-02T10:00:01Z","model":"gemini-4-neon-high","input_tokens":2000,"cache_read_tokens":8000,"output_tokens":50,"thinking":"Run the tests first.","tool_calls":[{"name":"update_steps","args":{"steps":[{"status":"in_progress","title":"Run the tests"},{"status":"pending","title":"Fix b"}]}},{"name":"run_command","args":{"CommandLine":"go test ./...","WaitMsBeforeAsync":5000,"toolSummary":"Run the tests"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-11-02T10:00:02Z","content":"Created At: 2026-11-02T11:00:02+01:00\nCompleted At: 2026-11-02T11:00:02+01:00\nOK"}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-11-02T10:00:03Z","content":"Created At: 2026-11-02T11:00:03+01:00\nCompleted At: 2026-11-02T11:00:04+01:00\nCommand exited with code 1.\r\n\r\nCommand output:\r\nFAIL x\r\n"}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-02T10:00:05Z","model":"gemini-4-neon-high","input_tokens":300,"cache_read_tokens":10000,"output_tokens":40,"tool_calls":[{"name":"edit_file","args":{"Path":"/work/app/x.go","Target":"b := 2","Replacement":"b := 3"}}]}`,
		`{"step_index":5,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-11-02T10:00:06Z","content":"Created At: 2026-11-02T11:00:06+01:00\nCompleted At: 2026-11-02T11:00:06+01:00\nMade 1 replacement in /work/app/x.go starting at line 2 (+1/-1 lines)."}`,
		`{"step_index":6,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","created_at":"2026-11-02T10:00:07Z","content":"<SYSTEM_MESSAGE>a background task finished</SYSTEM_MESSAGE>"}`,
		`{"step_index":7,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-02T10:00:08Z","model":"gemini-4-neon-high","input_tokens":200,"cache_read_tokens":10300,"output_tokens":20,"content":"Fixed: b is 3 now."}`,
	})
	if m.model != "gemini-4-neon-high" || m.used != 10500 || len(m.agyCalls) != 0 {
		t.Fatalf("state: model %q used %d calls %v", m.model, m.used, m.agyCalls)
	}
	if doing, final := lastTurn(lines); !final || doing != "" {
		t.Fatalf("the turn ended: %q %v", doing, final)
	}
	items, title := parseChat(lines)
	if title != "fix the failing test" {
		t.Errorf("title %q: the first message names it", title)
	}
	var got []string
	for _, it := range items {
		got = append(got, it.K+":"+it.Name+":"+it.Text)
	}
	want := []string{"user::fix the failing test", "think::Run the tests first.", "tool:TodoWrite:", "tool:Bash:go test ./...",
		"result::OK", "result::Command exited with code 1.\n\nCommand output:\nFAIL x", "tool:Edit:/work/app/x.go",
		"result::Made 1 replacement in /work/app/x.go starting at line 2 (+1/-1 lines).", "text::Fixed: b is 3 now.", "note::Worked for 8s"}
	for i, g := range got { // the model line, which names the model, is no part of what this test reads
		if strings.HasPrefix(g, "model:") {
			got = append(got[:i], got[i+1:]...)
			break
		}
	}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("items:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	for _, it := range items {
		if it.K == "result" && it.Err != strings.HasPrefix(it.Text, "Command exited with code 1") {
			t.Errorf("only the failed command is an error: %+v", it)
		}
	}
	if used, model := contextUse(lines); used != 10500 || model != "gemini-4-neon-high" {
		t.Errorf("context %d on %q", used, model)
	}
}

// TestAgyToolsDrawLikeClaudes: agy's questions, several edits at once and a command left running read as Claude's
// tools do; a question waiting on its answer leaves the turn asking.
func TestAgyToolsDrawLikeClaudes(t *testing.T) {
	_, lines := agyCopy(t, []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-02T10:00:00Z","content":"<USER_REQUEST>\ntidy up\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-02T10:00:01Z","model":"gemini-4-neon-high","tool_calls":[{"name":"edit_file","args":{"Path":"/work/app/w.txt","Edits":[{"Target":"a","Replacement":"A"},{"Target":"c","Replacement":"C"}]}},{"name":"run_command","args":{"CommandLine":"sleep 40"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-11-02T10:00:02Z","content":"Created At: x\nCompleted At: y\nApplied 2 edits (2 replacements) in /work/app/w.txt (+2/-2 lines)."}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","status":"RUNNING","created_at":"2026-11-02T10:00:03Z","content":"Created At: x\nTool is running as a background task with task id: t-3"}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-02T10:00:04Z","model":"gemini-4-neon-high","tool_calls":[{"name":"ask_question","args":{"questions":[{"is_multi_select":false,"options":["Keep","Drop"],"question":"Keep the old file?"}]}}]}`,
	})
	if doing, final := lastTurn(lines); final || !strings.HasPrefix(doing, "AskUserQuestion:") {
		t.Fatalf("a question waits on its answer: %q %v", doing, final)
	}
	items, _ := parseChat(lines)
	var got []string
	for _, it := range items {
		if it.K == "tool" || it.K == "result" {
			got = append(got, it.K+":"+it.Name+":"+it.Text)
		}
	}
	want := []string{"tool:MultiEdit:/work/app/w.txt", "tool:Bash:sleep 40", "result::Applied 2 edits (2 replacements) in /work/app/w.txt (+2/-2 lines).",
		"result::Started in the background\nTool is running as a background task with task id: t-3", "tool:AskUserQuestion:Keep the old file?"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("items:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if !strings.Contains(string(lines[len(lines)-1]), `"name":"AskUserQuestion"`) || !strings.Contains(string(lines[len(lines)-1]), `"label":"Drop"`) {
		t.Errorf("the question: %s", lines[len(lines)-1])
	}
}

// agyQuestion is agy's screen with a question on it.
const agyQuestion = `> Use ask_question to ask me my favourite fruit.
? What is your favourite fruit?
Question
──────────────────────────────────────────────────
Question 1/1: What is your favourite fruit?
> 1. Apple
  2. Pear
  3. Write-in...
  ↑/↓ Navigate · enter Select · esc Skip
esc to cancel                              Gemini 4 Neon · high`

func TestAgyDialogsReadAndAnswer(t *testing.T) {
	p := agyPrompt(agyQuestion)
	if p == nil || p.Q != "What is your favourite fruit?" || len(p.Opts) != 3 || !p.Opts[0].Sel || p.Opts[1].Label != "Pear" || !p.Opts[2].Text || p.Sig == "" {
		t.Fatalf("question: %+v", p)
	}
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
	for _, c := range []struct {
		a    Answer
		want string
	}{
		{Answer{Choose: "Pear"}, "Down Enter"},
		{Answer{Choose: "Apple"}, "Enter"},
		{Answer{Choose: "Write-in...", Text: "a mango"}, "Down Down Enter <a mango> Enter"},
	} {
		if st, err := p.steps(c.a); err != nil || keys(st) != c.want {
			t.Errorf("%+v: %q %v, want %q", c.a, keys(st), err, c.want)
		}
	}
	if _, err := p.steps(Answer{Choose: "Write-in..."}); err != errNoText {
		t.Errorf("a write-in without text: %v", err)
	}

	trust := "Ubuntu% agy\nAccessing workspace:\n/work/app\n\nDo you trust the contents of this project?\nAntigravity CLI requires permission to read, edit, and execute files here.\n\n> Yes, I trust this folder\n  No, exit\n  ↑/↓ Navigate · enter Confirm\n"
	p = agyPrompt(trust)
	if p == nil || p.Q != "Do you trust the contents of this project?" || len(p.Opts) != 2 || p.Opts[0].Label != "Yes, I trust this folder" || !p.Opts[0].Sel || p.Opts[1].Label != "No, exit" {
		t.Fatalf("trust: %+v", p)
	}
	if strings.Contains(strings.Join(p.Ctx, " "), "Ubuntu%") || p.Ctx[0] != "Accessing workspace:" {
		t.Errorf("trust: the shell above it is no part of it: %q", p.Ctx)
	}
	if st, err := p.steps(Answer{Choose: "Yes, I trust this folder"}); err != nil || keys(st) != "Enter" {
		t.Errorf("trust: %q %v", keys(st), err)
	}

	slash := "──────\n> /\n──────\n> /add-dir             Add a directory to the workspace\n  /agents              List available custom agents\n   ↓ 47 more\n  ↑/↓ Navigate · enter Select · tab Complete\nesc to cancel"
	if p := agyPrompt(slash); p != nil {
		t.Errorf("the slash menu is no dialog: %+v", p)
	}
	working := "> fix it\n● Ran (go test) (ctrl+o to expand)\n⣟  Running command... 9s\n──────\n>\n──────\nesc to cancel"
	if agyPrompt(working) != nil || !agySpinRe.MatchString(working) {
		t.Error("working: no dialog, a spinner")
	}
	stopped := "  ⎿  Interrupted · What should Antigravity CLI do instead?\n──────\n>\n──────\n? for shortcuts"
	if agyPrompt(stopped) != nil || agySpinRe.MatchString(stopped) {
		t.Error("stopped: no dialog, no spinner")
	}
}

// TestAgySessionFollowsItsLock: agy closes a conversation's database between steps and keeps its presence lock, so
// either names the conversation and its step log.
func TestAgySessionFollowsItsLock(t *testing.T) {
	root := filepath.Join(t.TempDir(), ".gemini/antigravity-cli")
	id := "0199c0de-0000-7000-8000-000000000003"
	os.MkdirAll(filepath.Join(root, "presence"), 0o700)
	f, err := os.Create(filepath.Join(root, "presence", id+".lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	r, ok := agySession(os.Getpid())
	if !ok || r.id != id || r.path != filepath.Join(root, "brain", id, ".system_generated/logs/transcript_full.jsonl") {
		t.Fatalf("%+v %v", r, ok)
	}
}

func TestAgySkillsLink(t *testing.T) {
	home := t.TempDir()
	mk := func(p string) {
		os.MkdirAll(filepath.Join(home, p), 0o755)
		os.WriteFile(filepath.Join(home, p, "SKILL.md"), []byte("---\nname: x\n---\n"), 0o644)
	}
	if linked, err := agySkillsLink(home); linked != "" || err != nil {
		t.Fatalf("no agy here: %q %v", linked, err)
	}
	mk(".claude/skills/alpha")
	mk(".claude/skills/synced/bundle-1/beta")
	os.MkdirAll(filepath.Join(home, ".claude/skills/empty"), 0o755) // no SKILL.md: no skill
	mk(".gemini/antigravity-cli/skills/own")                        // agy's own skill
	mk(".claude/skills/own")                                        // a skill of Claude's by the same name
	dir := filepath.Join(home, agySkillsDir)
	os.Symlink("/elsewhere/mine", filepath.Join(dir, "mine"))                                     // the owner's link
	os.Symlink(filepath.Join(home, ".claude/skills/gone"), filepath.Join(dir, "gone"))            // the panel's, to a skill now gone
	os.Symlink(filepath.Join(home, ".claude/skills/synced/old/beta"), filepath.Join(dir, "beta")) // a synced bundle moved

	if _, err := agySkillsLink(home); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{
		"alpha": filepath.Join(home, ".claude/skills/alpha"),
		"beta":  filepath.Join(home, ".claude/skills/synced/bundle-1/beta"),
		"mine":  "/elsewhere/mine",
	} {
		if got, err := os.Readlink(filepath.Join(dir, name)); err != nil || got != want {
			t.Errorf("%s -> %q (%v), want %q", name, got, err, want)
		}
	}
	if fi, err := os.Lstat(filepath.Join(dir, "own")); err != nil || !fi.IsDir() {
		t.Error("agy's own skill stays")
	}
	for _, gone := range []string{"gone", "empty"} {
		if _, err := os.Lstat(filepath.Join(dir, gone)); err == nil {
			t.Errorf("%s: no link", gone)
		}
	}
	if linked, err := agySkillsLink(home); linked != "" || err != nil {
		t.Errorf("a second run changes nothing: %q %v", linked, err)
	}
}

// TestAgyWarnEndsTheTurn: a request agy's service refused writes no step, only a warning on the screen; that warning,
// not "Interrupted", is how the turn ended, until a later message is sent under it.
func TestAgyWarnEndsTheTurn(t *testing.T) {
	failed := `> Write a long essay. No tools.
⚠ This service has been disabled in this
account for violation of Terms of Service.
Please submit an appeal to continue using this
product.
Submit Appeal:
https://example.com/appeal
Error ID: 00000000-0000-0000-0000-000000000000-
1
────────────────────────────────────────────────
>
────────────────────────────────────────────────
? for shortcuts             Gemini 4 Neon · high
`
	if w := agyWarn(failed); w != "This service has been disabled in this account for violation of Terms of Service." {
		t.Errorf("warn: %q", w)
	}
	later := strings.Replace(failed, "1\n─", "1\n> try again\n─", 1)
	if w := agyWarn(later); w != "" {
		t.Errorf("a message after it: %q", w)
	}
	typed := strings.Replace(failed, "\n>\n", "\n> half a message\n", 1)
	if w := agyWarn(typed); w == "" {
		t.Error("text typed in the input box is no message after it")
	}
}
