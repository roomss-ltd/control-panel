// hookstate.go reads each Claude agent's state from the events Claude Code emits through its hooks. The panel
// registers a small POSIX sh script (cp-state-hook.sh, written into its state folder) for the events below in
// ~/.claude/settings.json; the script appends one short JSON line per event to <state>/claude-hooks/<session>.jsonl,
// and the Terminals tracker reduces the newest of them to a state (hkReduce) that wins over its older signals
// (Claude's session file, the transcript) unless one of them has moved on since (hkView.wins).
package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// hkEvents are the hook events the panel registers: the ones that move an agent between working, asking, done,
// between turns, compacting, failed and gone. Subagents' events arrive too (with an agent id); the script drops
// them, so a busy background agent never pushes its session's own events out of the window the panel reads.
var hkEvents = []string{"SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
	"PermissionRequest", "Notification", "Elicitation", "ElicitationResult", "Stop", "StopFailure", "PreCompact",
	"PostCompact", "SessionEnd"}

// hkScriptName is the hook script's file name in the state folder; a settings entry whose command names it is the
// panel's own (install replaces it, remove takes it out).
const hkScriptName = "cp-state-hook.sh"

// hkScript is the hook. It runs on every event of every agent, so it is one sh and one jq (a few ms), never prints
// (a UserPromptSubmit hook's stdout reaches the model as context), always exits 0, and keeps only what the state
// needs: never a prompt, a tool's input or its output, only a one-line detail of at most 120 characters. A Claude
// outside zellij (a `claude -p` run, a side thread) is not on the Terminals page and logs nothing. A Stop keeps the
// end of the reply's last line, which says whether it asks you something before the transcript has the reply. jq
// missing: it logs nothing and the panel falls back to its other signals.
const hkScript = `#!/bin/sh
# cp-state-hook.sh: written by the control panel (hookstate.go), registered in ~/.claude/settings.json for the
# Claude Code hook events the Terminals page reads agents' states from. One short JSON line per event goes to
# DIR/<session id>.jsonl. It never prints and always exits 0. Remove with: control-panel claude-hooks remove
[ -n "$ZELLIJ_SESSION_NAME" ] || exit 0
umask 077 # the logs hold the first line of commands: the owner's eyes only
dir='DIR'
out=$(jq -r 'def s($n): if type == "string" then (split("\n")[0] | gsub("\\s+"; " ") | .[:$n]) else null end;
  select((.session_id | type) == "string" and (.session_id | test("^[0-9a-f-]{8,64}$")) and .agent_id == null)
  | .session_id + "\t" + ({t: (now * 1000 | floor), e: .hook_event_name, tool: .tool_name,
      u: .tool_use_id, n: .notification_type, err: .error, intr: (.is_interrupt // null),
      d: ((if (.tool_input | type) == "object" then (.tool_input | (.questions[0].question? // .command
            // .description // (.file_path | strings | split("/") | last) // .url // .pattern // .query // .skill
            // .subject)) elif .hook_event_name == "Stop" then ((.last_assistant_message // "") | tostring | [splits("\n")
            | select(test("\\S"))] | last | .[-120:]) else (.message // .source // .trigger // .reason // .error_details)
            end) | s(120)),
      bg: (if .hook_event_name == "Stop" then [.background_tasks[]? | select(.status == "running" or .status == "pending")
            | {k: .type, d: ((.description // .command // .agent_type // .name) | s(80))}][:8] else null end)}
    | with_entries(select(.value != null and .value != "" and .value != [])) | tojson)' 2>/dev/null) || exit 0
[ -n "$out" ] || exit 0
f="$dir/${out%%	*}.jsonl"
[ -d "$dir" ] || mkdir -p "$dir" 2>/dev/null
printf '%s\n' "${out#*	}" >> "$f" 2>/dev/null
# ponytail: one event in 16 checks the size; past 64 KB the log keeps its newest 16 KB (the panel reads 16 KB)
if [ $(($$ % 16)) -eq 0 ] && [ "$(wc -c < "$f" 2>/dev/null || echo 0)" -gt 65536 ]; then
  tail -c 16384 "$f" > "$f.$$" 2>/dev/null && mv -f "$f.$$" "$f" 2>/dev/null
fi
exit 0
`

