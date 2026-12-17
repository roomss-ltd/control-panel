package main

import (
	"cmp"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// A Devin (the Devin CLI) in a pane gets the same agent view as an agy or an omp. Devin keeps its conversations in an
// SQLite database (~/.local/share/devin/cli/sessions.db, read by sqlite.go): each message is a row of message_nodes
// that names its parent, and a session's main_chain_id is the newest message of its main conversation (its
// subagents' and its summarizer's run beside it, each from a root of its own). Walking back from main_chain_id gives
// the conversation, and a compaction's summary names the message it summarized up to (summarized_from), where the
// walk carries on. Each message the chain gains is translated into Claude Code's transcript format and added to a
// copy (~/.cache/control-panel/devin/<session>.jsonl), so the chat, the peek and the to-do list read it like any
// other. The panel finds a pane's session from the lock Devin holds open while it is in one
// (session_locks/<session>.lock beside the database); with --process-model daemon the agent runs outside the pane
// and the pane shows no conversation.
//
// A compaction runs as a thread of its own: a root that starts "You are a Summarizer", handed the conversation; its
// reply (the summary) names the message it summarized up to, and the next message of the main conversation is the
// compaction. While that thread has begun and the main conversation hasn't moved since, the pane shows Compacting.
// Devin's models are what `devin models` lists (devinModelList): the chat's model menu offers each family at the
// efforts it has, set with Devin's own /model <id>, and the context ring's size is the model's own.

// devinLockRe matches the lock a Devin holds on the session it is in, and captures the session's id.
var devinLockRe = regexp.MustCompile(`/devin/cli/session_locks/([A-Za-z0-9_.-]+)\.lock$`)

// devinSession is the session the Devin with this pid is in (or the agent process it runs, its child): the database
// and the session's id. None before Devin opens one.
func devinSession(pid int) (db, id string, ok bool) {
	pids := []int{pid}
	for _, t := range readDirNames("/proc/" + strconv.Itoa(pid) + "/task") {
		b, _ := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/task/" + t + "/children")
		for _, c := range strings.Fields(string(b)) {
			if n, err := strconv.Atoi(c); err == nil {
				pids = append(pids, n)
			}
		}
	}
	for _, p := range pids {
		dir := "/proc/" + strconv.Itoa(p) + "/fd"
		for _, fd := range readDirNames(dir) {
			l, err := os.Readlink(dir + "/" + fd)
			if m := devinLockRe.FindStringSubmatch(l); err == nil && m != nil {
				return filepath.Join(filepath.Dir(filepath.Dir(l)), "sessions.db"), m[1], true
			}
		}
	}
	return "", "", false
}

// readDirNames is the names in a directory (none if it can't be read).
func readDirNames(dir string) []string {
	ents, _ := os.ReadDir(dir)
	out := make([]string, 0, len(ents))
	for _, e := range ents {
		out = append(out, e.Name())
	}
	return out
}

// devinMirrors keeps a copy of each Devin session a pane shows, by session id.
type devinMirrors struct {
	dir string // where the copies go
	mu  sync.Mutex
	m   map[string]*devinMirror
}

// devinNode is what the copier keeps of one message: its row in message_nodes, its parent (-1: a root) and, for a
// compaction's summary, the message it summarized up to (-1: none).
type devinNode struct{ row, parent, from int64 }

// devinMirror is the copy of one session: how far message_nodes has been read, its messages, the ones already in the
// copy, and what the chat shows of the session (title, model, context used).
type devinMirror struct {
	out     string
	wal     sqliteWAL
	after   int64 // the highest rowid of message_nodes read
	nodes   map[int64]devinNode
	done    map[int64]bool // in the copy already (or passed over on the way: Devin's own setup)
	head    int64          // main_chain_id when last copied
	written bool
	title   string
	cwd     string
	model   string
	used    int64 // the latest request's context, in tokens
	turnAt  int64 // when the turn under way started
	sumRow  int64 // the row of a summarizer thread begun and not yet answered (a compaction under way), else 0
	sumAt   int64 // when it began (unix seconds)
	headRow int64 // the row of the main conversation's newest message
}

// devinSumRe marks the root of the thread Devin summarizes the conversation in when it compacts.
var devinSumRe = regexp.MustCompile(`You are a Summarizer`)

// seen keeps track of a compaction from the rows as they are read: a summarizer's root starts one, a summary (or the
// compaction, both naming summarized_from) ends it.
func (m *devinMirror) seen(dn devinNode, msg string, at int64) {
	switch {
	case dn.from >= 0:
		m.sumRow = 0
	case dn.parent < 0 && devinSumRe.MatchString(msg):
		m.sumRow, m.sumAt = dn.row, at
	}
}

// compacting: a summarizer thread began after the main conversation's newest message, not long ago (one that never
// answers, after Devin was stopped, isn't shown for ever).
func (m devinMirror) compacting(now time.Time) bool {
	return m.sumRow > m.headRow && now.Unix()-m.sumAt < 20*60
}

// sync brings the copy of session id up to date with the database and returns its state.
func (c *devinMirrors) sync(db, id string) devinMirror {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[string]*devinMirror{}
	}
	m := c.m[id]
	if m == nil {
		m = &devinMirror{out: filepath.Join(c.dir, id+".jsonl"), nodes: map[int64]devinNode{}, done: map[int64]bool{}, head: -1}
		c.m[id] = m
	}
	m.copy(db, id) // a read that fails is tried again on the next tick
	return *m
}

