package main

import (
	"bytes"
	"cmp"
	_ "embed"
	"encoding/json"
	"errors"
	"html"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// An omp (the oh-my-pi coding agent) in a pane gets the same agent view as a Codex: the session file omp appends to
// and keeps open (~/.omp/agent/sessions/<folder>/<time>_<id>.jsonl) is copied, entry by entry as it grows, into a
// file in Claude Code's transcript format by the copier Codex's rollouts use (codexMirrors with omp set, which
// sends each line through ompEntry), so the chat, the peek, the to-do list and the agent API read it like any other.

// ompSessionRe matches the path of an omp session file and captures its session id. A subagent's file sits deeper
// (in a folder named after its parent), so it doesn't match.
var ompSessionRe = regexp.MustCompile(`/\.omp/.*sessions/[^/]+/[^/]*_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$`)

// ompSession is the session file an omp process is writing: the one it holds open, the newest written if it holds
// more than one (a /new or /resume can leave the old one open for a moment).
func ompSession(pid int) (rollout, bool) {
	dir := "/proc/" + strconv.Itoa(pid) + "/fd"
	ents, _ := os.ReadDir(dir)
	var best rollout
	var at time.Time
	for _, e := range ents {
		l, err := os.Readlink(dir + "/" + e.Name())
		if err != nil {
			continue
		}
		m := ompSessionRe.FindStringSubmatch(l)
		if m == nil {
			continue
		}
		if fi, err := os.Stat(l); err == nil && (best.path == "" || fi.ModTime().After(at)) {
			best, at = rollout{l, m[1]}, fi.ModTime()
		}
	}
	return best, best.path != ""
}

// ompLine is one line of an omp session file, with the fields ompEntry reads.
type ompLine struct {
	Type          string `json:"type"`
	Timestamp     string `json:"timestamp"`
	Cwd           string `json:"cwd"`           // session: where it started
	Model         string `json:"model"`         // model_change: provider/model
	ThinkingLevel string `json:"thinkingLevel"` // thinking_level_change
	Title         string `json:"title"`         // title, title_change
	Purpose       string `json:"purpose"`       // model_usage: what omp asked a model for ("task-label": a subagent's name)
	Completion    struct {
		Prompt, Reply string
	} `json:"completion"`
	Message struct {
		Role         string          `json:"role"` // user, assistant, toolResult
		Content      json.RawMessage `json:"content"`
		Model        string          `json:"model"`
		StopReason   string          `json:"stopReason"` // stop, toolUse, length, aborted, error
		ErrorMessage string          `json:"errorMessage"`
		Usage        struct {
			Input, Output, CacheRead, CacheWrite int64
		} `json:"usage"`
		ToolCallID string          `json:"toolCallId"`
		ToolName   string          `json:"toolName"`
		IsError    bool            `json:"isError"`
		Details    json.RawMessage `json:"details"`
	} `json:"message"`
}

// ompBlock is one content block of an omp message.
type ompBlock struct {
	Type      string         `json:"type"` // text, thinking, toolCall, image
	Text      string         `json:"text"`
	Thinking  string         `json:"thinking"`
	ID        string         `json:"id"`
	Name      string         `json:"name"`
	Arguments map[string]any `json:"arguments"`
}

// ompHeld are the tools whose call is written when its result comes: the result holds what the chat draws (the
// edit's diff, the whole to-do list), the call only omp's own shorthand for it.
var ompHeld = map[string]bool{"edit": true, "todo": true}

// ompEntry turns one omp session entry into Claude Code transcript entries (none for what the chat doesn't show).
func (m *codexMirror) ompEntry(l []byte) []obj {
	var e ompLine
	if json.Unmarshal(l, &e) != nil {
		return nil
	}
	t := unixOf(e.Timestamp)
	entry := func(typ string, msg obj) obj {
		return obj{"type": typ, "timestamp": e.Timestamp, "cwd": m.cwd, "effort": m.effort, "message": msg}
	}
	note := func(text string) []obj {
		return []obj{{"type": "system", "subtype": "informational", "timestamp": e.Timestamp, "content": text}}
	}
	switch e.Type {
	case "session":
		m.cwd = cmp.Or(e.Cwd, m.cwd)
	case "model_change":
		_, id, ok := strings.Cut(e.Model, "/")
		if !ok {
			id = e.Model
		}
		was := m.model
		m.model = id
		if was != "" && id != was { // a /model: the chat shows it at once, not with the next reply
			return note("Set model to `" + id + "`")
		}
	case "thinking_level_change":
		m.effort = e.ThinkingLevel
	case "title", "title_change":
		if s := strings.Join(strings.Fields(e.Title), " "); s != "" {
			m.titled = true
			return []obj{{"type": "ai-title", "aiTitle": trunc(s, 80)}}
		}
	case "compaction":
		return []obj{{"type": "system", "subtype": "compact_boundary", "timestamp": e.Timestamp, "content": "Compacted"}}
	case "model_usage":
		if e.Purpose == "task-label" {
			m.ompLabel(e.Completion.Prompt, e.Completion.Reply)
		}
	case "message":
		var bs []ompBlock
		if json.Unmarshal(e.Message.Content, &bs) != nil { // a plain string
			var s string
			json.Unmarshal(e.Message.Content, &s)
			bs = []ompBlock{{Type: "text", Text: s}}
		}
		switch e.Message.Role {
		case "user":
			m.turnAt = t
			var content []obj
			var text []string
			for _, b := range bs {
				switch b.Type {
				case "text":
					content = append(content, obj{"type": "text", "text": b.Text})
					text = append(text, b.Text)
				case "image":
					content = append(content, obj{"type": "image"})
				}
			}
			if len(content) == 0 {
				return nil
			}
			out := []obj{entry("user", obj{"role": "user", "content": content})}
			if s := strings.Join(strings.Fields(strings.Join(text, " ")), " "); !m.titled && s != "" { // until omp names it
				m.titled = true
				out = append(out, obj{"type": "ai-title", "aiTitle": trunc(s, 80)})
			}
			return out
		case "assistant":
			return m.ompReply(e, bs, entry)
		case "toolResult":
			return m.ompResult(e, bs, entry)
		}
	}
	return nil
}

// ompReply translates one of the model's messages: its words, thoughts and tool calls, its usage (how full the
// context is), and how it ended (a finished turn, an interrupt, an error).
func (m *codexMirror) ompReply(e ompLine, bs []ompBlock, entry func(string, obj) obj) []obj {
	var content []obj
	for _, b := range bs {
		switch b.Type {
		case "text":
			if strings.TrimSpace(b.Text) != "" {
				content = append(content, obj{"type": "text", "text": b.Text})
			}
		case "thinking":
			if strings.TrimSpace(b.Thinking) != "" {
				content = append(content, obj{"type": "thinking", "thinking": b.Thinking})
			}
		case "toolCall":
			if ompHeld[b.Name] {
				m.held[b.ID] = b.Name
				continue
			}
			if b.Name == "task" {
				content = append(content, m.ompTasks(b)...)
				continue
			}
			name, in := m.ompTool(b.Name, b.Arguments)
			content = append(content, obj{"type": "tool_use", "id": b.ID, "name": name, "input": in})
		}
	}
	u := e.Message.Usage
	if n := u.Input + u.CacheRead + u.CacheWrite; n > 0 {
		m.used = n
	}
	model := cmp.Or(e.Message.Model, m.model)
	msg := obj{"model": model, "content": content, "usage": obj{"input_tokens": u.Input, "output_tokens": u.Output,
		"cache_read_input_tokens": u.CacheRead, "cache_creation_input_tokens": u.CacheWrite}}
	var out []obj
	switch e.Message.StopReason {
	case "stop":
		msg["stop_reason"] = "end_turn"
	case "toolUse":
		msg["stop_reason"] = "tool_use"
	case "length":
		msg["stop_reason"] = "max_tokens"
	case "error": // it failed for good: the turn ends on omp's own words for it
		msg["content"] = append(content, obj{"type": "text", "text": cmp.Or(e.Message.ErrorMessage, "The request failed")})
		ent := entry("assistant", msg)
		ent["isApiErrorMessage"] = true
		m.turnAt = 0
		return []obj{ent}
	}
	if len(content) > 0 || msg["stop_reason"] == "end_turn" {
		out = append(out, entry("assistant", msg))
	}
	switch e.Message.StopReason {
	case "aborted": // you stopped it (Esc)
		m.turnAt = 0
		out = append(out, entry("user", obj{"role": "user", "content": "[Request interrupted by user]"}))
	case "stop":
		if t := unixOf(e.Timestamp); m.turnAt > 0 && t >= m.turnAt {
			out = append(out, obj{"type": "system", "subtype": "turn_duration", "timestamp": e.Timestamp, "durationMs": (t - m.turnAt) * 1000})
		}
		m.turnAt = 0
	}
	return out
}

// ompResult translates a tool's result. A held call (ompHeld) is written now, ahead of it, from what the result
// says: an edit as an Edit with its diff, the to-do list as a TodoWrite.
func (m *codexMirror) ompResult(e ompLine, bs []ompBlock, entry func(string, obj) obj) []obj {
	var text []string
	for _, b := range bs {
		switch b.Type {
		case "text":
			text = append(text, b.Text)
		case "image":
			text = append(text, "[image]")
		}
	}
	id := e.Message.ToolCallID
	if names, ok := m.ompJobs[id]; ok { // one result per agent the call started: each is a row of its own
		delete(m.ompJobs, id)
		var out []obj
		for i, n := range names {
			t := "Started in the background"
			if i == 0 {
				t = strings.Join(text, "\n")
			}
			out = append(out, entry("user", obj{"role": "user", "content": []obj{{"type": "tool_result", "tool_use_id": id + "-" + n,
				"content": trunc(t, 30000), "is_error": e.Message.IsError}}}))
		}
		return out
	}
	if e.Message.ToolName == "ask" {
		if a := ompAnswers(e.Message.Details); a != "" {
			text = []string{a}
		}
	}
	var out []obj
	if name, ok := m.held[id]; ok {
		delete(m.held, id)
		tool, in := ompHeldCall(name, e.Message.Details)
		out = append(out, entry("assistant", obj{"model": m.model, "content": []obj{{"type": "tool_use", "id": id, "name": tool, "input": in}}}))
	}
	return append(out, entry("user", obj{"role": "user", "content": []obj{{"type": "tool_result", "tool_use_id": id,
		"content": trunc(strings.Join(text, "\n"), 30000), "is_error": e.Message.IsError}}}))
}

// ompHeldCall is the call an edit or a to-do update stands for, read from its result's details.
func ompHeldCall(name string, raw json.RawMessage) (string, obj) {
	var d struct {
		Path, Diff, OldText, NewText string
		Phases                       []struct {
			Tasks []struct{ Content, Status string }
		}
	}
	json.Unmarshal(raw, &d)
	switch name {
	case "edit":
		if old, nu, ok := ompDiff(d.Diff); ok && d.Path != "" {
			return "Edit", obj{"file_path": d.Path, "old_string": old, "new_string": nu}
		}
		return "Edit", obj{"file_path": d.Path}
	case "todo":
		todos := []obj{}
		for _, p := range d.Phases {
			for _, t := range p.Tasks {
				todos = append(todos, obj{"content": t.Content, "status": t.Status, "activeForm": t.Content})
			}
		}
		return "TodoWrite", obj{"todos": todos}
	}
	return name, obj{}
}

// ompDiffRe matches a line of an omp edit's diff: a mark (space, - or +), the line number, a bar, the line.
var ompDiffRe = regexp.MustCompile(`^([ +-])\s*\d*\|(.*)$`)

// ompDiff reads an omp edit's diff as an Edit's old and new text: context with the removed lines, context with the
// added ones.
func ompDiff(diff string) (old, nu string, ok bool) {
	var o, n []string
	for _, l := range strings.Split(diff, "\n") {
		mm := ompDiffRe.FindStringSubmatch(l)
		if mm == nil {
			continue
		}
		switch mm[1] {
		case "-":
			o = append(o, mm[2])
		case "+":
			n = append(n, mm[2])
		default:
			o, n = append(o, mm[2]), append(n, mm[2])
		}
	}
	return strings.Join(o, "\n"), strings.Join(n, "\n"), len(o)+len(n) > 0
}

// ompTool names an omp tool call the way the chat already draws Claude's (a command as Bash, a file as Read or
// Write with its full path, searches as Grep and Glob); anything else keeps its own name and arguments.
func (m *codexMirror) ompTool(name string, args map[string]any) (string, obj) {
	str := func(k string) string { s, _ := args[k].(string); return s }
	path := func() string {
		p := str("path")
		if p != "" && !filepath.IsAbs(p) && m.cwd != "" && !strings.Contains(p, "://") {
			p = filepath.Join(m.cwd, p)
		}
		return p
	}
	switch name {
	case "bash":
		return "Bash", obj{"command": str("command")}
	case "read":
		return "Read", obj{"file_path": path()}
	case "write":
		// omp writes to its subagents too: agent://<name or all> is a message to them, proc://<name>/kill stops one
		if to, ok := strings.CutPrefix(str("path"), "agent://"); ok {
			return "SendMessage", obj{"to": to, "message": str("content")}
		}
		if p, ok := strings.CutPrefix(str("path"), "proc://"); ok {
			return "TaskStop", obj{"task_id": strings.TrimSuffix(p, "/kill")}
		}
		return "Write", obj{"file_path": path(), "content": str("content")}
	case "grep":
		return "Grep", obj{"pattern": str("pattern"), "path": str("path")}
	case "glob":
		return "Glob", obj{"pattern": str("pattern"), "path": str("path")}
	case "web_search":
		return "WebSearch", obj{"query": str("query")}
	case "ask":
		if qs := ompForm(str("html")); len(qs) > 0 {
			return "AskUserQuestion", obj{"questions": qs}
		}
	}
	if args == nil {
		args = obj{}
	}
	return name, args
}

// ompAgent is the tracker's view of the omp in a pane: its conversation from the copy of its session file, and its
// status from how that conversation ends (omp has no hooks): a reply that ended its turn means it waits on you, an
// ask tool waiting on its answer that it asks you something, anything else that it works. omp makes its session
// file with your first message, so a new omp is an agent with no conversation yet: its chat opens empty, ready
// for that message.
func (t *termTracker) ompAgent(in paneInfo, now time.Time) *agentInfo {
	cp := claudeProc{PID: in.AgentPID, Cwd: in.Cwd, Status: "idle"}
	if st, ok := t.startOf(in.AgentPID); ok {
		cp.State = st.State
	}
	r, ok := ompSession(in.AgentPID)
	if !ok {
		return &agentInfo{cp: cp, kind: "omp"}
	}
	m := t.omp.sync(r.path, filepath.Join(t.omp.dir, r.id+".jsonl"))
	t.tr.mu.Lock()
	t.tr.paths[r.id] = m.out
	t.tr.mu.Unlock()
	cp.SessionID, cp.Cwd = r.id, cmp.Or(m.cwd, cp.Cwd)
	ag := &agentInfo{cp: cp, kind: "omp", window: contextWindow(m.model, m.used)}
	ag.tail, ag.path = t.tr.tail(r.id)
	ag.tail.ctx, ag.tail.model = m.used, m.model
	switch {
	case ag.tail.final:
	case strings.HasPrefix(ag.tail.doing, "AskUserQuestion:"):
		ag.cp.Status, ag.cp.WaitingFor = "waiting", "Needs your answer"
	case ag.tail.doing != "": // "" with no turn yet: nothing said, nothing to work on
		ag.cp.Status = "busy"
	}
	ag.cp.Since = ag.tail.mtime.Unix()
	t.ompSubagents(r.path, m, now)
	if ag.path != "" {
		ag.subs = t.subs.list(ag.path, ag.cp.Status != "idle", now)
	}
	if ag.tail.final && len(bgAgents(ag.subs)) > 0 { // its turn is over, its subagents still work: as Claude Code's
		ag.cp.Status = "busy"
	}
	return ag
}

// ompTasks translates a task call (omp starting subagents) into one Agent call per agent, and writes each agent's
// meta file beside where its copy goes, as Claude Code does for its own, so the subagent list names it and the
// chat's "see this subagent" finds it. Its name stands as its description until omp labels it (ompLabel).
func (m *codexMirror) ompTasks(b ompBlock) []obj {
	ts, _ := b.Arguments["tasks"].([]any)
	var out []obj
	var names []string
	for _, x := range ts {
		t, _ := x.(map[string]any)
		name, _ := t["name"].(string)
		if !subIDRe.MatchString(name) {
			continue
		}
		task, _ := t["task"].(string)
		kind, _ := t["agent"].(string)
		id := b.ID + "-" + name
		names = append(names, name)
		if m.ompSubs == nil {
			m.ompSubs = map[string]obj{}
		}
		text := []rune(strings.Join(strings.Fields(task), " "))
		m.ompSubs[name] = obj{"agentType": cmp.Or(kind, "task"), "description": name, "toolUseId": id, "requestShape": "background",
			"text": string(text[:min(len(text), 100)])}
		m.ompMeta(name)
		out = append(out, obj{"type": "tool_use", "id": id, "name": "Agent", "input": obj{"description": name, "prompt": task, "subagent_type": cmp.Or(kind, "task")}})
	}
	if len(names) > 0 {
		if m.ompJobs == nil {
			m.ompJobs = map[string][]string{}
		}
		m.ompJobs[b.ID] = names
	}
	return out
}

// ompMeta writes a subagent's meta file (agent-<name>.meta.json) from what ompTasks and ompLabel know of it.
func (m *codexMirror) ompMeta(name string) {
	meta := obj{}
	for k, v := range m.ompSubs[name] {
		if k != "text" {
			meta[k] = v
		}
	}
	b, _ := json.Marshal(meta)
	os.MkdirAll(m.subs, 0o700)
	os.WriteFile(filepath.Join(m.subs, "agent-"+name+".meta.json"), b, 0o600)
}

// ompTitleRe reads the label omp's small model gave a subagent's task.
var ompTitleRe = regexp.MustCompile(`(?s)<title>\s*(.*?)\s*</title>`)

// ompLabel takes the short label omp has a small model write for each subagent ("Audit the docs for stale
// claims") as that subagent's description: the label's prompt quotes the agent's task, which names the agent.
func (m *codexMirror) ompLabel(prompt, reply string) {
	t := ompTitleRe.FindStringSubmatch(reply)
	if t == nil {
		return
	}
	p := strings.Join(strings.Fields(prompt), " ")
	for name, s := range m.ompSubs {
		if text, _ := s["text"].(string); text != "" && strings.Contains(p, text) {
			s["description"] = name + ": " + trunc(strings.Join(strings.Fields(t[1]), " "), 100)
			m.ompMeta(name)
			return
		}
	}
}

// ompSubagents copies the session files of an omp's subagents (<its session file, less .jsonl>/<name>.jsonl) to
// where the subagent list reads Claude Code's (agent-<name>.jsonl under the copy's subagents folder). One that
// hasn't been written within subagentQuiet is left alone: it isn't listed, and is copied once it's opened.
func (t *termTracker) ompSubagents(session string, m codexMirror, now time.Time) {
	files, _ := filepath.Glob(filepath.Join(strings.TrimSuffix(session, ".jsonl"), "*.jsonl"))
	for _, f := range files {
		name := strings.TrimSuffix(filepath.Base(f), ".jsonl")
		fi, err := os.Stat(f)
		if !subIDRe.MatchString(name) || err != nil || now.Sub(fi.ModTime()) > subagentQuiet {
			continue
		}
		t.omp.sync(f, filepath.Join(m.subs, "agent-"+name+".jsonl"))
	}
}

// ompLiveSrc is the omp extension that shares a reply while it streams (omp_live.js): omp writes a reply to its
// session file only once it is whole, so without it the chat sees nothing of a reply that streams for minutes.
//
//go:embed omp_live.js
var ompLiveSrc []byte

// ompLiveName is the extension's file in omp's user extension folder; ompLiveMark opens it, so a file of that name
// that isn't ours (the owner's own) is never overwritten.
const (
	ompLiveName = ".omp/agent/extensions/cp-live.js"
	ompLiveMark = "// omp_live.js:"
	ompLiveOld  = 2 * time.Minute // a live file not written for this long is an omp that died mid-reply
)

// init installs the extension on a real panel's start (a test panel, -insecure-no-access, never touches ~/.omp),
// where omp is installed. omp loads extensions when it starts: an omp already running gets it with its next start.
func init() {
	routeHooks = append(routeHooks, func(s *server, _ *http.ServeMux) {
		if s.cfg.insecure || s.cfg.home == "" {
			return
		}
		changed, err := ompLiveInstall(s.cfg.home)
		if err != nil {
			log.Printf("omp live extension: %v", err)
		} else if changed {
			s.audit.add("omp-live", "installed ~/"+ompLiveName, "")
		}
	})
}

// ompLiveInstall writes the extension into home's omp folder when omp is there and the file is missing, outdated
// or already ours. changed says it was written.
func ompLiveInstall(home string) (changed bool, err error) {
	if _, err := os.Stat(filepath.Join(home, ".omp/agent")); err != nil {
		return false, nil // no omp here
	}
	f := filepath.Join(home, ompLiveName)
	old, err := os.ReadFile(f)
	switch {
	case err == nil && bytes.Equal(old, ompLiveSrc):
		return false, nil
	case err == nil && !bytes.HasPrefix(old, []byte(ompLiveMark)):
		return false, errors.New(f + " is not the panel's: left as it is")
	case err != nil && !errors.Is(err, os.ErrNotExist):
		return false, err
	}
	if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
		return false, err
	}
	return true, writeFileAtomic(f, ompLiveSrc, 0o644)
}

