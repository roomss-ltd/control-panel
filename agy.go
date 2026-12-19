package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// An agy (the Antigravity CLI) in a pane gets the same agent view as an omp: agy logs each step of a conversation
// as it ends (~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl: your message, a
// reply with its thinking and tool calls, a tool's result), and that log is copied, step by step as it grows, into
// Claude Code's transcript format by the copier Codex's rollouts use (codexMirrors with agy set, which sends each
// line through agyEntry), so the chat, the peek, the to-do list and the agent API read it like any other.

// agyCmd is the command the panel types into a pane to start agy (and, with --conversation, to resume one).
var agyCmd = cmp.Or(os.Getenv("CP_AGY_CMD"), "agy")

// agyConvRe matches the files of a conversation an agy holds open, and captures its id: the lock it keeps for as
// long as it is in the conversation, and the database it opens now and then.
var agyConvRe = regexp.MustCompile(`/\.gemini/antigravity-cli/(?:presence/([0-9a-f-]{36})\.lock|conversations/([0-9a-f-]{36})\.db)$`)

// agySession is the conversation an agy process is in: the one whose files it holds open (the newest written, if a
// /clear or /resume left the old one open for a moment), as the path of its step log. None before your first
// message: agy opens the conversation with it.
func agySession(pid int) (rollout, bool) {
	dir := "/proc/" + strconv.Itoa(pid) + "/fd"
	ents, _ := os.ReadDir(dir)
	var best rollout
	var at time.Time
	for _, e := range ents {
		l, err := os.Readlink(dir + "/" + e.Name())
		if err != nil {
			continue
		}
		m := agyConvRe.FindStringSubmatch(l)
		if m == nil {
			continue
		}
		id := m[1] + m[2]
		if fi, err := os.Stat(l); err == nil && (best.path == "" || fi.ModTime().After(at)) && best.id != id {
			root := filepath.Dir(filepath.Dir(l)) // ~/.gemini/antigravity-cli
			best, at = rollout{filepath.Join(root, "brain", id, ".system_generated/logs/transcript_full.jsonl"), id}, fi.ModTime()
		}
	}
	return best, best.path != ""
}

// agyLine is one step of an agy conversation's log.
type agyLine struct {
	Step      int    `json:"step_index"`
	Source    string `json:"source"` // USER_EXPLICIT, MODEL, SYSTEM
	Type      string `json:"type"`   // USER_INPUT, PLANNER_RESPONSE (a reply), GENERIC (a tool's result), SYSTEM_MESSAGE
	Status    string `json:"status"` // DONE, or RUNNING for a command left running in the background
	CreatedAt string `json:"created_at"`
	Model     string `json:"model"`
	Input     int64  `json:"input_tokens"`
	CacheRead int64  `json:"cache_read_tokens"`
	Output    int64  `json:"output_tokens"`
	Content   string `json:"content"`
	Thinking  string `json:"thinking"`
	Calls     []struct {
		Name string         `json:"name"`
		Args map[string]any `json:"args"`
	} `json:"tool_calls"`
}

// agyRequestRe takes what you typed out of the wrapping agy sends the model with it (the time, a settings change).
var agyRequestRe = regexp.MustCompile(`(?s)<USER_REQUEST>\n?(.*?)\n?</USER_REQUEST>`)

