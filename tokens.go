package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Token use: what every agent spent, read from each harness's own record of it: Claude's transcripts (main and
// subagent ones) under ~/.claude/projects, Codex's rollouts (~/.codex/sessions), agy's step logs
// (~/.gemini/antigravity-cli/brain), omp's session files (~/.omp/agent/sessions) and Devin's session database
// (~/.local/share/devin/cli/sessions.db). Each model reply counts once, in the hour it was written: a reply written as
// several entries (Claude's, one per content block; Devin saves each reply twice) carries its usage on each, and the
// last one stands. The scan is incremental: each file is read on from where the last scan stopped (Devin's database
// from the last row read), and what it learned is kept in tokens.json, so a restart doesn't read 2 GB of transcripts
// again.

// tokKeep is how far back token use is kept.
const tokKeep = 31 * 24 * time.Hour

// tokUse is a count of tokens, by kind.
type tokUse struct {
	In  int64 `json:"i,omitempty"`
	Out int64 `json:"o,omitempty"`
	CW  int64 `json:"w,omitempty"` // written to the prompt cache
	CR  int64 `json:"r,omitempty"` // read from it
}

// add returns u plus sign times v (sign -1 takes v back out).
func (u tokUse) add(v tokUse, sign int64) tokUse {
	return tokUse{u.In + sign*v.In, u.Out + sign*v.Out, u.CW + sign*v.CW, u.CR + sign*v.CR}
}

// total returns all four kinds added up.
func (u tokUse) total() int64 { return u.In + u.Out + u.CW + u.CR }

// tokFile is what the scan remembers about one transcript: how far it has read and what it found.
type tokFile struct {
	Off int64            `json:"off"`
	ID  string           `json:"id,omitempty"` // the last message: later entries of it replace its usage
	U   tokUse           `json:"u"`
	H   int64            `json:"h,omitempty"`
	Day map[int64]tokUse `json:"day,omitempty"` // this file's last day by the hour, for "by agent"
	Src string           `json:"src,omitempty"` // the harness, for a file that isn't Claude's ("Codex")
	SID string           `json:"sid,omitempty"` // its session, for a file that isn't Claude's
}

// tokScan is the incremental scan of the transcripts and the counts it has gathered, saved to a file.
type tokScan struct {
	mu    sync.Mutex
	dir   string // ~/.claude/projects
	file  string
	Files map[string]*tokFile `json:"files"`           // by path under dir
	Hours map[int64]tokUse    `json:"hours"`           // by unix hour
	Devin int64               `json:"devin,omitempty"` // the last row of Devin's message_nodes read
	ready bool                // scanned once (or loaded): until then the counts are partial
	srcs  []tokSource         // the other harnesses' files
	devin string              // Devin's session database
	dwal  sqliteWAL
	// forkStart: when a btw side thread began (unix ms), 0 for other sessions. A thread's transcript opens with
	// copies of its parent's entries, which were counted in the parent's file already (btw.go).
	forkStart func(sid string) int64
}

// newTokScan returns a scan of the transcripts under dir, starting from what was saved in file.
func newTokScan(dir, file string) *tokScan {
	t := &tokScan{dir: dir, file: file}
	if b, err := os.ReadFile(file); err == nil {
		t.ready = json.Unmarshal(b, t) == nil
	}
	if t.Files == nil || t.Hours == nil {
		t.Files, t.Hours = map[string]*tokFile{}, map[int64]tokUse{}
	}
	home := filepath.Dir(filepath.Dir(dir)) // dir is ~/.claude/projects
	t.srcs = tokSources(home)
	t.devin = filepath.Join(home, ".local/share/devin/cli/sessions.db")
	return t
}

// scan reads what the transcripts written to in the last month gained since the last scan.
// ponytail: a transcript rewritten shorter is read from its new end on; one that's copied (a forked session other
// than a btw thread) counts its messages again. Neither happens in normal use.
func (t *tokScan) scan(now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	seen, changed := map[string]bool{}, false
	filepath.WalkDir(t.dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".jsonl") {
			return nil
		}
		fi, err := d.Info()
		if err != nil || now.Sub(fi.ModTime()) > tokKeep {
			return nil
		}
		rel, _ := filepath.Rel(t.dir, p)
		seen[rel] = true
		st := t.Files[rel]
		if st == nil {
			st = &tokFile{}
			t.Files[rel] = st
		}
		if fi.Size() < st.Off {
			st.Off = fi.Size()
		}
		if fi.Size() > st.Off && t.read(p, st, now, t.claudeUse(p)) {
			changed = true
		}
		return nil
	})
	for _, src := range t.srcs {
		for _, p := range src.files() {
			fi, err := os.Stat(p)
			if err != nil || now.Sub(fi.ModTime()) > tokKeep {
				continue
			}
			rel, _ := filepath.Rel(src.dir, p)
			key := src.name + ":" + rel
			seen[key] = true
			st := t.Files[key]
			if st == nil {
				st = &tokFile{Src: src.name, SID: src.sid(p)}
				t.Files[key] = st
			}
			if fi.Size() < st.Off {
				st.Off = fi.Size()
			}
			if fi.Size() > st.Off && t.read(p, st, now, src.use) {
				changed = true
			}
		}
	}
	if t.scanDevin(now) {
		changed = true
	}
	for key, st := range t.Files { // Devin's sessions are rows, not files: one stays while it was used this month
		if st.Src == "Devin" && st.H >= now.Add(-tokKeep).Unix()/3600 {
			seen[key] = true
		}
	}
	day, old := now.Add(-25*time.Hour).Unix()/3600, now.Add(-tokKeep).Unix()/3600
	for rel, st := range t.Files {
		if !seen[rel] {
			delete(t.Files, rel)
			changed = true
		}
		for h := range st.Day {
			if h < day {
				delete(st.Day, h)
			}
		}
	}
	for h := range t.Hours {
		if h < old {
			delete(t.Hours, h)
		}
	}
	t.ready = true
	if changed {
		if b, err := json.Marshal(t); err == nil {
			writeFileAtomic(t.file, b, 0o600)
		}
	}
}