// ompLiveFile is where the extension keeps the reply under way of the omp with this pid, under the copies' folder.
func ompLiveFile(dir string, pid int) string {
	return filepath.Join(dir, "live", strconv.Itoa(pid)+".json")
}

// ompLive reads the reply an omp is writing, as its extension keeps it in file (one omp session line), as chat items:
// what the chat draws below the turn until the whole reply is in the session file. None when there is no such
// reply, or it is from an omp that died mid-reply. A subagent call is left out (the task call's translation writes
// its agents' meta files), and so are the calls written with their result (ompHeld).
func ompLive(file string, now time.Time) []ChatItem {
	if fi, err := os.Stat(file); err != nil || now.Sub(fi.ModTime()) > ompLiveOld {
		return nil
	}
	b, err := os.ReadFile(file)
	var e ompLine
	if err != nil || json.Unmarshal(b, &e) != nil || e.Message.Role != "assistant" {
		return nil
	}
	var bs []ompBlock
	json.Unmarshal(e.Message.Content, &bs)
	bs = slices.DeleteFunc(bs, func(b ompBlock) bool { return b.Type == "toolCall" && b.Name == "task" })
	m := codexMirror{omp: true, held: map[string]string{}}
	var ls [][]byte
	for _, o := range m.ompReply(e, bs, func(typ string, msg obj) obj {
		return obj{"type": typ, "timestamp": e.Timestamp, "message": msg}
	}) {
		if l, err := json.Marshal(o); err == nil {
			ls = append(ls, l)
		}
	}
	items, _ := parseChatOpen(ls, true)
	return slices.DeleteFunc(items, func(it ChatItem) bool { return it.K == "model" }) // the chat has it from the session file
}