// agyEntry turns one agy step into Claude Code transcript entries (none for what the chat doesn't show). A tool's
// result names no call: agy writes each right after the reply that made the call, so results take the calls in turn.
func (m *codexMirror) agyEntry(l []byte) []obj {
	var e agyLine
	if json.Unmarshal(l, &e) != nil {
		return nil
	}
	entry := func(typ string, msg obj) obj {
		return obj{"type": typ, "timestamp": e.CreatedAt, "cwd": m.cwd, "message": msg}
	}
	switch e.Type {
	case "USER_INPUT":
		text := e.Content
		if r := agyRequestRe.FindStringSubmatch(text); r != nil {
			text = r[1]
		}
		if strings.TrimSpace(text) == "" {
			return nil
		}
		m.turnAt, m.agyCalls = unixOf(e.CreatedAt), nil
		out := []obj{entry("user", obj{"role": "user", "content": []obj{{"type": "text", "text": text}}})}
		if s := strings.Join(strings.Fields(text), " "); !m.titled {
			m.titled = true
			out = append(out, obj{"type": "ai-title", "aiTitle": trunc(s, 80)})
		}
		return out
	case "PLANNER_RESPONSE":
		var content []obj
		if strings.TrimSpace(e.Thinking) != "" {
			content = append(content, obj{"type": "thinking", "thinking": e.Thinking})
		}
		if strings.TrimSpace(e.Content) != "" {
			content = append(content, obj{"type": "text", "text": e.Content})
		}
		for i, c := range e.Calls {
			id := "agy-" + strconv.Itoa(e.Step) + "-" + strconv.Itoa(i)
			m.agyCalls = append(m.agyCalls, id)
			name, in := agyTool(c.Name, c.Args)
			content = append(content, obj{"type": "tool_use", "id": id, "name": name, "input": in})
		}
		m.model = cmp.Or(e.Model, m.model)
		if n := e.Input + e.CacheRead; n > 0 {
			m.used = n
		}
		msg := obj{"model": m.model, "content": content, "stop_reason": "tool_use",
			"usage": obj{"input_tokens": e.Input, "output_tokens": e.Output, "cache_read_input_tokens": e.CacheRead}}
		if len(e.Calls) > 0 {
			return []obj{entry("assistant", msg)}
		}
		msg["stop_reason"] = "end_turn" // a reply that calls no tool ends the turn
		out := []obj{entry("assistant", msg)}
		if t := unixOf(e.CreatedAt); m.turnAt > 0 && t >= m.turnAt {
			out = append(out, obj{"type": "system", "subtype": "turn_duration", "timestamp": e.CreatedAt, "durationMs": (t - m.turnAt) * 1000})
		}
		m.turnAt = 0
		return out
	case "GENERIC":
		if len(m.agyCalls) == 0 {
			return nil
		}
		id := m.agyCalls[0]
		m.agyCalls = m.agyCalls[1:]
		text, failed := agyResult(e.Content)
		if e.Status == "RUNNING" {
			text = "Started in the background\n" + text
		}
		return []obj{entry("user", obj{"role": "user", "content": []obj{{"type": "tool_result", "tool_use_id": id,
			"content": trunc(text, 30000), "is_error": failed}}})}
	}
	return nil
}

// agyExitRe reads a command's exit code from its result.
var agyExitRe = regexp.MustCompile(`^Command exited with code (\d+)`)

// agyResult is a tool result's text without the times agy heads it with, and whether it failed (a command that
// exited with a code other than 0).
func agyResult(s string) (string, bool) {
	ls := strings.Split(strings.ReplaceAll(s, "\r", ""), "\n")
	for len(ls) > 0 && (strings.HasPrefix(ls[0], "Created At:") || strings.HasPrefix(ls[0], "Completed At:") || strings.HasPrefix(ls[0], "Duration:")) {
		ls = ls[1:]
	}
	text := strings.Join(ls, "\n")
	c := agyExitRe.FindStringSubmatch(text)
	return text, c != nil && c[1] != "0"
}

// agyTool names an agy tool call the way the chat already draws Claude's (a command as Bash, files as Read, Write
// and Edit, its questions as AskUserQuestion, its plan as a TodoWrite); anything else keeps its own name and
// arguments.
func agyTool(name string, args map[string]any) (string, obj) {
	str := func(k string) string { s, _ := args[k].(string); return s }
	switch name {
	case "run_command":
		return "Bash", obj{"command": str("CommandLine"), "description": str("toolSummary")}
	case "read_file", "view_file":
		return "Read", obj{"file_path": str("Path")}
	case "write_file", "write_to_file":
		return "Write", obj{"file_path": str("Path"), "content": str("Content")}
	case "edit_file", "replace_file_content":
		if es, ok := args["Edits"].([]any); ok { // several replacements at once
			var edits []obj
			for _, x := range es {
				ed, _ := x.(map[string]any)
				o, _ := ed["Target"].(string)
				n, _ := ed["Replacement"].(string)
				edits = append(edits, obj{"old_string": o, "new_string": n})
			}
			return "MultiEdit", obj{"file_path": str("Path"), "edits": edits}
		}
		return "Edit", obj{"file_path": str("Path"), "old_string": str("Target"), "new_string": str("Replacement")}
	case "search_web":
		return "WebSearch", obj{"query": str("query")}
	case "ask_question":
		qs, _ := args["questions"].([]any)
		var out []obj
		for _, x := range qs {
			q, _ := x.(map[string]any)
			text, _ := q["question"].(string)
			multi, _ := q["is_multi_select"].(bool)
			opts, _ := q["options"].([]any)
			var choices []obj
			for _, o := range opts {
				if s, ok := o.(string); ok {
					choices = append(choices, obj{"label": s})
				}
			}
			out = append(out, obj{"question": text, "options": choices, "multiSelect": multi})
		}
		return "AskUserQuestion", obj{"questions": out}
	case "update_steps":
		ss, _ := args["steps"].([]any)
		todos := []obj{}
		for _, x := range ss {
			s, _ := x.(map[string]any)
			title, _ := s["title"].(string)
			st, _ := s["status"].(string)
			switch st {
			case "done", "completed":
				st = "completed"
			case "in_progress", "running", "active":
				st = "in_progress"
			default:
				st = "pending"
			}
			todos = append(todos, obj{"content": title, "status": st, "activeForm": title})
		}
		return "TodoWrite", obj{"todos": todos}
	}
	if args == nil {
		args = obj{}
	}
	return name, args
}

