package main

import (
	"cmp"
	"fmt"
	"hash/fnv"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The Terminals view: every zellij session → tab → pane in zellij's own order, each pane with
// what runs in it and a truthful state. Agent status comes from Claude's own session files.

// Terminals is the snapshot behind the Terminals page: every session, with the counts the sidebar badges show.
type Terminals struct {
	Sessions  []TSession  `json:"sessions"`
	Asking    int         `json:"asking"`  // agents blocked on a question
	Waiting   int         `json:"waiting"` // asking + finished agents: all waiting for the owner
	Working   int         `json:"working"`
	Panes     int         `json:"panes"`
	Agents    int         `json:"agents"`
	Subagents int         `json:"subagents"`
	Compact   *CompactCfg `json:"compact,omitempty"` // the compactor's limits: the page offers Compact past the suggestion
}

// TSession is one zellij session; Err says why its layout could not be read.
type TSession struct {
	Name string `json:"name"`
	Err  string `json:"err,omitempty"`
	Tabs []TTab `json:"tabs"`
}

// TTab is one tab of a session, in zellij's own order.
type TTab struct {
	ID    int     `json:"id"`
	Pos   int     `json:"pos"`
	Name  string  `json:"name"`
	Panes []TPane `json:"panes"`
}

// TPane is one terminal pane with what runs in it, its state (see the State field) and, for a Claude or Codex
// agent, its TAgent.
type TPane struct {
	ID       int      `json:"id"`
	Title    string   `json:"title"`
	Kind     string   `json:"kind"`  // claude, codex, omp, shell, cmd
	State    string   `json:"state"` // asking, waiting, working, stalled, background, compacting, error, ready, idle, running, stopped, stuck, exited, unknown
	Detail   string   `json:"detail"`
	Since    int64    `json:"since,omitempty"`
	Output   int64    `json:"output,omitempty"`
	CPU      float64  `json:"cpu"`
	RSS      uint64   `json:"rss"`
	N        int      `json:"n"`
	Floating bool     `json:"floating,omitempty"`
	Cols     int      `json:"cols"`
	Rows     int      `json:"rows"`
	Agent    *TAgent  `json:"agent,omitempty"`
	Git      *GitInfo `json:"git,omitempty"`   // branch and checkout (worktree) the pane works in
	Fg       int      `json:"fg,omitempty"`    // the foreground process, when it isn't the pane's shell
	Proc     string   `json:"proc,omitempty"`  // its command line
	Geo      []int    `json:"geo,omitempty"`   // x, y, columns, rows in its tab (a tiled pane): the page draws the tab's split
	Ports    []int    `json:"ports,omitempty"` // TCP ports a server in it listens on
	Errs     int      `json:"errs,omitempty"`  // a server's error and warning lines on its screen, and whether its
	Warns    int      `json:"warns,omitempty"` // newest lines are errors (read every 15 s while the Terminals page is open)
	ErrNow   bool     `json:"errNow,omitempty"`
	cwd      string   // its foreground process's folder (a shell's, at a prompt)
}

// TAgent is what the panel knows about the Claude or Codex agent running in a pane: its status, what it is
// doing or waiting for, the prompt it is blocked on, its subagents and background commands, context use and
// cost.
type TAgent struct {
	PID        int           `json:"pid"`
	Status     string        `json:"status"`
	WaitingFor string        `json:"waitingFor,omitempty"`
	Title      string        `json:"title,omitempty"`
	Doing      string        `json:"doing,omitempty"`
	Cwd        string        `json:"cwd,omitempty"`
	Subagents  []Subagent    `json:"subagents,omitempty"`
	Shells     []Shell       `json:"shells,omitempty"`    // background commands and monitors it started that still run
	Workflows  []Workflow    `json:"workflows,omitempty"` // its workflow runs still going (their agents are in Subagents)
	Prompt     *Prompt       `json:"prompt,omitempty"`
	Chat       bool          `json:"chat"`
	Ctx        *Ctx          `json:"ctx,omitempty"`
	Compact    *AgentCompact `json:"compact,omitempty"` // where the compactor is with it
	Cost       float64       `json:"cost,omitempty"`    // USD this session so far, as Claude Code counts it (its status line)
	PRs        []int         `json:"prs,omitempty"`     // the PRs Claude Code linked to the session: the page asks /api/pane/pr when they change
	Last       string        `json:"last,omitempty"`    // the start and end of Claude's latest reply: what it finished, or what it needs
	LastAt     int64         `json:"lastAt,omitempty"`
	Add        int           `json:"add,omitempty"` // lines it wrote and removed with its edit tools (it and its subagents), live
	Del        int           `json:"del,omitempty"`
	Model      string        `json:"model,omitempty"` // what its latest real reply ran on, as its transcript says (Codex: its turn_context); never a default
	sid, path  string
	startCwd   string // where Claude was started: a resume has to run there
}

// Ctx is how full the agent's context window is (in tokens), as of its latest request.
type Ctx struct {
	Used   int64 `json:"used"`
	Window int64 `json:"window"`
}

// agentInfo is what the tracker knows about the Claude in one pane.
type agentInfo struct {
	cp     claudeProc
	tail   tailInfo
	path   string
	subs   []Subagent
	wfs    []Workflow
	shells []Shell
	kind   string // "codex" for a Codex, "omp" for an omp, "agy" for an agy, "devin" for a Devin (their conversations copied into a transcript); "" for Claude
	window int64  // its context window, when its agent says
	hook   hkView // what its Claude Code hook events say (hookstate.go)
}

func (ag *agentInfo) agentKind() string { return cmp.Or(ag.kind, "claude") }

// hookState maps the status plugin's activity words to pane states, for agents without a session file.
var hookState = map[string]string{"Waiting": "asking", "Thinking": "working", "Tool": "working", "Done": "waiting", "Idle": "waiting"}

// fbActivity returns the activity the status plugin reports for a pane, or "".
func fbActivity(fb *Pane) string {
	if fb == nil {
		return ""
	}
	return fb.Activity
}

// agentKinds are the agents the panel follows in a pane, by process name; each is also the pane's kind.
var agentKinds = map[string]bool{"claude": true, "codex": true, "omp": true, "agy": true, "devin": true}

// shellComms are the process names that count as a plain shell.
var shellComms = map[string]bool{"zsh": true, "bash": true, "sh": true, "fish": true, "dash": true}

// stallAfter is how long (15 min, in seconds) a busy agent can go without a transcript write or a redraw
// (Claude's spinner redraws while it works) before it counts as stalled, together with under 2% CPU. Raise it
// if long silent tool calls get flagged.
const stallAfter = 15 * 60

// outScan is what a server's screen said when last read: its error and warning lines, and whether the newest
// lines are errors (a server that logged one an hour ago and carried on is not failing now).
type outScan struct {
	at          time.Time
	errs, warns int
	now         bool
}

var (
	errLineRe  = regexp.MustCompile(`\bERR\b|\bERROR\b|\bFATAL\b|\bpanic:|\bTraceback\b|\bException\b`)
	warnLineRe = regexp.MustCompile(`\bWARN(ING)?\b`)
)

// scanOutput counts a screen's error and warning lines; now is an error among its last three non-blank lines.
func scanOutput(screen string) (errs, warns int, now bool) {
	var lines []string
	for _, l := range strings.Split(screen, "\n") {
		if strings.TrimSpace(l) != "" {
			lines = append(lines, l)
		}
	}
	for i, l := range lines {
		switch {
		case errLineRe.MatchString(l):
			errs++
			now = now || i >= len(lines)-3
		case warnLineRe.MatchString(l):
			warns++
		}
	}
	return errs, warns, now
}

// paneState decides one pane's kind, state and detail line. probe: a prompt read off the screen of an
// agent that has no session file yet (Claude writes it after the startup trust dialog). dSince: when the
// foreground process entered uninterruptible sleep (0 if it isn't in D).
func paneState(p zPane, in paneInfo, ag *agentInfo, fb *Pane, probe *Prompt, now time.Time, dSince int64) (kind, state, detail string, since int64) {
	kind = "cmd"
	if shellComms[in.Comm] || (in.Comm == "" && p.Command == "") {
		kind = "shell"
	}
	switch {
	case p.Exited || p.Held:
		code := "?"
		if p.ExitStatus != nil {
			code = strconv.Itoa(*p.ExitStatus)
		}
		return kind, "exited", "exit " + code, 0
	case ag != nil && ag.cp.State == "T":
		return ag.agentKind(), "stopped", "Stopped", ag.cp.Since
	case ag != nil:
		if state, detail, since, ok := hkPaneState(ag, in, now); ok {
			return ag.agentKind(), state, detail, since
		}
		since = ag.cp.Since
		switch ag.cp.Status {
		case "busy":
			state, detail = "working", ag.tail.doing
			if detail == "" {
				detail = "Working"
			}
			if bg := bgAgents(ag.subs); ag.tail.final && len(bg) > 0 { // its turn is over; Claude Code stays busy for its background agents
				state, detail = "background", hkWaitingOn(bg)
				break
			}
			last := max(ag.tail.mtime.Unix(), in.Output, ag.cp.Since)
			if quiet := now.Unix() - last; quiet >= stallAfter && in.CPU < 2 {
				state, detail = "stalled", "No activity for "+fmtDur(quiet)
			}
		case "compacting": // a Devin summarizing its conversation (devin.go)
			state, detail = "compacting", "Compacting…"
		case "waiting":
			state, detail = "asking", ag.cp.WaitingFor
			if detail == "" {
				detail = "Needs your answer"
			}
		case "idle":
			state, detail = "waiting", ag.tail.title
			if ag.tail.doing == "Interrupted" { // the owner stopped its turn: nothing finished to report
				state, detail = "ready", "Interrupted"
			} else if ag.kind == "agy" && ag.tail.final && ag.tail.doing != "" { // an agy turn its service refused: its error
				detail = ag.tail.doing
			} else if (ag.kind == "omp" || ag.kind == "agy" || ag.kind == "devin") && ag.path == "" { // an omp, agy or Devin before your first message: nothing said yet
				state, detail = "ready", "New conversation"
			}
		case "shell": // the turn is over but a background command it started still runs; Claude resumes when it ends
			state, detail = "background", "Turn over · a background command still running"
			if n := len(ag.shells); n > 0 {
				detail = "Turn over · still running: " + cmp.Or(ag.shells[0].Desc, ag.shells[0].Cmd)
				if n > 1 {
					detail += " and " + strconv.Itoa(n-1) + " more"
				}
			}
			// what it left running has said nothing for stallAfter (a sign-in waiting for a code nobody types, a hung
			// job): the line says so; the turn is over either way
			if quiet := shellsQuiet(ag.shells, now); quiet >= stallAfter {
				detail += " · silent for " + fmtDur(quiet)
			}
		default:
			state, detail = "unknown", ag.cp.Status
		}
		return ag.agentKind(), state, detail, since
	case in.Agent == "claude" && probe != nil: // no session file yet: the screen beats the (often stale) hook
		return in.Agent, "asking", "Needs your answer", 0
	case in.Agent != "" && hookState[fbActivity(fb)] != "": // codex, or Claude without a file: the hook plugin's word
		return in.Agent, hookState[fb.Activity], trunc(fb.Detail, 120), 0
	case in.Agent != "" && probe != nil:
		return in.Agent, "asking", "Needs your answer", 0
	case in.Agent != "":
		return in.Agent, "starting", "Starting", 0
	case in.Root == 0:
		return kind, "unknown", "", 0
	case in.FgPID == 0 || (in.FgPID == in.Root && kind == "shell"):
		return kind, "idle", "", 0
	case in.FgState == "T":
		return kind, "stopped", in.FgCmd, in.FgSince
	case in.FgState == "D" && dSince > 0 && now.Unix()-dSince >= 30:
		return kind, "stuck", in.FgCmd, in.FgSince
	}
	return kind, "running", in.FgCmd, in.FgSince
}

// shellsQuiet is how long the background commands an agent waits on have all been silent: the least any has (0
// when there are none: nothing to measure, so never called stalled).
func shellsQuiet(shells []Shell, now time.Time) int64 {
	if len(shells) == 0 {
		return 0
	}
	quiet := shells[0].quiet(now)
	for _, sh := range shells[1:] {
		quiet = min(quiet, sh.quiet(now))
	}
	return quiet
}

// bgAgents are the background subagents among subs, as the tasks a Stop hook would name.
func bgAgents(subs []Subagent) []hkTask {
	var out []hkTask
	for _, s := range subs {
		if s.BG {
			out = append(out, hkTask{K: "subagent", D: s.Desc})
		}
	}
	return out
}

// termTracker builds the Terminals snapshot from zellij, /proc, the agents' session files and transcripts, and
// the status plugin. Its update runs on the sampling goroutine; the other methods are safe to call from
// handlers.
type termTracker struct {
	z          *zellij
	claudeDir  string
	tr         *transcripts
	subs       subagentCache
	cc         ccStatus // what Claude Code hands its status line: cost, context window
	fb         *agentsTracker
	hk         *hkLog // the agents' hook events (hookstate.go)
	startOf    func(pid int) (procStat, bool)
	paused     func(key string) bool // a balancer rule pauses this group
	compactOf  func(sid string) *AgentCompact
	codex      codexMirrors
	codexHome  string // ~/.codex: its app-server daemon's pid file and thread names (codexThreads)
	omp        codexMirrors
	agy        codexMirrors
	agyScreens map[string]agyScreen // agys whose log says they work: their screen, read at most every 5 s (agy.go)
	devin      devinMirrors         // copies of the Devin sessions panes show (devin.go)

	layouts   map[string][]zPane
	layoutAt  map[string]time.Time
	layoutErr map[string]string
	dSince    map[string]int64
	prompts   map[string]probe   // asking agents: their prompt, re-read at most every 5 s
	outs      map[string]outScan // servers: what their screen says, re-read at most every 15 s
	probes    map[string]probe   // agents without a session file: screen read at most every 5 s
	gits      map[string]gitCached

	mu sync.Mutex // guards last, lbl, stale and rereads (shared with HTTP handlers)
	// hold: a new listing waits while an owner action checked against the current one takes effect (ticket replies:
	// the agent checked is the agent the effect is for). Taken by the publisher only around its update, never nested.
	hold    sync.RWMutex
	last    Terminals
	lbl     map[string]string
	stale   map[string]bool
	rereads map[string]bool // panes whose prompt to read again at once
	names   map[string]string
	list    Terminals // the latest update, light or full: every session's tabs and panes, for the page's jump list
	lastAt  time.Time // when last (a full update) was sampled (zero: not yet)
}

// reread makes the next update read a pane's prompt again (an answer moved its dialog on).
func (t *termTracker) reread(session string, pane int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.rereads == nil {
		t.rereads = map[string]bool{}
	}
	t.rereads["pane:"+session+":"+strconv.Itoa(pane)] = true
}

// invalidate makes the next update re-read a session's layout (after creating a tab or pane).
func (t *termTracker) invalidate(session string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.stale == nil {
		t.stale = map[string]bool{}
	}
	t.stale[session] = true
}

// newTermTracker returns a tracker reading Claude Code's state from claudeDir (its sessions folder) and
// transcripts from tr.
func newTermTracker(z *zellij, claudeDir string, tr *transcripts, fb *agentsTracker) *termTracker {
	return &termTracker{
		z: z, claudeDir: claudeDir, tr: tr, fb: fb, cc: ccStatus{dir: statusLineDir(filepath.Dir(filepath.Dir(claudeDir)))},
		codex:     codexMirrors{dir: filepath.Join(filepath.Dir(filepath.Dir(claudeDir)), ".cache/control-panel/codex")},
		codexHome: filepath.Join(filepath.Dir(filepath.Dir(claudeDir)), ".codex"),
		omp:       codexMirrors{dir: filepath.Join(filepath.Dir(filepath.Dir(claudeDir)), ".cache/control-panel/omp"), omp: true},
		agy:       codexMirrors{dir: filepath.Join(filepath.Dir(filepath.Dir(claudeDir)), ".cache/control-panel/agy"), agy: true},
		devin:     devinMirrors{dir: filepath.Join(filepath.Dir(filepath.Dir(claudeDir)), ".cache/control-panel/devin")},
		startOf: func(pid int) (procStat, bool) {
			st, ok := procStartOf(pid)
			return st, ok && st.State != "Z" && st.State != "X"
		},
		layouts: map[string][]zPane{}, layoutAt: map[string]time.Time{}, layoutErr: map[string]string{},
		dSince: map[string]int64{}, prompts: map[string]probe{}, outs: map[string]outScan{}, probes: map[string]probe{}, gits: map[string]gitCached{},
		agyScreens: map[string]agyScreen{},
	}
}

// gitCached is a directory's checkout info and when it was read.
type gitCached struct {
	at time.Time
	g  GitInfo
}

// git reads a directory's checkout, re-reading at most every 10 s.
func (t *termTracker) git(dir string, now time.Time) *GitInfo {
	if dir == "" {
		return nil
	}
	c, ok := t.gits[dir]
	if !ok || now.Sub(c.at) >= 10*time.Second {
		c = gitCached{at: now, g: gitInfo(dir)}
		t.gits[dir] = c
	}
	if c.g.Root == "" {
		return nil
	}
	g := c.g
	return &g
}

// probe is a prompt read off a pane's screen and when, kept so the screen is not dumped on every tick.
type probe struct {
	at time.Time
	p  *Prompt
}

// paneKey is the key the tracker's per-pane caches use.
func paneKey(session string, id int) string { return "pane:" + session + ":" + strconv.Itoa(id) }

// update builds the snapshot. full: a Terminals page is open, so refresh layouts every 3 s and read
// transcripts, subagents and prompts; otherwise only the counts for the nav badge (layouts every 30 s
// keep Resources labels fresh). Runs on the sampling goroutine.
func (t *termTracker) update(now time.Time, live []string, res Resources, keyOf func(int) string, full bool) Terminals {
	every := 30 * time.Second
	if full {
		every = 3 * time.Second
	}
	t.mu.Lock()
	for s := range t.stale {
		delete(t.layoutAt, s)
	}
	for k := range t.rereads {
		delete(t.prompts, k)
	}
	t.stale, t.rereads = nil, nil
	t.mu.Unlock()
	isLive := map[string]bool{}
	for _, s := range live {
		isLive[s] = true
		if now.Sub(t.layoutAt[s]) >= every {
			t.layoutAt[s] = now
			if ps, err := t.z.panes(s); err != nil {
				t.layoutErr[s] = err.Error()
			} else {
				t.layouts[s], t.layoutErr[s] = ps, ""
			}
		}
	}
	for s := range t.layouts {
		if !isLive[s] {
			delete(t.layouts, s)
			delete(t.layoutAt, s)
			delete(t.layoutErr, s)
		}
	}

	// One Claude per pane: the one in the terminal's foreground group, then the most blocked
	// (waiting > busy or shell > idle), then the latest status change.
	rank := map[string]int{"waiting": 0, "busy": 1, "shell": 1, "idle": 2}
	better := func(a, b claudeProc, fg int) bool {
		if (a.PGRP == fg) != (b.PGRP == fg) {
			return a.PGRP == fg
		}
		ra, oka := rank[a.Status]
		rb, okb := rank[b.Status]
		if !oka {
			ra = 3
		}
		if !okb {
			rb = 3
		}
		if ra != rb {
			return ra < rb
		}
		return a.Since > b.Since
	}
	chosen := map[string]claudeProc{}
	for _, cp := range readClaudeSessions(t.claudeDir, t.startOf) {
		k := keyOf(cp.PID)
		if !strings.HasPrefix(k, "pane:") {
			continue // a Claude outside zellij (Cube's own agents)
		}
		if old, ok := chosen[k]; !ok || better(cp, old, res.panes[k].FgPID) {
			chosen[k] = cp
		}
	}
	agents := map[string]*agentInfo{}
	for k, cp := range chosen {
		ag := &agentInfo{cp: cp}
		if cp.SessionID != "" { // without a page too: the compactor reads how full it is and whether its turn is over
			ag.tail, ag.path = t.tr.tail(cp.SessionID)
			if ag.path != "" {
				ag.subs = t.subs.list(ag.path, cp.Status == "busy" || cp.Status == "waiting", now)
				ag.wfs = t.subs.workflows(ag.path, now)
				if cp.Status != "idle" { // idle: Claude Code says nothing of its runs, whatever the transcript missed
					ag.shells = t.subs.shells(ag.path, cp.Started, now)
					for _, s := range ag.subs { // and the ones its running subagents started (a workflow's monitors)
						ag.shells = append(ag.shells, t.subs.shells(s.path, cp.Started, now)...)
					}
				}
			}
		}
		ag.hook = t.hk.view(cp.SessionID, now)
		agents[k] = ag
	}
	fallback := map[string]*Pane{}
	for _, zs := range t.fb.poll(live).Sessions {
		for i := range zs.Panes {
			fallback[paneKey(zs.Name, zs.Panes[i].PaneID)] = &zs.Panes[i]
		}
	}
	codexes := t.codexThreads(res.panes)
	for k, in := range res.panes {
		if in.Agent == "codex" && agents[k] == nil {
			if ag := t.codexAgent(in, codexes[k], fallback[k], now); ag != nil {
				agents[k] = ag
			}
		}
		if in.Agent == "omp" && agents[k] == nil {
			if ag := t.ompAgent(in, now); ag != nil {
				agents[k] = ag
			}
		}
		if in.Agent == "agy" && agents[k] == nil {
			agents[k] = t.agyAgent(k, in, now)
		}
		if in.Agent == "devin" && agents[k] == nil {
			agents[k] = t.devinAgent(in, now)
		}
	}

	var out Terminals
	zpane := map[string]zPane{}
	for s, ps := range t.layouts {
		for _, p := range ps {
			zpane[paneKey(s, p.ID)] = p
		}
	}
	states := map[string]TPane{}
	read := map[string]bool{} // the agent panes whose screen is read for a dialog
	seen := map[string]bool{} // the servers whose screen is read for errors
	for k, in := range res.panes {
		if in.FgState == "D" {
			if t.dSince[k] == 0 {
				t.dSince[k] = now.Unix()
			}
		} else {
			delete(t.dSince, k)
		}
		ag := agents[k]
		pr, probed := t.probes[k]
		if ag == nil && in.Agent != "" && (in.Agent == "claude" || hookState[fbActivity(fallback[k])] == "") {
			if full && now.Sub(pr.at) >= 5*time.Second {
				pr = probe{at: now}
				if s, id, ok := splitPaneKey(k); ok {
					if screen, err := t.z.dump(s, id); err == nil {
						pr.p = promptOf(in.Agent, screen)
					}
				}
				t.probes[k], probed = pr, true
			}
		} else if probed {
			delete(t.probes, k)
			pr = probe{}
		}
		kind, state, detail, since := paneState(zpane[k], in, ag, fallback[k], pr.p, now, t.dSince[k])
		// the dialog on an agent's screen: when it asks, and while it works too — a dialog over a turn still going
		// ("Switch model?" asked mid-turn) leaves Claude Code's session busy, yet the pane waits for an answer
		var dlg *Prompt
		if ag != nil && full && (state == "asking" || state == "working" || state == "stalled" || state == "background") {
			read[k] = true
			dp := t.prompts[k]
			// re-read: the dialog may still be drawing, or a queued one replaced it; and at once when a hook event or a
			// status change came after the read and may have closed the dialog read (an answered permission), or a hook
			// event opened one
			moved := max(ag.hook.At, ag.cp.SinceMs) > dp.at.UnixMilli() && (dp.p != nil || ag.hook.State == "asking")
			if now.Sub(dp.at) >= 5*time.Second || moved {
				dp = probe{at: now}
				if s, id, ok := splitPaneKey(k); ok {
					if screen, err := t.z.dump(s, id); err == nil {
						dp.p = promptOf(ag.agentKind(), screen)
					}
				}
				t.prompts[k] = dp
			}
			if dlg = dp.p; dlg != nil && state != "asking" {
				state, detail = "asking", cmp.Or(dlg.Q, "Needs your answer")
			}
		}
		if state == "stopped" && t.paused != nil && t.paused(k) {
			detail = "Paused by a limit (Resources)"
		}
		tp := TPane{Kind: kind, State: state, Detail: detail, Since: since, Output: in.Output, CPU: in.CPU, RSS: in.RSS, N: in.N, cwd: in.Cwd}
		if ag == nil && in.Agent == "" {
			tp.Ports = in.Ports
		}
		// a server: what its screen says (errors, warnings), so the page can tell running from failing
		if full && ag == nil && in.Agent == "" && state == "running" {
			seen[k] = true
			o := t.outs[k]
			if now.Sub(o.at) >= 15*time.Second {
				o = outScan{at: now}
				if s, id, ok := splitPaneKey(k); ok {
					if screen, err := t.z.dump(s, id); err == nil {
						o.errs, o.warns, o.now = scanOutput(screen)
					}
				}
				t.outs[k] = o
			}
			tp.Errs, tp.Warns, tp.ErrNow = o.errs, o.warns, o.now
		}
		if in.FgPID > 0 && (in.FgPID != in.Root || !shellComms[in.Comm]) {
			tp.Fg, tp.Proc = in.FgPID, trunc(in.FgCmd, 120)
		}
		if ag != nil || in.Agent != "" {
			out.Agents++
		}
		switch state {
		case "asking":
			out.Asking++
			out.Waiting++
		case "waiting":
			out.Waiting++
		case "working", "stalled", "compacting":
			out.Working++
		case "background": // the turn is over: it waits on the owner, whatever it left running
			out.Waiting++
		case "error", "ready":
			out.Waiting++
		}
		if ag != nil { // without a Terminals page: no screen read
			a := &TAgent{PID: ag.cp.PID, Status: ag.cp.Status, WaitingFor: ag.cp.WaitingFor, Title: ag.tail.title,
				Doing: ag.tail.doing, Cwd: tilde(cmp.Or(ag.tail.cwd, ag.cp.Cwd)), Subagents: ag.subs, Workflows: ag.wfs, Shells: ag.shells, Chat: ag.path != "", sid: ag.cp.SessionID, path: ag.path,
				Last: hkLast(ag), LastAt: ag.tail.claudeAt, startCwd: ag.cp.Cwd}
			for _, r := range t.tr.prs.refs(ag.path) {
				a.PRs = append(a.PRs, r.pr)
			}
			cc := t.cc.of(ag.cp.SessionID)
			a.Cost, a.Model = cc.Cost, trunc(ag.tail.model, 80)
			if ag.tail.ctx > 0 {
				a.Ctx = &Ctx{Used: ag.tail.ctx, Window: cmp.Or(cc.Window, ag.window, contextWindow(ag.tail.model, ag.tail.ctx))} // Claude Code's own size when its status line said
			}
			if t.compactOf != nil {
				a.Compact = t.compactOf(ag.cp.SessionID)
			}
			out.Subagents += len(ag.subs)
			if state == "asking" && full {
				a.Prompt = dlg
			}
			tp.Agent = a
		} else if pr.p != nil && full {
			tp.Agent = &TAgent{Status: "starting", Prompt: pr.p}
		}
		if full {
			dir := in.Cwd
			if ag != nil {
				dir = cmp.Or(ag.tail.cwd, ag.cp.Cwd, dir) // where Claude's shell is now, not where it started
			}
			tp.Git = t.git(dir, now)
		}
		states[k] = tp
	}
	for d, c := range t.gits {
		if now.Sub(c.at) > time.Minute {
			delete(t.gits, d)
		}
	}
	for pk := range t.prompts {
		if !read[pk] {
			delete(t.prompts, pk)
		}
	}
	for pk := range t.outs {
		if !seen[pk] {
			delete(t.outs, pk)
		}
	}
	for k := range t.dSince {
		if _, ok := res.panes[k]; !ok {
			delete(t.dSince, k)
		}
	}
	for k := range t.probes {
		if _, ok := res.panes[k]; !ok {
			delete(t.probes, k)
		}
	}

	lbl := map[string]string{}
	for _, s := range live {
		ts := TSession{Name: s, Err: t.layoutErr[s], Tabs: []TTab{}} // a session whose layout can't be read has none: [], never null (the page counts them)
		byTab := map[int]*TTab{}
		var tabs []*TTab
		for _, p := range t.layouts[s] {
			k := paneKey(s, p.ID)
			lbl[k] = p.TabName + " · " + s
			tb := byTab[p.TabID]
			if tb == nil {
				tb = &TTab{ID: p.TabID, Pos: p.TabPos, Name: p.TabName}
				byTab[p.TabID] = tb
				tabs = append(tabs, tb)
			}
			tp, ok := states[k]
			if !ok { // no process left in it (a held/exited pane) or not sampled yet
				kind, state, detail, _ := paneState(p, paneInfo{}, nil, nil, nil, now, 0)
				tp = TPane{Kind: kind, State: state, Detail: detail}
			}
			tp.ID, tp.Title, tp.Floating, tp.Cols, tp.Rows = p.ID, p.Title, p.Floating, p.Cols, p.Rows
			if !p.Floating && p.W > 0 && p.H > 0 {
				tp.Geo = []int{p.X, p.Y, p.W, p.H}
			}
			tb.Panes = append(tb.Panes, tp)
			out.Panes++
		}
		sort.Slice(tabs, func(i, j int) bool { return tabs[i].Pos < tabs[j].Pos })
		for _, tb := range tabs {
			sort.SliceStable(tb.Panes, func(i, j int) bool {
				a, b := tb.Panes[i], tb.Panes[j]
				if a.Floating != b.Floating {
					return !a.Floating
				}
				return a.ID < b.ID
			})
			ts.Tabs = append(ts.Tabs, *tb)
		}
		out.Sessions = append(out.Sessions, ts)
	}
	if !full {
		out.Panes = len(zpane)
	}
	t.publish(out, lbl, full)
	return out
}

// publish makes a new listing what the panel has observed. It waits while an owner action checked against the
// current listing takes effect (see hold).
func (t *termTracker) publish(out Terminals, lbl map[string]string, full bool) {
	names := namesOf(out)
	t.hold.Lock()
	defer t.hold.Unlock()
	t.mu.Lock()
	defer t.mu.Unlock()
	if full {
		t.last, t.lastAt = out, time.Now()
	}
	t.lbl, t.names, t.list = lbl, names, out
}

// termSig is a short signature of every agent pane's state and latest reply: a page other than Terminals gets it
// with the badges every tick and fetches the sidebar's chats again when it changes, instead of on its 10 s poll.
func termSig(tm Terminals) uint32 {
	h := fnv.New32a()
	for _, s := range tm.Sessions {
		for _, tb := range s.Tabs {
			for _, p := range tb.Panes {
				if p.Agent != nil || agentKinds[p.Kind] {
					var at int64
					if p.Agent != nil {
						at = p.Agent.LastAt
					}
					fmt.Fprintf(h, "%s:%d:%s:%d;", s.Name, p.ID, p.State, at)
				}
			}
		}
	}
	return h.Sum32() // a number, as every badge is
}

// splitPaneKey is the inverse of paneKey.
func splitPaneKey(k string) (session string, id int, ok bool) {
	rest, found := strings.CutPrefix(k, "pane:")
	i := strings.LastIndexByte(rest, ':')
	if !found || i < 0 {
		return "", 0, false
	}
	id, err := strconv.Atoi(rest[i+1:])
	return rest[:i], id, err == nil
}

// labels names pane process groups after their tab for the Resources view ("Acme API · dev-1").
func (t *termTracker) labels() map[string]string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.lbl
}