// hkCommand is the settings entry's command: it runs the script only while the script is there, so a removed
// panel never leaves a hook that fails on every prompt.
func hkCommand(script string) string { return "[ -x '" + script + "' ] && '" + script + "'; exit 0" }

// hkPaths are the script and the folder of event logs under a panel's state folder.
func hkPaths(stateDir string) (script, dir string) {
	return filepath.Join(stateDir, hkScriptName), filepath.Join(stateDir, "claude-hooks")
}

// hkInstall writes the hook script into stateDir and registers it for every event in hkEvents in the Claude Code
// settings file, next to the hooks already there (an older entry of the panel's own is replaced). It writes only
// when something changed, and backs the settings up first (beside it, .bak-cp-<time>). changed: it wrote.
func hkInstall(settings, stateDir string) (changed bool, err error) {
	script, dir := hkPaths(stateDir)
	if strings.ContainsAny(script, "'\n") {
		return false, errors.New("the state folder's path has a quote or a newline in it")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return false, err
	}
	body := []byte(strings.ReplaceAll(hkScript, "DIR", dir))
	if old, err := os.ReadFile(script); err != nil || !bytes.Equal(old, body) {
		if err := writeFileAtomic(script, body, 0o755); err != nil {
			return false, err
		}
	}
	return hkEdit(settings, hkCommand(script), true)
}

// hkRemove takes the panel's hook entries out of the settings file and deletes the script; the event logs stay
// (their folder can go by hand). The owner's own hooks are left as they are.
func hkRemove(settings, stateDir string) (changed bool, err error) {
	script, _ := hkPaths(stateDir)
	changed, err = hkEdit(settings, hkCommand(script), false)
	if err == nil {
		os.Remove(script)
	}
	return changed, err
}

// hkEdit adds (add) or removes the panel's command in every event's list of the settings file, keeping every other
// key, hook and the order they are in. A file that isn't a JSON object is left alone (an error).
func hkEdit(settings, command string, add bool) (changed bool, err error) {
	if p, err := filepath.EvalSymlinks(settings); err == nil {
		settings = p // a settings file linked from a dotfiles checkout: write the file, keep the link
	}
	raw, err := os.ReadFile(settings)
	if errors.Is(err, os.ErrNotExist) {
		raw, err = []byte("{}"), nil
	}
	if err != nil {
		return false, err
	}
	var top, hooks hkObj
	if err := json.Unmarshal(raw, &top); err != nil {
		return false, fmt.Errorf("%s: %w", settings, err)
	}
	if h := top.get("hooks"); h != nil {
		if err := json.Unmarshal(h, &hooks); err != nil {
			return false, fmt.Errorf("%s: hooks: %w", settings, err)
		}
	}
	ours := func(c string) bool { return strings.Contains(c, hkScriptName) }
	events := hkEvents
	if !add {
		events = nil
		for _, kv := range hooks {
			events = append(events, kv.K)
		}
	}
	for _, ev := range events {
		var groups []json.RawMessage
		if g := hooks.get(ev); g != nil && json.Unmarshal(g, &groups) != nil {
			continue // not a list: not the panel's to touch
		}
		var keep []json.RawMessage
		found := false
		for _, g := range groups {
			var grp hkObj
			var hs []json.RawMessage
			if json.Unmarshal(g, &grp) != nil || json.Unmarshal(grp.get("hooks"), &hs) != nil {
				keep = append(keep, g)
				continue
			}
			var left []json.RawMessage
			for _, h := range hs {
				var c struct{ Command string }
				if json.Unmarshal(h, &c) == nil && ours(c.Command) {
					if add && c.Command == command && !found {
						found = true
						left = append(left, h)
					}
					continue
				}
				left = append(left, h)
			}
			if len(left) == len(hs) {
				keep = append(keep, g)
				continue
			}
			changed = true
			if len(left) > 0 {
				b, _ := json.Marshal(left)
				grp.set("hooks", b)
				g, _ = json.Marshal(grp)
				keep = append(keep, g)
			}
		}
		if add && !found {
			changed = true
			g, _ := json.Marshal(map[string]any{"hooks": []any{map[string]any{"type": "command", "command": command, "timeout": 5}}})
			keep = append(keep, g)
		}
		var b json.RawMessage
		if len(keep) > 0 {
			b, _ = json.Marshal(keep)
		}
		hooks.set(ev, b)
	}
	if !changed {
		return false, nil
	}
	hb := json.RawMessage(nil)
	if len(hooks) > 0 {
		hb, _ = json.Marshal(hooks)
	}
	top.set("hooks", hb)
	out, err := json.MarshalIndent(top, "", "  ")
	if err != nil {
		return false, err
	}
	perm := os.FileMode(0o600)
	if fi, err := os.Stat(settings); err == nil {
		perm = fi.Mode().Perm()
		if err := os.WriteFile(settings+".bak-cp-"+time.Now().Format("20060102150405"), raw, 0o600); err != nil {
			return false, err
		}
	}
	return true, writeFileAtomic(settings, append(out, '\n'), perm)
}

