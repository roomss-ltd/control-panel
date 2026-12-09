package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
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