// listing returns every session's tabs and panes as the latest update saw them (light or full), from any page.
func (t *termTracker) listing() Terminals {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.list
}

// sample returns the latest full update and when it was taken (zero: none yet), read together.
func (t *termTracker) sample() (Terminals, time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.last, t.lastAt
}

// agentNames: the Claude sessions on screen by id, as their tab (and pane, when it has several) is called.
// Kept by every update, light or full: the token box asks before the Terminals page's first full one.
func (t *termTracker) agentNames() map[string]string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.names
}

// namesOf maps each agent's session id to its tab's name, plus its pane when the tab has several.
func namesOf(tm Terminals) map[string]string {
	out := map[string]string{}
	for _, s := range tm.Sessions {
		for _, tb := range s.Tabs {
			for _, p := range tb.Panes {
				if p.Agent != nil && p.Agent.sid != "" {
					out[p.Agent.sid] = tb.Name
					if len(tb.Panes) > 1 {
						out[p.Agent.sid] += " · " + cmp.Or(p.Title, "pane "+strconv.Itoa(p.ID))
					}
				}
			}
		}
	}
	return out
}

// tab: one tab of a session, as the last full refresh saw it.
func (t *termTracker) tab(session string, id int) (TTab, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, s := range t.last.Sessions {
		for _, tb := range s.Tabs {
			if s.Name == session && tb.ID == id {
				return tb, true
			}
		}
	}
	return TTab{}, false
}

// pane finds a pane in the last full snapshot.
func (t *termTracker) pane(session string, id int) (TPane, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, s := range t.last.Sessions {
		if s.Name != session {
			continue
		}
		for _, tb := range s.Tabs {
			for _, p := range tb.Panes {
				if p.ID == id {
					return p, true
				}
			}
		}
	}
	return TPane{}, false
}