// agyQuiet is how long an agy's log must have been still before its screen is read for a turn you stopped: Esc
// ends a turn without a word in the log.
const agyQuiet = 10 * time.Second

// agyAgent is the tracker's view of the agy in pane k: its conversation from the copy of its log, and its status
// from how that conversation ends (agy has no hooks the panel reads): a reply that called no tool means it waits on
// you, a question waiting on its answer that it asks you something, anything else that it works, unless its screen
// says it stopped (Esc: no spinner, no dialog). A new agy is an agent with no conversation yet: its chat opens
// empty, ready for your first message, unless it asks something first (whether you trust a new folder).
func (t *termTracker) agyAgent(k string, in paneInfo, now time.Time) *agentInfo {
	cp := claudeProc{PID: in.AgentPID, Cwd: in.Cwd, Status: "idle"}
	if st, ok := t.startOf(in.AgentPID); ok {
		cp.State = st.State
	}
	r, ok := agySession(in.AgentPID)
	if !ok {
		if t.agyRead(k, now).dialog {
			cp.Status, cp.WaitingFor = "waiting", "Needs your answer"
		}
		return &agentInfo{cp: cp, kind: "agy"}
	}
	m := t.agy.sync(r.path, filepath.Join(t.agy.dir, r.id+".jsonl"))
	t.tr.mu.Lock()
	t.tr.paths[r.id] = m.out
	t.tr.mu.Unlock()
	cp.SessionID = r.id
	ag := &agentInfo{cp: cp, kind: "agy", window: contextWindow(m.model, m.used)}
	ag.tail, ag.path = t.tr.tail(r.id)
	ag.tail.ctx, ag.tail.model = m.used, m.model
	switch {
	case ag.tail.final:
	case strings.HasPrefix(ag.tail.doing, "AskUserQuestion:"):
		ag.cp.Status, ag.cp.WaitingFor = "waiting", "Needs your answer"
	case ag.tail.doing != "" && now.Sub(ag.tail.mtime) >= agyQuiet && t.agyRead(k, now).stopped:
		ag.tail.doing, ag.tail.final = cmp.Or(t.agyRead(k, now).warn, "Interrupted"), true
	case ag.tail.doing != "":
		ag.cp.Status = "busy"
	}
	ag.cp.Since = ag.tail.mtime.Unix()
	if ag.path != "" {
		ag.subs = t.subs.list(ag.path, ag.cp.Status != "idle", now)
	}
	return ag
}

// agyRead reads pane k's screen, at most every 5 s: whether a dialog is up, and whether the turn ended in silence
// (no spinner, no dialog).
func (t *termTracker) agyRead(k string, now time.Time) agyScreen {
	pr := t.agyScreens[k]
	if now.Sub(pr.at) >= 5*time.Second {
		pr = agyScreen{at: now}
		if s, id, ok := splitPaneKey(k); ok {
			if screen, err := t.z.dump(s, id); err == nil {
				pr.dialog = agyPrompt(screen) != nil
				pr.stopped = !pr.dialog && !agySpinRe.MatchString(screen)
				pr.warn = agyWarn(screen)
			}
		}
		t.agyScreens[k] = pr
	}
	return pr
}