// copy reads the rows message_nodes gained, and adds to the copy the messages the main conversation gained.
func (m *devinMirror) copy(db, id string) error {
	f, err := sqliteOpen(db, &m.wal)
	if err != nil {
		return err
	}
	defer f.Close()
	nodes, err := f.table("message_nodes")
	if err != nil || nodes == 0 {
		return cmpErr(err)
	}
	after := m.after
	err = f.scan(nodes, after, func(r sqliteRow) bool {
		after = r.ID
		if len(r.Cols) < 7 || r.Cols[1] != id {
			return true
		}
		n, _ := r.Cols[2].(int64)
		dn := devinNode{row: r.ID, parent: -1, from: -1}
		if p, ok := r.Cols[3].(int64); ok {
			dn.parent = p
		}
		if s, ok := r.Cols[6].(string); ok && strings.Contains(s, "summarized_from") {
			var md struct {
				From *int64 `json:"summarized_from"`
			}
			if json.Unmarshal([]byte(s), &md) == nil && md.From != nil {
				dn.from = *md.From
			}
		}
		m.nodes[n] = dn
		if dn.parent < 0 || dn.from >= 0 {
			msg, _ := r.Cols[4].(string)
			at, _ := r.Cols[5].(int64)
			m.seen(dn, msg, at)
		}
		return true
	})
	if err != nil {
		return err
	}
	m.after = after
	sessions, err := f.table("sessions")
	if err != nil {
		return err
	}
	head, title, model := int64(-1), "", ""
	f.scan(sessions, 0, func(r sqliteRow) bool {
		if len(r.Cols) < 9 || r.Cols[0] != id {
			return true
		}
		m.cwd, _ = r.Cols[1].(string)
		model, _ = r.Cols[3].(string) // the one /model set: it applies at once, before any reply names it
		m.model = cmp.Or(model, m.model)
		title, _ = r.Cols[7].(string)
		if h, ok := r.Cols[8].(int64); ok {
			head = h
		}
		return false
	})
	if n, ok := m.nodes[head]; ok {
		m.headRow = n.row
	}
	if head < 0 || (head == m.head && title == m.title && m.written) {
		return nil
	}
	chain, ok := m.chain(head)
	if !ok {
		return nil // a message not read yet: the next read has it
	}
	var buf []byte
	add := func(e obj) {
		b, _ := json.Marshal(e)
		buf = append(append(buf, b...), '\n')
	}
	for _, n := range chain {
		r, err := f.get(nodes, m.nodes[n].row)
		if err != nil || r == nil || len(r.Cols) < 5 {
			return cmpErr(err)
		}
		s, _ := r.Cols[4].(string)
		for _, e := range m.entry([]byte(s)) {
			add(e)
		}
	}
	m.model = cmp.Or(model, m.model) // a reply names the model it was written by: the session's own choice stands
	if title != "" && title != m.title {
		add(obj{"type": "ai-title", "aiTitle": trunc(title, 80)})
	}
	if !m.write(buf) {
		return errSQLite
	}
	for _, n := range chain {
		m.done[n] = true
	}
	m.head, m.title = head, title
	return nil
}

// chain is the messages from the main conversation's start (or from the last one in the copy) to head, oldest
// first. At a compaction's summary the walk carries on from the message it summarized up to, so the conversation
// before it stays in the chat. false: a message on the way isn't read yet.
func (m *devinMirror) chain(head int64) ([]int64, bool) {
	var segs [][]int64
	var seg []int64
	for n := head; n >= 0 && !m.done[n]; {
		dn, ok := m.nodes[n]
		if !ok || len(seg) > len(m.nodes) {
			return nil, false
		}
		seg = append(seg, n)
		if dn.from >= 0 && !m.done[dn.from] {
			segs, seg, n = append(segs, seg), nil, dn.from
			continue
		}
		n = dn.parent
	}
	segs = append(segs, seg)
	var out []int64
	for i := len(segs) - 1; i >= 0; i-- {
		for j := len(segs[i]) - 1; j >= 0; j-- {
			out = append(out, segs[i][j])
		}
	}
	return out, true
}