// The parts of an ask call's form that ompForm reads.
var (
	ompFieldsetRe = regexp.MustCompile(`(?is)<fieldset[^>]*>(.*?)</fieldset>`)
	ompLegendRe   = regexp.MustCompile(`(?is)<legend[^>]*>(.*?)</legend>`)
	ompLabelRe    = regexp.MustCompile(`(?is)<label[^>]*>(.*?)</label>`)
	ompInputRe    = regexp.MustCompile(`(?is)<(input|textarea|select)\b([^>]*)>`)
	ompOptionRe   = regexp.MustCompile(`(?is)<option\b[^>]*>(.*?)</option>`)
	ompTagRe      = regexp.MustCompile(`(?s)<[^>]*>`)
	ompTypeRe     = regexp.MustCompile(`(?i)\btype\s*=\s*["']?(\w+)`)
)

// ompForm reads the questions of an ask call's HTML form: each fieldset's legend and its choices (radio buttons, or
// checkboxes for several answers, or a select's options); a text field asks for words, with no choices.
func ompForm(form string) []obj {
	plain := func(s string) string {
		return strings.Join(strings.Fields(html.UnescapeString(ompTagRe.ReplaceAllString(s, " "))), " ")
	}
	var qs []obj
	for _, fs := range ompFieldsetRe.FindAllStringSubmatch(form, -1) {
		q := obj{"question": "", "options": []obj{}, "multiSelect": false}
		if l := ompLegendRe.FindStringSubmatch(fs[1]); l != nil {
			q["question"] = trunc(plain(l[1]), 300)
		}
		var opts []obj
		for _, l := range ompLabelRe.FindAllStringSubmatch(fs[1], -1) {
			in := ompInputRe.FindStringSubmatch(l[1])
			kind := ""
			if in != nil {
				if k := ompTypeRe.FindStringSubmatch(in[2]); k != nil {
					kind = strings.ToLower(k[1])
				}
			}
			switch {
			case kind == "radio" || kind == "checkbox":
				q["multiSelect"] = q["multiSelect"] == true || kind == "checkbox"
				opts = append(opts, obj{"label": trunc(plain(l[1]), 200)})
			case q["question"] == "": // a lone text field: its label is the question
				q["question"] = trunc(plain(l[1]), 300)
			}
		}
		for _, o := range ompOptionRe.FindAllStringSubmatch(fs[1], -1) {
			opts = append(opts, obj{"label": trunc(plain(o[1]), 200)})
		}
		if len(opts) > 0 {
			q["options"] = opts
		}
		if q["question"] != "" {
			qs = append(qs, q)
		}
	}
	return qs
}

