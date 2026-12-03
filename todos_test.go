package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// todoLine is one transcript line in which the agent calls TodoWrite with todos (a JSON array).
func todoLine(todos string) string {
	return `{"type":"assistant","timestamp":"2026-11-05T01:00:00Z","message":{"role":"assistant","content":[{"type":"tool_use","id":"x","name":"TodoWrite","input":{"todos":` + todos + `}}]}}` + "\n"
}

func TestLastTodos(t *testing.T) {
	p := filepath.Join(t.TempDir(), "s.jsonl")
	os.WriteFile(p, []byte(todoLine(`[{"content":"old","status":"pending"}]`)+todoLine(`[{"content":"write tests","status":"completed"},{"content":"wire the endpoint","status":"in_progress"}]`)), 0o600)
	got, at := lastTodos(p)
	if len(got) != 2 || got[1].Content != "wire the endpoint" || got[1].Status != "in_progress" || at == 0 {
		t.Fatalf("want the newest list: %+v %d", got, at)
	}
	if got, _ := lastTodos(filepath.Join(t.TempDir(), "none.jsonl")); got != nil {
		t.Fatalf("no transcript, no list: %+v", got)
	}
}

// GET /api/term/todos: every session, and in it the agents that keep a to-do list (their newest one); an agent
// without one is left out.
func TestTermTodosRoute(t *testing.T) {
	e := newTestServer(t)
	dir := t.TempDir()
	with, without := filepath.Join(dir, "with.jsonl"), filepath.Join(dir, "without.jsonl")
	os.WriteFile(with, []byte(todoLine(`[{"content":"Write the tests","status":"in_progress","activeForm":"Writing the tests"},{"content":"Ship","status":"pending"}]`)), 0o600)
	os.WriteFile(without, []byte(`{"type":"user","message":{"role":"user","content":"hi"}}`+"\n"), 0o600)
	tm := Terminals{Sessions: []TSession{
		{Name: "dev-1", Tabs: []TTab{{Name: "Build", Panes: []TPane{
			{ID: 1, Kind: "claude", Agent: &TAgent{path: with}},
			{ID: 2, Kind: "claude", Agent: &TAgent{path: without}},
			{ID: 3, Kind: "shell"},
		}}}},
		{Name: "box-dev", Tabs: []TTab{{Name: "Shell", Panes: []TPane{{ID: 0, Kind: "shell"}}}}},
	}}
	e.s.term.mu.Lock()
	e.s.term.last, e.s.term.list = tm, tm
	e.s.term.mu.Unlock()

	if r := e.do(t, "GET", "/api/term/todos", "", map[string]string{"Cf-Access-Jwt-Assertion": e.jwt}); r.StatusCode != 401 {
		t.Fatalf("without a session: %d", r.StatusCode)
	}
	r := e.do(t, "GET", "/api/term/todos", "", e.authed(e.login(t)))
	var got struct {
		Sessions map[string]struct {
			Agents map[string]struct {
				Todos []map[string]string `json:"todos"`
				T     int64               `json:"t"`
			} `json:"agents"`
		} `json:"sessions"`
	}
	if r.StatusCode != 200 || json.NewDecoder(r.Body).Decode(&got) != nil {
		t.Fatalf("status %d", r.StatusCode)
	}
	if len(got.Sessions) != 2 || got.Sessions["box-dev"].Agents == nil || len(got.Sessions["box-dev"].Agents) != 0 {
		t.Fatalf("every session, with an agents map: %+v", got.Sessions)
	}
	agents := got.Sessions["dev-1"].Agents
	set, ok := agents["dev-1:1"]
	if len(agents) != 1 || !ok || set.T == 0 || len(set.Todos) != 2 {
		t.Fatalf("only the agent with a list, and its list: %+v", agents)
	}
	if x := set.Todos[0]; x["content"] != "Write the tests" || x["status"] != "in_progress" || x["activeForm"] != "Writing the tests" {
		t.Fatalf("an item keeps content, status and activeForm: %v", x)
	}
}

// Features, threads, the scout and the nav's thread list are gone: their routes answer 404 on the owner's mux and on
// the agent API, never a handler.
func TestRemovedRoutes404(t *testing.T) {
	e := newTestServer(t)
	h := e.authed(e.login(t))
	term, ai, ag := "/api/term/", "/api/ai/", "/agent/"
	for _, rt := range [][2]string{
		{"GET", term + "features"}, {"GET", term + "feature"}, {"GET", term + "feature/events"},
		{"GET", term + "feature/message"}, {"GET", term + "feature/code"}, {"GET", term + "feature/sessions"},
		{"POST", term + "feature/answer"}, {"POST", term + "feature/accept"}, {"POST", term + "feature/promote"},
		{"POST", term + "feature/discard"}, {"POST", term + "feature/bind"}, {"POST", term + "feature/approve"},
		{"POST", term + "feature/verify"}, {"POST", term + "feature/release"}, {"POST", term + "feature/report"},
		{"POST", term + "feature/doc"}, {"POST", term + "feature/brief"}, {"POST", term + "feature/seen"},
		{"POST", term + "feature/reviewed"}, {"POST", term + "feature/ticket/reply"}, {"POST", term + "feature/message"},
		{"POST", ai + "thread"}, {"POST", ai + "thread/archive"}, {"GET", ai + "thread/files"},
		{"GET", ai + "thread/team"}, {"POST", ai + "scout"}, {"GET", "/api/nav"},
	} {
		if r := e.do(t, rt[0], rt[1], "{}", h); r.StatusCode != 404 {
			t.Errorf("owner %s %s: %d, want 404", rt[0], rt[1], r.StatusCode)
		}
	}
	agent := httptest.NewServer(e.s.agentHandler("test-token"))
	t.Cleanup(agent.Close)
	bearer := map[string]string{"Authorization": "Bearer test-token"}
	for _, rt := range [][2]string{
		{"GET", ag + "threads"}, {"POST", ag + "thread/open"}, {"POST", ag + "thread/send"}, {"POST", ag + "thread/update"},
		{"POST", ag + "scout"}, {"GET", ag + "feature"}, {"POST", ag + "feature/doc"}, {"POST", ag + "feature/log"},
		{"GET", ag + "feature/team"}, {"POST", ag + "feature/assign"}, {"GET", ag + "feature/events"},
	} {
		if r := (&testEnv{srv: agent}).do(t, rt[0], rt[1], "{}", bearer); r.StatusCode != 404 {
			t.Errorf("agent %s %s: %d, want 404", rt[0], rt[1], r.StatusCode)
		}
	}
	if r := (&testEnv{srv: agent}).do(t, "GET", "/agent/notes", "", bearer); r.StatusCode != 200 {
		t.Fatalf("a kept agent route: %d", r.StatusCode)
	}
}