// usageKey marks the transcript lines worth parsing.
var usageKey = []byte(`"usage"`)

// tokLine reads one line's usage: how many tokens, when, and the reply's id ("" if it has none); false for a line
// that spent none.
type tokLine func(line []byte) (u tokUse, at time.Time, id string, ok bool)

// read takes a file's whole lines from where its last read stopped (a half-written one waits for the next).
func (t *tokScan) read(path string, st *tokFile, now time.Time, use tokLine) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	if _, err := f.Seek(st.Off, io.SeekStart); err != nil {
		return false
	}
	r := bufio.NewReaderSize(f, 256<<10)
	for {
		line, err := r.ReadBytes('\n')
		if err != nil {
			return true
		}
		st.Off += int64(len(line))
		if u, at, id, ok := use(line); ok {
			t.count(st, u, at, id, now)
		}
	}
}

// count adds a reply's usage to its hour, and to its file's last day. A reply with the id of the one counted before
// it in the same file is the same reply written again: its usage replaces that one's.
func (t *tokScan) count(st *tokFile, u tokUse, at time.Time, id string, now time.Time) {
	day := now.Add(-25*time.Hour).Unix() / 3600
	bump := func(h int64, u tokUse, sign int64) {
		t.Hours[h] = t.Hours[h].add(u, sign)
		if h >= day {
			if st.Day == nil {
				st.Day = map[int64]tokUse{}
			}
			st.Day[h] = st.Day[h].add(u, sign)
		}
	}
	h := at.Unix() / 3600
	if id != "" && id == st.ID {
		bump(st.H, st.U, -1)
	}
	bump(h, u, 1)
	st.ID, st.U, st.H = id, u, h
}