// ompAnswers is what you answered an ask, from its result's details: each question and its answer, one a line.
func ompAnswers(raw json.RawMessage) string {
	var d struct {
		Answers []struct {
			Question string
			Answer   any
		}
	}
	json.Unmarshal(raw, &d)
	var ls []string
	for _, a := range d.Answers {
		var v string
		switch x := a.Answer.(type) {
		case string:
			v = x
		case []any:
			var vs []string
			for _, y := range x {
				if s, ok := y.(string); ok {
					vs = append(vs, s)
				}
			}
			v = strings.Join(vs, ", ")
		}
		ls = append(ls, a.Question+"\n→ "+cmp.Or(v, "(no answer)"))
	}
	return strings.Join(ls, "\n\n")
}

// ---- omp's ask dialog, read off the screen and answered with its keys ----

// ompAskRe finds the top edge of omp's ask dialog: "╭─ Ask · 2 of 3 answered ───╮".
var ompAskRe = regexp.MustCompile(`─\s*Ask\b`)

// ompGapRe splits a closed question's line of choices ("Postgres   ✓ MySQL   SQLite").
var ompGapRe = regexp.MustCompile(`\s{2,}`)

// ompMarks are the marks before an option: a radio button, chosen or not; a checkbox, ticked or not.
var ompMarks = map[rune]bool{'◉': true, '○': true, '☑': true, '☐': true}