// write adds buf to the copy: the first time as a whole new file (moved into place once written, so a chat opened
// meanwhile never reads half of it), then on its end.
func (m *devinMirror) write(buf []byte) bool {
	if !m.written {
		os.MkdirAll(filepath.Dir(m.out), 0o700)
		tmp := m.out + ".tmp"
		if os.WriteFile(tmp, buf, 0o600) != nil || os.Rename(tmp, m.out) != nil {
			return false
		}
		m.written = true
		return true
	}
	if len(buf) == 0 {
		return true
	}
	f, err := os.OpenFile(m.out, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return false
	}
	defer f.Close()
	_, err = f.Write(buf)
	return err == nil
}

// devinMsg is the part of a Devin message (message_nodes.chat_message) the copy reads.
type devinMsg struct {
	Role     string          `json:"role"`
	Content  json.RawMessage `json:"content"`
	CallID   string          `json:"tool_call_id"`
	Thinking *struct {
		Thinking string `json:"thinking"`
	} `json:"thinking"`
	Calls []struct {
		ID   string         `json:"id"`
		Name string         `json:"name"`
		Args map[string]any `json:"arguments"`
	} `json:"tool_calls"`
	Meta struct {
		User    *bool  `json:"is_user_input"`
		Created string `json:"created_at"`
		Model   string `json:"generation_model"`
		Metrics *struct {
			Input   int64 `json:"input_tokens"`
			Output  int64 `json:"output_tokens"`
			Cache   int64 `json:"cache_read_tokens"`
			Context int64 `json:"context_input_tokens"`
		} `json:"metrics"`
		Telemetry struct {
			Source string `json:"source"`
		} `json:"telemetry"`
		Ext struct {
			Result *struct {
				Success bool `json:"success"`
			} `json:"chisel/tool_result_meta"`
			Term *struct {
				Exit *struct {
					Code int `json:"exit_code"`
				} `json:"exit"`
			} `json:"chisel/terminal_output"`
		} `json:"extensions"`
	} `json:"metadata"`
}

// devinText is a message's content: a string, or text parts.
func devinText(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var parts []struct{ Type, Text string }
	json.Unmarshal(raw, &parts)
	var out []string
	for _, p := range parts {
		if p.Text != "" {
			out = append(out, p.Text)
		}
	}
	return strings.Join(out, "\n")
}

// entry turns one Devin message into Claude Code transcript entries (none for what the chat doesn't show: Devin's
// system prompt, rules and skills).
func (m *devinMirror) entry(l []byte) []obj {
	var e devinMsg
	if json.Unmarshal(l, &e) != nil {
		return nil
	}
	ts := e.Meta.Created
	entry := func(typ string, msg obj) obj {
		return obj{"type": typ, "timestamp": ts, "cwd": m.cwd, "message": msg}
	}
	text := devinText(e.Content)
	switch e.Role {
	case "user":
		if e.Meta.User == nil || !*e.Meta.User || strings.TrimSpace(text) == "" {
			return nil
		}
		m.turnAt = unixOf(ts)
		return []obj{entry("user", obj{"role": "user", "content": text})}
	case "assistant":
		var content []obj
		if e.Thinking != nil && strings.TrimSpace(e.Thinking.Thinking) != "" {
			content = append(content, obj{"type": "thinking", "thinking": e.Thinking.Thinking})
		}
		if strings.TrimSpace(text) != "" {
			content = append(content, obj{"type": "text", "text": text})
		}
		for _, c := range e.Calls {
			name, in := devinTool(c.Name, c.Args)
			content = append(content, obj{"type": "tool_use", "id": c.ID, "name": name, "input": in})
		}
		m.model = cmp.Or(e.Meta.Model, m.model)
		msg := obj{"model": m.model, "content": content, "stop_reason": "tool_use"}
		if u := e.Meta.Metrics; u != nil {
			msg["usage"] = obj{"input_tokens": u.Input, "output_tokens": u.Output, "cache_read_input_tokens": u.Cache}
			m.used = cmp.Or(u.Context, u.Input+u.Cache, m.used)
		}
		if len(e.Calls) > 0 {
			return []obj{entry("assistant", msg)}
		}
		msg["stop_reason"] = "end_turn" // a reply that calls no tool ends the turn
		out := []obj{entry("assistant", msg)}
		if t := unixOf(ts); m.turnAt > 0 && t >= m.turnAt {
			out = append(out, obj{"type": "system", "subtype": "turn_duration", "timestamp": ts, "durationMs": (t - m.turnAt) * 1000})
		}
		m.turnAt = 0
		return out
	case "tool":
		failed := e.Meta.Ext.Result != nil && !e.Meta.Ext.Result.Success
		if t := e.Meta.Ext.Term; t != nil && t.Exit != nil && t.Exit.Code != 0 {
			failed = true
		}
		return []obj{entry("user", obj{"role": "user", "content": []obj{{"type": "tool_result", "tool_use_id": e.CallID,
			"content": trunc(text, 30000), "is_error": failed}}})}
	case "system":
		switch e.Meta.Telemetry.Source {
		case "compaction":
			return []obj{{"type": "system", "subtype": "compact_boundary", "timestamp": ts, "content": "Compacted"}}
		case "response_interrupted":
			m.turnAt = 0
			return []obj{entry("user", obj{"role": "user", "content": "[Request interrupted by user]"})}
		}
	}
	return nil
}