// agyScreen is what the last read of an agy's screen said.
type agyScreen struct {
	at              time.Time
	dialog, stopped bool
	warn            string // the error that ended the turn, if one did
}

// agyWarn is the error agy printed under your last message ("⚠ This service has been disabled…", a lost
// connection), cut to its first sentence, when nothing came after it: agy writes no step for a turn that failed, so
// without it the turn would read as one you stopped.
func agyWarn(screen string) string {
	lines := strings.Split(strings.TrimRight(screen, "\n"), "\n")
	rules := 0
	for i := len(lines) - 1; i >= 0 && i >= len(lines)-40; i-- {
		l := strings.TrimSpace(lines[i])
		switch {
		case strings.HasPrefix(l, "─"):
			rules++
		case rules < 2: // the footer and the input box, between the bottom two rules
		case strings.HasPrefix(l, "> "): // a message after the error
			return ""
		case strings.HasPrefix(l, "⚠"):
			w := strings.TrimSpace(strings.TrimPrefix(l, "⚠"))
			for _, m := range lines[i+1 : min(i+6, len(lines))] {
				if m = strings.TrimSpace(m); m == "" || strings.HasPrefix(m, "─") || strings.HasSuffix(w, ".") {
					break
				}
				w += " " + m
			}
			if j := strings.Index(w, ". "); j > 0 {
				w = w[:j+1]
			}
			return w
		}
	}
	return ""
}

// agySpinRe matches the line agy draws while it works: a braille spinner, then what it does ("Generating...").
var agySpinRe = regexp.MustCompile(`(?m)^\s*[\x{2800}-\x{28FF}]\s`)

// agyNavRe matches the footer under agy's dialogs (a question, the folder trust dialog) and under its slash menu;
// what Enter does changes with the option ("enter Select", "enter Confirm", "enter Write-in").
var agyNavRe = regexp.MustCompile(`↑/↓ Navigate · enter \w`)

// agyQuestionRe takes the question out of agy's heading for it ("Question 1/2: Which colour?").
var agyQuestionRe = regexp.MustCompile(`^Question \d+/\d+:\s*`)

// agyPrompt reads the dialog an agy has on screen: the lines between the rule above it and its footer, numbered
// options ("> 1. Red") or plain ones ("> Yes, I trust this folder"), "Write-in..." the option to type an answer
// into. The slash-command menu has the same footer and is no dialog.
func agyPrompt(screen string) *Prompt {
	lines := strings.Split(screen, "\n")
	f := -1
	for i := len(lines) - 1; i >= 0 && f < 0; i-- {
		if agyNavRe.MatchString(lines[i]) {
			f = i
		}
	}
	if f < 0 {
		return nil
	}
	s := f
	for s > 0 && f-s < 30 && !(strings.ContainsRune(lines[s-1], '─') && borderRe.MatchString(lines[s-1])) &&
		!strings.HasPrefix(strings.TrimSpace(lines[s]), "Accessing workspace:") { // the trust dialog's heading: the shell is above it
		s--
	}
	p := &Prompt{agy: true}
	var text []string
	for _, l := range lines[s:f] {
		label, marked := labelOf(l)
		switch m := optRe.FindStringSubmatch(l); {
		case m != nil:
			o := PromptOpt{N: m[2], Label: trunc(m[3], 120), Sel: m[1] != ""}
			o.Text = strings.HasPrefix(o.Label, "Write-in")
			p.Opts = append(p.Opts, o)
		case marked || (len(p.Opts) > 0 && label != "" && indentOf(l) > 0 && p.Opts[0].N == ""):
			p.Opts = append(p.Opts, PromptOpt{Label: trunc(label, 120), Sel: marked})
		case label != "" && len(p.Opts) == 0:
			text = append(text, trunc(label, 300))
		}
	}
	if len(p.Opts) == 0 {
		return nil
	}
	for _, o := range p.Opts {
		if o.Sel && strings.HasPrefix(o.Label, "/") {
			return nil // the slash menu
		}
	}
	for i := len(text) - 1; i >= 0; i-- {
		if strings.Contains(text[i], "?") {
			p.Q = agyQuestionRe.ReplaceAllString(text[i], "")
			text = append(text[:i], text[i+1:]...)
			break
		}
	}
	if len(text) > 6 {
		text = text[len(text)-6:]
	}
	if len(text) > 0 {
		p.Ctx = text
	}
	p.sign()
	return p
}