// hkObj is a JSON object that keeps its keys in their order, so rewriting the owner's settings file changes only
// what the panel adds or removes.
type hkObj []hkKV

// hkKV is one key of an hkObj and its value, as written.
type hkKV struct {
	K string
	V json.RawMessage
}

// UnmarshalJSON reads an object key by key.
func (o *hkObj) UnmarshalJSON(b []byte) error {
	d := json.NewDecoder(bytes.NewReader(b))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return errors.New("not a JSON object")
	}
	for d.More() {
		t, err := d.Token()
		if err != nil {
			return err
		}
		var v json.RawMessage
		if err := d.Decode(&v); err != nil {
			return err
		}
		*o = append(*o, hkKV{t.(string), v})
	}
	return nil
}

// MarshalJSON writes the keys in their order.
func (o hkObj) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, kv := range o {
		if i > 0 {
			b.WriteByte(',')
		}
		k, _ := json.Marshal(kv.K)
		b.Write(k)
		b.WriteByte(':')
		b.Write(kv.V)
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// get returns a key's value (nil when absent).
func (o hkObj) get(k string) json.RawMessage {
	for _, kv := range o {
		if kv.K == k {
			return kv.V
		}
	}
	return nil
}

// set replaces a key's value where it is, appends a new key, or deletes the key when v is nil.
func (o *hkObj) set(k string, v json.RawMessage) {
	for i, kv := range *o {
		if kv.K == k {
			if v == nil {
				*o = append((*o)[:i], (*o)[i+1:]...)
			} else {
				(*o)[i].V = v
			}
			return
		}
	}
	if v != nil {
		*o = append(*o, hkKV{k, v})
	}
}

// hkClaudeHooks is the claude-hooks subcommand: `claude-hooks install|remove [-settings f] [-state d]` registers the
// panel's hook in Claude Code's settings or takes it out. A real panel installs it at start-up by itself.
func hkClaudeHooks(args []string, home string, out io.Writer) error {
	if len(args) == 0 || (args[0] != "install" && args[0] != "remove") {
		return errors.New("usage: control-panel claude-hooks install|remove [-settings <file>] [-state <folder>]")
	}
	settings, state := filepath.Join(home, ".claude/settings.json"), filepath.Join(home, ".local/state/control-panel")
	for i := 1; i+1 < len(args); i += 2 {
		switch args[i] {
		case "-settings":
			settings = args[i+1]
		case "-state":
			state = args[i+1]
		default:
			return errors.New("unknown flag " + args[i])
		}
	}
	do := hkInstall
	if args[0] == "remove" {
		do = hkRemove
	}
	changed, err := do(settings, state)
	if err == nil {
		fmt.Fprintf(out, "%s: %s (changed: %v)\n", args[0], settings, changed)
	}
	return err
}

// init registers the panel's hook on a real panel's start (a test panel, -insecure-no-access, never touches
// ~/.claude), next to the cp-components skill catalog.go links the same way.
func init() {
	routeHooks = append(routeHooks, func(s *server, _ *http.ServeMux) {
		if s.cfg.insecure || s.cfg.home == "" {
			return
		}
		changed, err := hkInstall(filepath.Join(s.cfg.home, ".claude/settings.json"), filepath.Dir(s.cfg.auditFile))
		if err != nil {
			log.Printf("claude hooks: %v", err)
		} else if changed {
			s.audit.add("claude-hooks", "registered "+hkScriptName+" in ~/.claude/settings.json", "")
		}
	})
}

// ---- reading the events ----

// hkEvent is one line of a session's hook log, as the script writes it.
type hkEvent struct {
	T    int64    `json:"t"` // unix ms
	E    string   `json:"e"`
	A    string   `json:"a"` // a subagent's id (the script drops those; a log written otherwise still reads right)
	Tool string   `json:"tool"`
	U    string   `json:"u"` // tool_use_id
	N    string   `json:"n"` // notification_type
	Err  string   `json:"err"`
	Intr bool     `json:"intr"`
	D    string   `json:"d"`
	BG   []hkTask `json:"bg"`
}

// hkTask is a background task a Stop event says still runs: its type (shell, monitor, subagent, workflow…) and what
// it is.
type hkTask struct {
	K string `json:"k"`
	D string `json:"d"`
}

// hkView is what a session's hook events say: the state (working, asking, waiting, ready, background, compacting,
// error, exited), its detail line, when the latest event that set it came (unix ms) and when the state began.
type hkView struct {
	At     int64
	State  string
	Detail string
	Since  int64  // unix seconds; 0 when the state began before the events read
	Last   string // a Stop's closing words (the end of its reply's last line)
}

// hkCat is the session-file status each hook state agrees with: a hook state stands while the file says the same
// thing in its coarser words, however much later it said it.
var hkCat = map[string]string{"working": "busy", "compacting": "busy", "asking": "waiting", "background": "shell",
	"waiting": "idle", "ready": "idle", "error": "idle", "exited": "idle"}

// wins: the hook events decide the agent's state unless Claude's session file has since moved to another state
// (an Esc ends a turn with no event at all; an approved permission starts the tool with none either).
func (v hkView) wins(cp claudeProc) bool {
	return v.At > 0 && (hkCat[v.State] == cp.Status || v.At >= cp.SinceMs)
}

// hkErrWords are StopFailure's error types in words.
var hkErrWords = map[string]string{"rate_limit": "rate limited", "authentication_failed": "sign-in failed",
	"oauth_org_not_allowed": "organisation not allowed", "account_on_hold": "account on hold",
	"billing_error": "billing problem", "invalid_request": "invalid request", "model_not_found": "model not found",
	"server_error": "API server error", "max_output_tokens": "reply too long", "cloud_credential_error": "cloud credentials failed"}

// hkRunning is the detail line of a tool call under way.
func hkRunning(e hkEvent) string {
	s := "Running " + trunc(cmp.Or(e.Tool, "a tool"), 60)
	if e.D != "" {
		s += ": " + e.D
	}
	return s
}

// hkAsk is the detail line of a dialog a tool call opens: a question, a plan to approve or a permission.
func hkAsk(e hkEvent) string {
	switch e.Tool {
	case "AskUserQuestion":
		return "Asked you: " + cmp.Or(e.D, "a question")
	case "ExitPlanMode":
		return "Asked you to approve its plan"
	}
	return strings.TrimSpace("Needs permission: " + trunc(cmp.Or(e.Tool, "a tool"), 60) + " " + e.D)
}

// hkNeeds is the detail line of a form or a question that isn't a tool's (an MCP server's, a teammate's).
func hkNeeds(e hkEvent) string {
	if e.D == "" {
		return "Needs your answer"
	}
	return "Needs your answer: " + e.D
}

// hkWaitingOn says what an agent between turns waits on: "Waiting on 2 background commands", or the one task.
func hkWaitingOn(bg []hkTask) string {
	n := map[string]int{}
	var order []string
	for _, t := range bg {
		w := map[string]string{"shell": "command", "monitor": "command", "subagent": "agent", "workflow": "workflow"}[t.K]
		if w == "" {
			w = "task"
		}
		if n[w] == 0 {
			order = append(order, w)
		}
		n[w]++
	}
	var parts []string
	for _, w := range order {
		p := strconv.Itoa(n[w]) + " " + w
		if n[w] > 1 {
			p += "s"
		}
		parts = append(parts, p)
	}
	s := "Waiting on " + strings.Replace(strings.Join(parts, " and "), " ", " background ", 1)
	if len(bg) == 1 && bg[0].D != "" {
		s += ": " + bg[0].D
	}
	return s
}

// hkReduce folds a session's events, oldest first, into its state. Only the session's own events count: a
// subagent's carry its id, and its turns end with no say over the session's.
func hkReduce(evs []hkEvent) hkView {
	var v, pre hkView  // pre: the state a compaction started from
	var open []hkEvent // the tool calls under way, oldest first
	set := func(e hkEvent, state, detail string) {
		if state != v.State {
			v.Since = e.T / 1000
		}
		v.At, v.State, v.Detail, v.Last = e.T, state, detail, ""
	}
	for _, e := range evs {
		if e.A != "" || e.T == 0 {
			continue
		}
		switch e.E {
		case "SessionStart":
			switch e.D {
			case "compact": // the end of a compaction: PostCompact says what follows
			case "startup", "clear":
				open = nil
				set(e, "ready", "Ready")
			default: // resume, fork: a conversation that has a last reply
				open = nil
				set(e, "waiting", "")
			}
		case "UserPromptSubmit", "ElicitationResult":
			set(e, "working", "Thinking")
			if e.E == "UserPromptSubmit" { // a new turn, even after one an Esc ended with no event: its own clock
				open, v.Since = nil, e.T/1000
			}
		case "PreToolUse":
			if e.Tool == "AskUserQuestion" {
				set(e, "asking", hkAsk(e))
				continue
			}
			open = append(open, e)
			set(e, "working", hkRunning(e))
		case "PermissionRequest":
			set(e, "asking", hkAsk(e))
		case "PostToolUse", "PostToolUseFailure":
			for i, o := range open {
				if o.U == e.U {
					open = append(open[:i], open[i+1:]...)
					break
				}
			}
			switch {
			case e.Intr: // the owner stopped it
				open = nil
				set(e, "ready", "Interrupted")
			case len(open) > 0:
				set(e, "working", hkRunning(open[len(open)-1]))
			default:
				set(e, "working", "Thinking")
			}
		case "Notification":
			switch e.N {
			case "permission_prompt":
				if v.State != "asking" {
					set(e, "asking", "Needs permission")
				}
			case "elicitation_dialog", "elicitation_url_dialog", "agent_needs_input":
				set(e, "asking", hkNeeds(e))
			case "idle_prompt": // the turn ended a minute ago: only news if its end was missed
				if v.State == "working" || v.State == "compacting" {
					set(e, "waiting", "")
				}
			}
		case "Elicitation":
			set(e, "asking", hkNeeds(e))
		case "Stop":
			open = nil
			if len(e.BG) > 0 {
				set(e, "background", hkWaitingOn(e.BG))
			} else {
				set(e, "waiting", "")
				v.Last = e.D
			}
		case "StopFailure":
			open = nil
			set(e, "error", "Error: "+cmp.Or(hkErrWords[e.Err], strings.ReplaceAll(cmp.Or(e.Err, "unknown"), "_", " ")))
		case "PreCompact":
			if v.State != "compacting" {
				pre = v
			}
			set(e, "compacting", "Compacting…")
		case "PostCompact":
			switch {
			case pre.State == "waiting" || pre.State == "ready" || pre.State == "error" || pre.State == "background":
				set(e, pre.State, pre.Detail) // compacted between turns (/compact, idle compaction): the last turn's word stands
				v.Last, v.Since = pre.Last, pre.Since
			case e.D == "auto": // compacted to go on with the turn
				set(e, "working", "Thinking")
			case pre.State == "working" || pre.State == "asking": // a /compact typed at the prompt: an Esc ended that turn
				set(e, "ready", "Interrupted")
			default:
				set(e, "waiting", "")
			}
		case "SessionEnd":
			open = nil
			set(e, "exited", "Exited")
		}
	}
	return v
}

// hkLogMax is how much of a session's event log is read: its newest few dozen events, plenty to know the state.
const hkLogMax = 16 << 10

// hkLog reads the sessions' hook logs from dir, re-reading a session's only when its file changed, and now and then
// deletes the logs of sessions gone for two days.
type hkLog struct {
	dir   string
	mu    sync.Mutex
	m     map[string]hkCached
	swept time.Time
}

// hkCached is a session's view with the size and mtime of the file it came from.
type hkCached struct {
	size  int64
	mtime time.Time
	v     hkView
}

// view returns what a session's hook events say (the zero view when it has none).
func (h *hkLog) view(sid string, now time.Time) hkView {
	if h == nil || h.dir == "" || !sessionIDRe.MatchString(sid) {
		return hkView{}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if now.Sub(h.swept) > time.Hour {
		h.swept = now
		ents, _ := os.ReadDir(h.dir)
		for _, e := range ents {
			if fi, err := e.Info(); err == nil && now.Sub(fi.ModTime()) > 48*time.Hour {
				os.Remove(filepath.Join(h.dir, e.Name()))
			}
		}
	}
	p := filepath.Join(h.dir, sid+".jsonl")
	fi, err := os.Stat(p)
	if err != nil {
		return hkView{}
	}
	if c, ok := h.m[sid]; ok && c.size == fi.Size() && c.mtime.Equal(fi.ModTime()) {
		return c.v
	}
	ls, _, _ := readTail(p, hkLogMax)
	evs := make([]hkEvent, 0, len(ls))
	for _, l := range ls {
		var e hkEvent
		if json.Unmarshal(l, &e) == nil {
			evs = append(evs, e)
		}
	}
	v := hkReduce(evs)
	if h.m == nil {
		h.m = map[string]hkCached{}
	}
	h.m[sid] = hkCached{fi.Size(), fi.ModTime(), v}
	return v
}

// hkLast is the agent's latest reply as the page reads it (its start and end): the transcript's, unless a Stop event
// came with closing words the transcript doesn't have yet (Claude Code writes the reply there a moment later).
func hkLast(ag *agentInfo) string {
	if v := ag.hook; v.State == "waiting" && v.Last != "" && v.wins(ag.cp) && !strings.Contains(ag.tail.claude, v.Last) {
		return v.Last
	}
	return truncMid(ag.tail.claude, 400)
}

// hkPaneState is an agent's state from its hook events, when they win over its session file (ok false: they
// don't, or there are none). A turn that has been silent for stallAfter with an idle CPU is stalled, as in
// paneState; so is a wait on background commands none of which has written for that long.
func hkPaneState(ag *agentInfo, in paneInfo, now time.Time) (state, detail string, since int64, ok bool) {
	v := ag.hook
	if !v.wins(ag.cp) {
		// a turn or a dialog the events left open, and Claude went idle with no Stop: the owner pressed Esc (a turn
		// always ends with Stop or StopFailure, run before Claude Code says idle; an interrupt fires nothing)
		if v.At > 0 && ag.cp.Status == "idle" && (hkCat[v.State] == "busy" || v.State == "asking") {
			return "ready", "Interrupted", ag.cp.Since, true
		}
		return "", "", 0, false
	}
	state, detail, since = v.State, v.Detail, cmp.Or(v.Since, ag.cp.Since)
	switch state {
	case "working", "compacting":
		last := max(ag.tail.mtime.Unix(), in.Output, v.At/1000)
		if quiet := now.Unix() - last; quiet >= stallAfter && in.CPU < 2 {
			state, detail = "stalled", "No activity for "+fmtDur(quiet)
		}
	case "waiting":
		detail = ag.tail.title
	case "background":
		if quiet := shellsQuiet(ag.shells, now); quiet >= stallAfter && in.CPU < 2 {
			state, detail = "stalled", "Silent for "+fmtDur(quiet)+" · "+detail
		}
	}
	return state, detail, since, true
}