// claudeUse reads a Claude transcript's lines: an assistant entry's usage, under its message's id.
func (t *tokScan) claudeUse(path string) tokLine {
	var forked time.Time // a btw thread's transcript: its entries before this are its parent's, copied
	if t.forkStart != nil {
		if ms := t.forkStart(strings.TrimSuffix(filepath.Base(path), ".jsonl")); ms > 0 {
			forked = time.UnixMilli(ms)
		}
	}
	return func(line []byte) (tokUse, time.Time, string, bool) {
		if !bytes.Contains(line, usageKey) {
			return tokUse{}, time.Time{}, "", false
		}
		var e struct {
			Type      string    `json:"type"`
			Timestamp time.Time `json:"timestamp"`
			Message   struct {
				ID    string `json:"id"`
				Usage *struct {
					In  int64 `json:"input_tokens"`
					Out int64 `json:"output_tokens"`
					CW  int64 `json:"cache_creation_input_tokens"`
					CR  int64 `json:"cache_read_input_tokens"`
				} `json:"usage"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &e) != nil || e.Type != "assistant" || e.Message.Usage == nil || e.Timestamp.IsZero() || e.Timestamp.Before(forked) {
			return tokUse{}, time.Time{}, "", false
		}
		mu := e.Message.Usage
		return tokUse{mu.In, mu.Out, mu.CW, mu.CR}, e.Timestamp, e.Message.ID, true
	}
}

// TokView is what /api/tokens sends: the month by the hour (the page makes local days and the last 24 h
// of it) and the last day's use by agent session, most first.
type TokView struct {
	Hours  [][5]int64 `json:"hours"` // unix hour, in, out, cache written, cache read
	Agents []TokAgent `json:"agents"`
	Ready  bool       `json:"ready"` // false while the first scan ever is still reading the month
}

// TokAgent is the last day's token use of one agent session (or project).
type TokAgent struct {
	Label  string `json:"label"`
	Tokens int64  `json:"tokens"`
}

// homeSlug is the home directory as Claude Code writes it in a transcript folder's name: every character that
// isn't a letter or a digit becomes "-" (/home/dev → "-home-dev").
var homeSlug = regexp.MustCompile(`[^A-Za-z0-9]`).ReplaceAllString(homeDir, "-")

// projName turns a transcript folder into the project it's for ("-home-dev-repos-app--worktrees-x" → "app · x").
func projName(dir string) string {
	for _, p := range []string{homeSlug + "-repos-", homeSlug + "-projects-", homeSlug + "-"} {
		if strings.HasPrefix(dir, p) {
			dir = dir[len(p):]
			break
		}
	}
	return strings.Replace(dir, "--worktrees-", " · ", 1)
}

// view returns the month by the hour and the last day's use by agent. label names a session (by its project and id)
// when it's an agent on screen; "" leaves the project.
func (t *tokScan) view(now time.Time, label func(proj, sid string) string) TokView {
	t.mu.Lock()
	defer t.mu.Unlock()
	v := TokView{Hours: [][5]int64{}, Agents: []TokAgent{}, Ready: t.ready}
	for h, u := range t.Hours {
		if u.total() > 0 {
			v.Hours = append(v.Hours, [5]int64{h, u.In, u.Out, u.CW, u.CR})
		}
	}
	sort.Slice(v.Hours, func(i, j int) bool { return v.Hours[i][0] < v.Hours[j][0] })
	from := now.Add(-24*time.Hour).Unix() / 3600
	by := map[string]int64{}
	for rel, st := range t.Files {
		parts := strings.Split(filepath.ToSlash(rel), "/")
		if len(parts) < 2 && st.Src == "" {
			continue
		}
		var proj, sid string
		if st.Src != "" {
			proj, sid = st.Src, st.SID
		} else {
			proj, sid = projName(parts[0]), strings.TrimSuffix(parts[1], ".jsonl") // a subagent's file sits under its session's folder
		}
		name := proj
		if label != nil {
			if l := label(proj, sid); l != "" {
				name = l
			}
		}
		for h, u := range st.Day {
			if h > from {
				by[name] += u.total()
			}
		}
	}
	for l, n := range by {
		if n > 0 {
			v.Agents = append(v.Agents, TokAgent{l, n})
		}
	}
	sort.Slice(v.Agents, func(i, j int) bool { return v.Agents[i].Tokens > v.Agents[j].Tokens })
	return v
}

// tokensLoop keeps the counts current: a first scan soon after start (the first ever reads the month), then
// one a minute.
func (s *server) tokensLoop() {
	time.Sleep(5 * time.Second)
	for {
		t0 := time.Now()
		s.tokens.scan(t0)
		if d := time.Since(t0); d > 5*time.Second {
			log.Printf("tokens: scanned the transcripts in %v", d.Round(time.Second))
		}
		time.Sleep(time.Minute)
	}
}

// tokensGet serves GET /api/tokens.
func (s *server) tokensGet(w http.ResponseWriter, r *http.Request) {
	names := s.term.agentNames()
	writeJSON(w, 200, s.tokens.view(time.Now(), func(_, sid string) string { return names[sid] }))
}

// tokSource is a harness other than Claude Code whose record of its token use is a set of files that only grow.
type tokSource struct {
	name  string                   // the harness, as the "by agent" list's project when no pane names the session
	dir   string                   // the folder its files are under
	files func() []string          // its files (any age: the scan skips those not written this month)
	sid   func(path string) string // the session a file is part of
	use   tokLine
}

// tokSources are the harnesses besides Claude Code whose files the scan reads, under home.
func tokSources(home string) []tokSource {
	walk := func(dir, suffix string) func() []string {
		return func() []string {
			var out []string
			filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
				if err == nil && !d.IsDir() && strings.HasSuffix(p, suffix) {
					out = append(out, p)
				}
				return nil
			})
			return out
		}
	}
	brain := filepath.Join(home, ".gemini/antigravity-cli/brain")
	omp := filepath.Join(home, ".omp/agent/sessions")
	return []tokSource{
		{name: "Codex", dir: filepath.Join(home, ".codex/sessions"), files: walk(filepath.Join(home, ".codex/sessions"), ".jsonl"),
			sid: func(p string) string {
				if m := codexRolloutRe.FindStringSubmatch(p); m != nil {
					return m[1]
				}
				return ""
			}, use: codexUse},
		{name: "agy", dir: brain, files: func() []string {
			m, _ := filepath.Glob(filepath.Join(brain, "*", ".system_generated/logs/transcript_full.jsonl"))
			return m
		}, sid: func(p string) string {
			rel, _ := filepath.Rel(brain, p)
			return strings.Split(filepath.ToSlash(rel), "/")[0]
		}, use: agyUse},
		{name: "omp", dir: omp, files: walk(omp, ".jsonl"), sid: func(p string) string {
			rel, _ := filepath.Rel(omp, p)
			parts := strings.Split(filepath.ToSlash(rel), "/") // <project>/<time>_<id>.jsonl, or a subagent's: <project>/<time>_<id>/<name>.jsonl
			if len(parts) < 2 {
				return ""
			}
			s := strings.TrimSuffix(parts[1], ".jsonl")
			return s[strings.LastIndexByte(s, '_')+1:]
		}, use: ompUse},
	}
}

// codexUse reads a Codex rollout's token counts: each request's usage, under the session's running total so far (a
// count Codex repeats, with the same total, is counted once). Its input includes what came from the cache.
func codexUse(line []byte) (tokUse, time.Time, string, bool) {
	if !bytes.Contains(line, []byte(`"token_count"`)) {
		return tokUse{}, time.Time{}, "", false
	}
	type usage struct {
		In     int64 `json:"input_tokens"`
		Cached int64 `json:"cached_input_tokens"`
		Write  int64 `json:"cache_write_input_tokens"`
		Out    int64 `json:"output_tokens"`
		Total  int64 `json:"total_tokens"`
	}
	var e struct {
		Timestamp time.Time `json:"timestamp"`
		Payload   struct {
			Type string `json:"type"`
			Info *struct {
				Total usage `json:"total_token_usage"`
				Last  usage `json:"last_token_usage"`
			} `json:"info"`
		} `json:"payload"`
	}
	if json.Unmarshal(line, &e) != nil || e.Payload.Type != "token_count" || e.Payload.Info == nil || e.Timestamp.IsZero() {
		return tokUse{}, time.Time{}, "", false
	}
	l := e.Payload.Info.Last
	return tokUse{In: max(0, l.In-l.Cached-l.Write), Out: l.Out, CW: l.Write, CR: l.Cached}, e.Timestamp,
		"total " + strconv.FormatInt(e.Payload.Info.Total.Total, 10), true
}

// agyUse reads an agy step log's replies: each one's usage (its input leaves out what came from the cache).
func agyUse(line []byte) (tokUse, time.Time, string, bool) {
	if !bytes.Contains(line, []byte(`"output_tokens"`)) {
		return tokUse{}, time.Time{}, "", false
	}
	var e agyLine
	if json.Unmarshal(line, &e) != nil {
		return tokUse{}, time.Time{}, "", false
	}
	at, err := time.Parse(time.RFC3339Nano, e.CreatedAt)
	if err != nil || e.Input+e.Output+e.CacheRead == 0 {
		return tokUse{}, time.Time{}, "", false
	}
	return tokUse{In: e.Input, Out: e.Output, CR: e.CacheRead}, at, "", true
}

// ompUse reads an omp session file's replies: each assistant message's usage.
func ompUse(line []byte) (tokUse, time.Time, string, bool) {
	if !bytes.Contains(line, usageKey) {
		return tokUse{}, time.Time{}, "", false
	}
	var e struct {
		Type      string    `json:"type"`
		Timestamp time.Time `json:"timestamp"`
		Message   struct {
			Role  string `json:"role"`
			Usage *struct {
				In  int64 `json:"input"`
				Out int64 `json:"output"`
				CR  int64 `json:"cacheRead"`
				CW  int64 `json:"cacheWrite"`
			} `json:"usage"`
		} `json:"message"`
	}
	if json.Unmarshal(line, &e) != nil || e.Type != "message" || e.Message.Role != "assistant" || e.Message.Usage == nil || e.Timestamp.IsZero() {
		return tokUse{}, time.Time{}, "", false
	}
	u := e.Message.Usage
	return tokUse{In: u.In, Out: u.Out, CW: u.CW, CR: u.CR}, e.Timestamp, "", true
}

// scanDevin counts the replies Devin's database gained since the last scan, each under its session (Devin saves a
// reply twice, one row after the other, under the same message id: counted once). true: it found some.
func (t *tokScan) scanDevin(now time.Time) bool {
	f, err := sqliteOpen(t.devin, &t.dwal)
	if err != nil {
		return false
	}
	defer f.Close()
	root, err := f.table("message_nodes")
	if err != nil || root == 0 {
		return false
	}
	found := false
	f.scan(root, t.Devin, func(r sqliteRow) bool {
		t.Devin = r.ID
		if len(r.Cols) < 6 {
			return true
		}
		sid, _ := r.Cols[1].(string)
		msg, _ := r.Cols[4].(string)
		if sid == "" || !strings.Contains(msg, `"metrics"`) {
			return true
		}
		var e struct {
			Role string `json:"role"`
			ID   string `json:"message_id"`
			Meta struct {
				Created time.Time `json:"created_at"`
				Metrics *struct {
					In    int64 `json:"input_tokens"`
					Out   int64 `json:"output_tokens"`
					Read  int64 `json:"cache_read_tokens"`
					Write int64 `json:"cache_creation_tokens"`
				} `json:"metrics"`
			} `json:"metadata"`
		}
		if json.Unmarshal([]byte(msg), &e) != nil || e.Role != "assistant" || e.Meta.Metrics == nil {
			return true
		}
		at := e.Meta.Created
		if at.IsZero() {
			s, _ := r.Cols[5].(int64)
			at = time.Unix(s, 0)
		}
		key := "Devin:" + sid
		st := t.Files[key]
		if st == nil {
			st = &tokFile{Src: "Devin", SID: sid}
			t.Files[key] = st
		}
		m := e.Meta.Metrics
		t.count(st, tokUse{In: m.In, Out: m.Out, CW: m.Write, CR: m.Read}, at, e.ID, now)
		found = true
		return true
	})
	return found
}
