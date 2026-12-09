package main

import (
	"cmp"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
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
	Message       struct {
		Role         string          `json:"role"` // user, assistant, toolResult
		Content      json.RawMessage `json:"content"`
		Model        string          `json:"model"`
		StopReason   string          `json:"stopReason"` // stop, toolUse, length, aborted, error
		ErrorMessage string          `json:"errorMessage"`
		Usage        struct {
			Input, Output, CacheRead, CacheWrite int64
		} `json:"usage"`
		ToolCallID string          `json:"toolCallId"`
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
		return "Write", obj{"file_path": path(), "content": str("content")}
	case "grep":
		return "Grep", obj{"pattern": str("pattern"), "path": str("path")}
	case "glob":
		return "Glob", obj{"pattern": str("pattern"), "path": str("path")}
	case "web_search":
		return "WebSearch", obj{"query": str("query")}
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
	case strings.HasPrefix(ag.tail.doing, "ask:"):
		ag.cp.Status, ag.cp.WaitingFor = "waiting", "Needs your answer"
	case ag.tail.doing != "": // "" with no turn yet: nothing said, nothing to work on
		ag.cp.Status = "busy"
	}
	ag.cp.Since = ag.tail.mtime.Unix()
	if ag.path != "" {
		ag.subs = t.subs.list(ag.path, ag.cp.Status != "idle", now)
	}
	return ag
}