// ompPrompt reads omp's ask dialog at the bottom of a screen. The dialog shows every question: the one in focus
// opened (its legend, then its options under ❯ and their marks, or its text field), the others closed ("✓ Which
// database?" and the choices on a line under it), and Submit last. The prompt is the question in focus, with the
// list of all of them as its tabs (the one in focus not done: it is the one asked now); once the focus is on Submit
// it is the review of the answers. nil: no dialog.
func ompPrompt(screen string) *Prompt {
	lines := strings.Split(strings.TrimRight(screen, "\n"), "\n")
	top := -1
	for i := len(lines) - 1; i >= 0 && top < 0; i-- {
		if ompAskRe.MatchString(lines[i]) {
			top = i
		}
	}
	if top < 0 {
		return nil
	}
	var body []string // the dialog's lines, its side edges off
	for _, l := range lines[top+1:] {
		t := strings.TrimSpace(l)
		if strings.HasPrefix(t, "╰") || strings.HasPrefix(t, "└") {
			break
		}
		l = strings.TrimRight(l, " ")
		if t := strings.TrimLeft(l, " "); strings.HasPrefix(t, "│") {
			l = strings.TrimPrefix(strings.TrimPrefix(t, "│"), " ")
		}
		body = append(body, strings.TrimRight(strings.TrimSuffix(strings.TrimRight(l, " "), "│"), " "))
	}
	ind := -1 // the questions' column: the least indent
	for _, l := range body {
		if strings.TrimSpace(l) != "" && (ind < 0 || indentOf(l) < ind) {
			ind = indentOf(l)
		}
	}
	p := &Prompt{omp: true}
	focus, submit := -1, false
	var cur *PromptOpt // the option a wrapped line continues
	var field *PromptOpt
	text := false // the line before was the open question's text: a line under it continues it
	for _, l := range body {
		if strings.TrimSpace(l) == "" {
			cur, text = nil, false
			continue
		}
		wrapped := text
		text = false
		rs := []rune(l)[ind:]
		in := indentOf(string(rs))
		t := strings.TrimSpace(string(rs))
		sel := strings.HasPrefix(t, "❯")
		t = strings.TrimSpace(strings.TrimPrefix(t, "❯"))
		if t == "" {
			continue
		}
		mark := []rune(t)[0]
		switch {
		case t == "Submit" && (sel || in > 0):
			submit, cur = sel, nil
		case in == 0 && !sel && (mark == '✓' || mark == '○'): // a closed question
			p.Tabs = append(p.Tabs, PromptTab{Label: trunc(strings.TrimSpace(string([]rune(t)[1:])), 80), Done: mark == '✓'})
			p.Review = append(p.Review, PromptQA{Q: p.Tabs[len(p.Tabs)-1].Label})
			cur = nil
		case in == 0 && !sel: // the open question's text: a paragraph of context, then its legend over its options
			switch {
			case wrapped:
				p.Q += " " + t
			case focus >= 0 && focus == len(p.Tabs)-1 && len(p.Opts) == 0: // the paragraph before was context
				p.Ctx, p.Q = append(p.Ctx, p.Q), t
			default:
				focus, p.Q = len(p.Tabs), t
				p.Tabs = append(p.Tabs, PromptTab{})
				p.Review = append(p.Review, PromptQA{})
			}
			p.Tabs[focus].Label, p.Review[focus].Q = trunc(p.Q, 80), trunc(p.Q, 80)
			text, cur = true, nil
		case ompMarks[mark] && focus >= 0 && focus == len(p.Tabs)-1: // one of its options
			o := PromptOpt{Label: strings.TrimSpace(string([]rune(t)[1:])), Sel: sel}
			if mark == '☑' || mark == '☐' {
				p.Multi, o.Box = true, true
			}
			o.Checked = mark == '◉' || mark == '☑'                               // a radio's chosen answer need not be the one ❯ points at
			if lab, val, ok := strings.Cut(o.Label, ":"); ok && lab == "Other" { // its free-text choice
				o.Label, o.Text = "Other", true
				if v := strings.TrimSpace(val); v != "type your own" {
					o.Value = v
				}
			}
			p.Opts = append(p.Opts, o)
			cur = &p.Opts[len(p.Opts)-1]
		case sel && focus >= 0 && focus == len(p.Tabs)-1: // a text question's field label: its value is under it
			p.Opts = append(p.Opts, PromptOpt{Label: trunc(t, 120), Sel: true, Text: true})
			field, cur = &p.Opts[len(p.Opts)-1], nil
		case field != nil && strings.HasPrefix(t, "│"):
			field.Value = strings.TrimSpace(strings.TrimPrefix(t, "│"))
		case in > 0 && len(p.Review) > 0 && focus != len(p.Tabs)-1: // under a closed question: its answer, if it has one
			r := &p.Review[len(p.Review)-1]
			if !p.Tabs[len(p.Tabs)-1].Done {
				continue // its placeholder ("type your answer", "e.g. …") or its choices, none picked
			}
			var picked []string
			for _, part := range ompGapRe.Split(t, -1) {
				if strings.HasPrefix(part, "✓ ") {
					picked = append(picked, strings.TrimPrefix(part, "✓ "))
				}
			}
			if len(picked) == 0 && !strings.Contains(t, "   ") {
				picked = []string{t}
			}
			r.A = trunc(strings.Join(picked, ", "), 300)
		case cur != nil && in > 0: // an option's label, wrapped
			cur.Label += " " + t
		}
	}
	for i := range p.Opts {
		p.Opts[i].Label = trunc(p.Opts[i].Label, 120)
	}
	p.Q = trunc(p.Q, 300)
	for i := range p.Ctx {
		p.Ctx[i] = trunc(p.Ctx[i], 1500)
	}
	switch {
	case submit:
		p.Q, p.Ctx, p.Opts, p.Tabs = "Submit your answers?", nil, []PromptOpt{{Label: "Submit", Sel: true}}, nil
	case focus < 0 || len(p.Opts) == 0:
		return nil
	default:
		p.Review = nil
		p.ompLeft = len(p.Tabs) - focus // Tabs to Submit
		p.Opts = append(p.Opts, PromptOpt{Label: ompSubmitAll})
	}
	p.sign()
	return p
}