// devinTool names a Devin tool call the way the chat already draws Claude's: Devin's tools take Claude Code's own
// arguments for the most part (file_path, old_string, todos, questions), under names of their own.
func devinTool(name string, args map[string]any) (string, obj) {
	if args == nil {
		args = obj{}
	}
	str := func(k string) string { s, _ := args[k].(string); return s }
	switch name {
	case "exec":
		return "Bash", args
	case "read":
		return "Read", args
	case "edit":
		return "Edit", args
	case "write":
		return "Write", args
	case "grep":
		return "Grep", args
	case "find_file_by_name":
		return "Glob", args
	case "ask_user_question":
		return "AskUserQuestion", args
	case "skill":
		return "Skill", args
	case "get_output":
		return "BashOutput", obj{"bash_id": str("shell_id")}
	case "run_subagent":
		return "Task", obj{"description": str("title"), "prompt": str("task"), "subagent_type": str("profile")}
	case "todo_write":
		ts, _ := args["todos"].([]any)
		todos := []obj{}
		for _, x := range ts {
			t, _ := x.(map[string]any)
			c, _ := t["content"].(string)
			st, _ := t["status"].(string)
			todos = append(todos, obj{"content": c, "status": st, "activeForm": c})
		}
		return "TodoWrite", obj{"todos": todos}
	}
	return name, args
}

// devinAgent is the tracker's view of the Devin in a pane: its conversation from the copy, and its status from how
// that conversation ends (Devin has no hooks the panel reads): a reply that called no tool means it waits on you, a
// question waiting on its answer that it asks you something, anything else that it works. A Devin not in a session
// yet is an agent with no conversation: its chat opens empty, ready for your first message.
func (t *termTracker) devinAgent(in paneInfo, now time.Time) *agentInfo {
	cp := claudeProc{PID: in.AgentPID, Cwd: in.Cwd, Status: "idle"}
	if st, ok := t.startOf(in.AgentPID); ok {
		cp.State = st.State
	}
	db, id, ok := devinSession(in.AgentPID)
	if !ok {
		return &agentInfo{cp: cp, kind: "devin"}
	}
	m := t.devin.sync(db, id)
	if !m.written {
		return &agentInfo{cp: cp, kind: "devin"}
	}
	t.tr.mu.Lock()
	t.tr.paths[id] = m.out
	t.tr.mu.Unlock()
	cp.SessionID, cp.Cwd = id, cmp.Or(m.cwd, cp.Cwd)
	ag := &agentInfo{cp: cp, kind: "devin", window: cmp.Or(devinModels.window(m.model), contextWindow(m.model, m.used))}
	ag.tail, ag.path = t.tr.tail(id)
	ag.tail.ctx, ag.tail.model = m.used, m.model
	switch {
	case m.compacting(now):
		ag.cp.Status = "compacting"
	case ag.tail.final:
	case strings.HasPrefix(ag.tail.doing, "AskUserQuestion:"):
		ag.cp.Status, ag.cp.WaitingFor = "waiting", "Needs your answer"
	case ag.tail.doing != "":
		ag.cp.Status = "busy"
	}
	ag.cp.Since = ag.tail.mtime.Unix()
	return ag
}

// devinModelList is what `devin models` lists, read at most every half hour: the families for the chat's model menu
// and each model's context window. Devin names a model <family>-<effort>[-<variant>] (swe-2-1-xhigh,
// claude-opus-5-5-high-fast); the menu offers each family's plain models (no fast, priority or lightning variant) at
// the efforts it has.
type devinModelList struct {
	mu   sync.Mutex
	at   time.Time
	busy bool
	fams []obj            // id (the family's model without its effort), name, desc, efforts (ordered), def
	win  map[string]int64 // each model's context window, by its id
}