// agySteps are the keys that answer an agy dialog: the highlight moved to the option, Enter; for Write-in, Enter
// opens a field ("Your answer:") that takes the text and its own Enter.
func (p *Prompt) agySteps(a Answer) ([]keyStep, error) {
	pos := 0
	for i, o := range p.Opts {
		if o.Sel {
			pos = i
		}
	}
	text := strings.Join(strings.Fields(a.Text), " ") // one line: a newline would send it
	for i, o := range p.Opts {
		if o.Label != a.Choose {
			continue
		}
		var k []string
		for ; pos < i; pos++ {
			k = append(k, "Down")
		}
		for ; pos > i; pos-- {
			k = append(k, "Up")
		}
		k = append(k, "Enter")
		if !o.Text {
			return []keyStep{{Keys: k}}, nil
		}
		if text == "" {
			return nil, errNoText
		}
		return []keyStep{{Keys: k}, {Text: text}, {Keys: []string{"Enter"}}}, nil
	}
	return nil, errors.New("no such option on screen")
}

// agySkillsDir is agy's own skill folder (under home); agyClaudeSkills are the folders of Claude Code's skills
// linked into it, a skill a folder holding SKILL.md: your own, and each synced bundle's.
const agySkillsDir = ".gemini/antigravity-cli/skills"

var agyClaudeSkills = []string{".claude/skills/*", ".claude/skills/synced/*/*"}

// init links Claude Code's skills into agy's skill folder on a real panel's start (a test panel,
// -insecure-no-access, never touches ~/.gemini), where agy is installed. agy reads skills when it starts.
func init() {
	routeHooks = append(routeHooks, func(s *server, _ *http.ServeMux) {
		if s.cfg.insecure || s.cfg.home == "" {
			return
		}
		linked, err := agySkillsLink(s.cfg.home)
		if err != nil {
			log.Printf("agy skills: %v", err)
		}
		if linked != "" {
			s.audit.add("agy-skills", linked, "")
		}
	})
}

// agySkillsLink makes each of Claude Code's skills a link in agy's skill folder, so agy has the same skills: a
// link is made when missing, and replaced when it dangles or points at another skill of Claude's (a synced bundle
// moved); anything else of that name (agy's own skill) stays. A link of the panel's whose skill is gone is
// removed. linked names the links made or removed.
func agySkillsLink(home string) (linked string, err error) {
	dir := filepath.Join(home, agySkillsDir)
	if _, err := os.Stat(filepath.Dir(dir)); err != nil {
		return "", nil // no agy here
	}
	want := map[string]string{}
	for _, g := range agyClaudeSkills {
		ms, _ := filepath.Glob(filepath.Join(home, g, "SKILL.md"))
		for _, m := range ms {
			if d := filepath.Dir(m); want[filepath.Base(d)] == "" {
				want[filepath.Base(d)] = d
			}
		}
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	ours := func(target string) bool { return strings.HasPrefix(target, filepath.Join(home, ".claude/skills")+"/") }
	var did []string
	var errs []error
	ents, _ := os.ReadDir(dir)
	for _, e := range ents { // the panel's links to skills Claude no longer has
		l := filepath.Join(dir, e.Name())
		if t, err := os.Readlink(l); err == nil && ours(t) && want[e.Name()] == "" {
			if os.Remove(l) == nil {
				did = append(did, "-"+e.Name())
			}
		}
	}
	for name, target := range want {
		l := filepath.Join(dir, name)
		fi, err := os.Lstat(l)
		switch {
		case errors.Is(err, os.ErrNotExist):
		case err != nil:
			errs = append(errs, err)
			continue
		case fi.Mode()&os.ModeSymlink == 0: // a real folder of that name: agy's own skill
			continue
		default:
			t, _ := os.Readlink(l)
			if t == target || !ours(t) { // already made, or a link of the owner's
				continue
			}
			os.Remove(l)
		}
		if err := os.Symlink(target, l); err != nil {
			errs = append(errs, err)
			continue
		}
		did = append(did, name)
	}
	return strings.Join(did, " "), errors.Join(errs...)
}