// ompSubmitAll is the choice ompPrompt adds to every question: send the answers as they stand (each question
// starts on the form's own default).
const ompSubmitAll = "Submit all answers now"

// ompSteps turns an answer into omp's keys: arrows to the option and Enter chooses it and moves on; on a checkbox
// question Space ticks, typing into "Other" ticks it, Enter moves on; a text field takes the words (Ctrl-u clears
// it first) and Enter; Tab goes on a question, so as many as are left reach Submit, and Enter there sends them all.
func (p *Prompt) ompSteps(a Answer) ([]keyStep, error) {
	pos := 0
	for i, o := range p.Opts {
		if o.Sel {
			pos = i
		}
	}
	moveTo := func(i int, then ...string) []string {
		var k []string
		for ; pos < i; pos++ {
			k = append(k, "Down")
		}
		for ; pos > i; pos-- {
			k = append(k, "Up")
		}
		return append(k, then...)
	}
	text := strings.Join(strings.Fields(a.Text), " ")
	var st []keyStep
	typeIn := func(i int) {
		st = append(st, keyStep{Keys: moveTo(i, "Ctrl u")})
		if text != "" {
			st = append(st, keyStep{Text: text})
		}
	}
	if a.Choose == ompSubmitAll {
		k := make([]string, 0, p.ompLeft+1)
		for range p.ompLeft {
			k = append(k, "Tab")
		}
		return []keyStep{{Keys: append(k, "Enter")}}, nil
	}
	if !p.Multi || a.Choose != "" {
		for i, o := range p.Opts {
			switch {
			case o.Label != a.Choose || o.Box:
			case !o.Text:
				return []keyStep{{Keys: moveTo(i, "Enter")}}, nil
			case text == "":
				return nil, errNoText
			default:
				typeIn(i)
				return append(st, keyStep{Keys: []string{"Enter"}}), nil
			}
		}
		return nil, errors.New("no such option on screen")
	}
	want := map[string]bool{}
	for _, c := range a.Checks {
		ok := false
		for _, o := range p.Opts {
			ok = ok || (o.Box && !o.Text && o.Label == c)
		}
		if !ok {
			return nil, errors.New("no such option on screen: " + trunc(c, 40))
		}
		want[c] = true
	}
	txt := -1
	for i, o := range p.Opts {
		switch {
		case o.Text:
			txt = i
		case o.Box && o.Checked != want[o.Label]:
			st = append(st, keyStep{Keys: moveTo(i, "Space")})
		}
	}
	if txt >= 0 && text != p.Opts[txt].Value {
		typeIn(txt)
	}
	return append(st, keyStep{Keys: []string{"Enter"}}), nil
}