var devinModels devinModelList

var (
	devinFamRe   = regexp.MustCompile(`^(\S.*) \(([a-z0-9][a-z0-9.-]*)\)$`)
	devinModelRe = regexp.MustCompile(`^\s+([a-z0-9][a-z0-9.-]*)\s{2,}(.+?)\s{2,}\[(.*)\]\s*$`)
	devinCtxRe   = regexp.MustCompile(`([0-9.]+)([KM]) context`)
	devinEfforts = []string{"none", "minimal", "low", "medium", "high", "xhigh", "max"}
	devinVariant = map[string]bool{"fast": true, "priority": true, "lightning": true}
)

// parseDevinModels reads `devin models`: a family's line ("SWE-2.1 (swe-2.1)"), then its models, one a line
// ("  swe-2-1-high  SWE-2.1 High  [262K context, Free]").
func parseDevinModels(out string) ([]obj, map[string]int64) {
	type fam struct {
		name, base, desc string
		plain            bool
		eff              map[string]bool
	}
	var fams []*fam
	win := map[string]int64{}
	for _, line := range strings.Split(out, "\n") {
		if m := devinFamRe.FindStringSubmatch(line); m != nil {
			fams = append(fams, &fam{name: m[1], eff: map[string]bool{}})
			continue
		}
		m := devinModelRe.FindStringSubmatch(line)
		if m == nil || len(fams) == 0 {
			continue
		}
		id, bracket, f := m[1], m[3], fams[len(fams)-1]
		if c := devinCtxRe.FindStringSubmatch(bracket); c != nil {
			n, _ := strconv.ParseFloat(c[1], 64)
			win[id] = int64(n * map[string]float64{"K": 1e3, "M": 1e6}[c[2]])
		}
		parts := strings.Split(id, "-")
		if devinVariant[parts[len(parts)-1]] {
			continue
		}
		base, eff := id, ""
		if last := parts[len(parts)-1]; slices.Contains(devinEfforts, last) {
			base, eff = strings.Join(parts[:len(parts)-1], "-"), last
		}
		if f.base == "" {
			f.base, f.desc = base, strings.ReplaceAll(bracket, ", ", " · ")
		}
		if base != f.base {
			continue
		}
		if eff == "" {
			f.plain = true
		} else {
			f.eff[eff] = true
		}
	}
	out2 := []obj{}
	for _, f := range fams {
		if f.base == "" {
			continue
		}
		effs := []string{}
		for _, e := range devinEfforts {
			if f.eff[e] {
				effs = append(effs, e)
			}
		}
		def := "" // the family's plain model; without one, High (or the middle level it has)
		if !f.plain && len(effs) > 0 {
			def = effs[len(effs)/2]
			if f.eff["high"] {
				def = "high"
			}
		}
		out2 = append(out2, obj{"id": f.base, "name": f.name, "desc": f.desc, "efforts": effs, "def": def})
	}
	return out2, win
}

// load runs `devin models` when the list is older than half an hour (once at a time); wait: until it is read.
func (l *devinModelList) load(wait bool) {
	l.mu.Lock()
	if l.busy || time.Since(l.at) < 30*time.Minute {
		l.mu.Unlock()
		return
	}
	l.busy = true
	l.mu.Unlock()
	run := func() {
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		out, err := exec.CommandContext(ctx, devinCmd, "models").Output()
		fams, win := parseDevinModels(string(out))
		l.mu.Lock()
		defer l.mu.Unlock()
		l.busy = false
		if err == nil && len(fams) > 0 {
			l.fams, l.win, l.at = fams, win, time.Now()
		} else {
			l.at = time.Now().Add(-25 * time.Minute) // a failed read is tried again in five minutes
		}
	}
	if wait {
		run()
	} else {
		go run()
	}
}

// window is a model's context window as Devin lists it, 0 if it isn't known (yet: the list is read in the background).
func (l *devinModelList) window(id string) int64 {
	if id == "" {
		return 0
	}
	l.load(false)
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.win[id]
}

// devinModelsGet serves GET /api/devin/models: the families for the chat's model menu.
func (s *server) devinModelsGet(w http.ResponseWriter, r *http.Request) {
	devinModels.load(true)
	devinModels.mu.Lock()
	fams := devinModels.fams
	devinModels.mu.Unlock()
	if fams == nil {
		fams = []obj{}
	}
	writeJSON(w, 200, map[string]any{"models": fams})
}
