// pipeline.go resolves the live deploy pipeline component (cp:pipeline, docs/pipeline.md). An agent that ships a
// change keeps a small spec file listing the stages of the ship. A stage is either a step the agent does itself,
// with its own state and times, or a GitHub reference: a commit (every workflow run for it), one run id, or a
// workflow's newest run after a time. GET /api/pipeline reads the spec and answers it resolved: each run with its
// jobs and steps and their times, read through `gh api`.
//
// GitHub is asked only while a card polls (no background loop), through a cache and an hourly budget, because the
// owner's token is shared with the live panel's PR cards, the CI page and the owner's own gh.
package main

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

// pipelineGH runs `gh api path` (a GET) and returns its output. Tests replace it.
var pipelineGH = func(apiPath string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "gh", "api", apiPath)
	cmd.Env = cleanEnv(os.Environ())
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	b, err := cmd.Output()
	if err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return nil, errors.New(trunc(msg, 200))
		}
		return nil, err
	}
	return b, nil
}

// The limits of the resolver (docs/pipeline.md, GitHub budget).
const (
	pipelineMaxSpec     = 64 << 10         // a spec file or POST body
	pipelineBudget      = 600              // GitHub calls per rolling hour
	pipelineRunEvery    = 15 * time.Second // re-read an unfinished run and its jobs at most this often
	pipelineLookupEvery = 10 * time.Second // re-list a commit's or a workflow's runs at most this often
	pipelineCacheMax    = 500              // cached runs, and separately cached lookups (least recently used go)
	pipelineSettle      = 2 * time.Minute  // a commit whose runs all ended this long ago gets no new ones
	pipelineQuiet       = 5 * time.Minute  // a listing that has found no run for this long is repeated every minute
)

// The patterns of the spec's fields, as in web/components/pipeline.json.
var (
	pipelineIDRe   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,40}$`)
	pipelineRepoRe = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
	pipelineShaRe  = regexp.MustCompile(`^[0-9a-f]{7,40}$`)
	pipelineStates = []string{"wait", "run", "done", "fail", "skip"}
	pipelineLanes  = []string{"feature", "stage", "main"}
)

// pipelineSpec is what the agent writes: the cp:pipeline block's body, or the file its src names.
type pipelineSpec struct {
	Src    string          `json:"src,omitempty"` // the block's pointer to the file; ignored when read here
	Title  string          `json:"title"`
	Stages []pipelineStage `json:"stages"`
}

// pipelineStage is one planned stage. With repo and one of sha, run or workflow it is read from GitHub;
// otherwise it is a manual stage that keeps the state and times the agent gives it.
type pipelineStage struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	Repo      string `json:"repo"`
	Sha       string `json:"sha"`
	Run       *int64 `json:"run"` // a pointer, so a run of 0 is refused rather than read as no run
	Workflow  string `json:"workflow"`
	Branch    string `json:"branch"`
	After     string `json:"after"`
	State     string `json:"state"`
	StartedAt string `json:"startedAt"`
	EndedAt   string `json:"endedAt"`
	Note      string `json:"note"`
	URL       string `json:"url"`
	Lane      string `json:"lane"` // the branch the card's graph draws the stage on; the page infers it when empty
}

// UnmarshalJSON decodes a stage strictly: the schema closes a stage's fields (a misspelt "sha" would otherwise
// leave a GitHub stage waiting for ever), while the spec's top level stays open, as in the schema.
func (st *pipelineStage) UnmarshalJSON(b []byte) error {
	type plain pipelineStage
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	return dec.Decode((*plain)(st))
}

// pipelineCard is the resolved card that GET and POST /api/pipeline answer.
type pipelineCard struct {
	Title     string             `json:"title"`
	Live      bool               `json:"live"`
	UpdatedAt string             `json:"updatedAt"`
	Error     string             `json:"error,omitempty"`
	Waiting   bool               `json:"waiting,omitempty"` // the spec file is not written yet
	Stages    []pipelineStageOut `json:"stages"`
}

// pipelineStageOut is one resolved stage.
type pipelineStageOut struct {
	ID        string           `json:"id"`
	Label     string           `json:"label"`
	State     string           `json:"state"`
	StartedAt string           `json:"startedAt"`
	EndedAt   string           `json:"endedAt"`
	Note      string           `json:"note"`
	URL       string           `json:"url"`
	Lane      string           `json:"lane,omitempty"`
	Error     string           `json:"error,omitempty"`
	Runs      []pipelineRunOut `json:"runs"`
}

// pipelineRunOut is one workflow run of a stage. The id gives the page a stable row to keep open.
type pipelineRunOut struct {
	ID        int64            `json:"id"`
	Workflow  string           `json:"workflow"`
	Name      string           `json:"name"`
	URL       string           `json:"url"`
	Event     string           `json:"event"`
	State     string           `json:"state"`
	StartedAt string           `json:"startedAt"`
	EndedAt   string           `json:"endedAt"`
	Jobs      []pipelineJobOut `json:"jobs"`
}

// pipelineJobOut is one job of a run, with the runner it ran on.
type pipelineJobOut struct {
	ID        int64             `json:"id"`
	Name      string            `json:"name"`
	State     string            `json:"state"`
	URL       string            `json:"url"`
	Runner    string            `json:"runner"`
	StartedAt string            `json:"startedAt"`
	EndedAt   string            `json:"endedAt"`
	Steps     []pipelineStepOut `json:"steps"`
}

// pipelineStepOut is one step of a job.
type pipelineStepOut struct {
	Name      string `json:"name"`
	State     string `json:"state"`
	StartedAt string `json:"startedAt"`
	EndedAt   string `json:"endedAt"`
}

// pipelineGHRun is the part of GitHub's workflow run JSON the card uses.
type pipelineGHRun struct {
	ID           int64     `json:"id"`
	Name         string    `json:"name"`
	Path         string    `json:"path"`
	HTMLURL      string    `json:"html_url"`
	Event        string    `json:"event"`
	Status       string    `json:"status"`
	Conclusion   string    `json:"conclusion"`
	CreatedAt    time.Time `json:"created_at"`
	RunStartedAt time.Time `json:"run_started_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// pipelineGHJob is the part of GitHub's job JSON the card uses.
type pipelineGHJob struct {
	ID          int64     `json:"id"`
	Name        string    `json:"name"`
	Status      string    `json:"status"`
	Conclusion  string    `json:"conclusion"`
	HTMLURL     string    `json:"html_url"`
	RunnerName  string    `json:"runner_name"`
	StartedAt   time.Time `json:"started_at"`
	CompletedAt time.Time `json:"completed_at"`
	Steps       []struct {
		Name        string    `json:"name"`
		Status      string    `json:"status"`
		Conclusion  string    `json:"conclusion"`
		StartedAt   time.Time `json:"started_at"`
		CompletedAt time.Time `json:"completed_at"`
	} `json:"steps"`
}

// pipelineRunEntry is one cached run with its jobs. A final entry (the run and every job completed when the jobs
// were read) is never read again.
type pipelineRunEntry struct {
	run           pipelineGHRun
	runAt, jobsAt time.Time
	jobs          []pipelineGHJob
	final         bool
	used          time.Time
}

// pipelineLookup is a cached answer to "which runs": a commit's runs or a workflow's run after a time (ids), or a
// workflow name or short sha resolved once (val, or err for 10 s). A settled lookup is never asked again.
type pipelineLookup struct {
	ids     []int64
	val     string
	err     error
	at      time.Time
	since   time.Time // when the listings started finding nothing
	settled bool
	used    time.Time
}

// pipelineFail is a GitHub call that failed, kept so it is not made again before its throttle allows.
type pipelineFail struct {
	err error
	at  time.Time
}

// pipelineResolver holds one server's cache and call budget.
type pipelineResolver struct {
	mu    sync.Mutex // ponytail: one lock across GitHub calls, so polls queue; per-key locks if many cards poll at once
	now   func() time.Time
	calls []time.Time // the calls of the last hour, oldest first
	runs  map[string]*pipelineRunEntry
	looks map[string]*pipelineLookup
	fails map[string]pipelineFail // by API path
}

// pipelineBudgetErr refuses a call over the hourly budget; it carries the wait until the oldest call ages out.
type pipelineBudgetErr time.Duration

func (e pipelineBudgetErr) Error() string {
	return fmt.Sprintf("GitHub budget reached, retrying in %d min", max(1, int(math.Ceil(time.Duration(e).Minutes()))))
}

func pipelineNewResolver() *pipelineResolver {
	return &pipelineResolver{now: time.Now, runs: map[string]*pipelineRunEntry{}, looks: map[string]*pipelineLookup{},
		fails: map[string]pipelineFail{}}
}

func init() { routeHooks = append(routeHooks, (*server).registerPipeline) }

// registerPipeline adds the owner routes GET /api/pipeline?path= (a spec file under the Files roots) and
// POST /api/pipeline (an inline spec). Each server has its own cache and budget.
func (s *server) registerPipeline(mux *http.ServeMux) {
	pr := pipelineNewResolver()
	mux.HandleFunc("GET /api/pipeline", s.withSession(func(w http.ResponseWriter, r *http.Request) { s.pipelineGet(w, r, pr) }))
	mux.HandleFunc("POST /api/pipeline", s.withSession(func(w http.ResponseWriter, r *http.Request) { pipelinePost(w, r, pr) }))
}

// pipelineGet answers the resolved card of the spec file named by ?path=.
func (s *server) pipelineGet(w http.ResponseWriter, r *http.Request, pr *pipelineResolver) {
	p := r.URL.Query().Get("path")
	if !strings.HasSuffix(p, ".json") {
		writeJSON(w, 400, map[string]any{"error": "path must name a .json spec file"})
		return
	}
	real, err := s.fsPath(p, true)
	var b []byte
	if err == nil {
		b, err = pipelineRead(real)
	}
	if errors.Is(err, fs.ErrNotExist) {
		if err = s.pipelineAbove(p); err == nil {
			// not written yet: the agent sends the block first, so a 404 here would be an error on every poll
			writeJSON(w, 200, pipelineCard{Live: true, Waiting: true, UpdatedAt: pipelineTime(pr.now()), Stages: []pipelineStageOut{}})
			return
		}
	}
	if err != nil {
		fsFail(w, err)
		return
	}
	pipelineAnswer(w, b, pr)
}

// pipelineRead reads a spec file, one byte past the cap so pipelineAnswer can refuse a bigger one. Only a regular
// file: a fifo named *.json (anyone can make one in /tmp) would hold the request in open(2) for ever, as fsRaw knows.
func pipelineRead(real string) ([]byte, error) {
	f, err := os.OpenFile(real, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() {
		return nil, errors.New("not a file")
	}
	return io.ReadAll(io.LimitReader(f, pipelineMaxSpec+1))
}

// pipelineAbove checks where the missing path p would be: nil when its nearest folder that exists resolves inside
// the Files roots, else that folder's error (outside the roots is a 403).
func (s *server) pipelineAbove(p string) error {
	for d := filepath.Dir(p); ; d = filepath.Dir(d) {
		_, err := s.fsPath(d, true)
		if !errors.Is(err, fs.ErrNotExist) || d == filepath.Dir(d) {
			return err
		}
	}
}

// pipelinePost answers the resolved card of the spec in the request body.
func pipelinePost(w http.ResponseWriter, r *http.Request, pr *pipelineResolver) {
	b, err := io.ReadAll(io.LimitReader(r.Body, pipelineMaxSpec+1))
	if err != nil {
		writeJSON(w, 400, map[string]any{"error": err.Error()})
		return
	}
	pipelineAnswer(w, b, pr)
}

// pipelineAnswer parses and checks spec b, then resolves it. A bad spec is a 400 whose message names the field.
func pipelineAnswer(w http.ResponseWriter, b []byte, pr *pipelineResolver) {
	if len(b) > pipelineMaxSpec {
		writeJSON(w, 413, map[string]any{"error": "the spec is over 64 KB"})
		return
	}
	sp, err := pipelineParse(b)
	if err != nil {
		writeJSON(w, 400, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, 200, pr.resolve(sp))
}

// pipelineParse decodes a spec (a stage strictly, see UnmarshalJSON) and checks it.
func pipelineParse(b []byte) (*pipelineSpec, error) {
	var sp pipelineSpec
	if err := json.Unmarshal(b, &sp); err != nil {
		var se *json.SyntaxError
		if errors.As(err, &se) {
			return nil, fmt.Errorf("the spec is not valid JSON: %v (at byte %d)", err, se.Offset)
		}
		return nil, fmt.Errorf("the spec is not valid: %v", err)
	}
	return &sp, pipelineCheck(&sp)
}

// pipelineCheck applies the schema's limits and patterns, so nothing unchecked reaches a gh argument.
func pipelineCheck(sp *pipelineSpec) error {
	if utf8.RuneCountInString(sp.Title) > 160 {
		return errors.New("title: longer than 160 characters")
	}
	if len(sp.Stages) < 1 || len(sp.Stages) > 30 {
		return errors.New("stages: give 1 to 30 stages")
	}
	long := func(s string, n int) bool { return utf8.RuneCountInString(s) > n }
	isTime := func(s string) bool {
		_, err := pipelineParseTime(s)
		return err == nil
	}
	dots := func(seg string) bool { return seg == "." || seg == ".." } // a path step, not a name: repos/../.. leaves the repo
	ids := map[string]bool{}
	for i, st := range sp.Stages {
		bad := func(field, msg string) error { return fmt.Errorf("stages[%d].%s: %s", i, field, msg) }
		refs := 0
		for _, set := range []bool{st.Sha != "", st.Run != nil, st.Workflow != ""} {
			if set {
				refs++
			}
		}
		switch {
		case st.Label == "" || long(st.Label, 80):
			return bad("label", "give 1 to 80 characters")
		case st.ID != "" && !pipelineIDRe.MatchString(st.ID):
			return bad("id", "lower-case letters, digits and dashes, starting with a letter or digit")
		case st.Repo != "" && (!pipelineRepoRe.MatchString(st.Repo) || slices.ContainsFunc(strings.Split(st.Repo, "/"), dots)):
			return bad("repo", "must look like owner/name")
		case st.ID != "" && ids[st.ID]:
			return bad("id", fmt.Sprintf("%q names an earlier stage too", st.ID))
		case st.Sha != "" && !pipelineShaRe.MatchString(st.Sha):
			return bad("sha", "must be a commit sha: 7 to 40 lower-case hex characters")
		case st.Run != nil && *st.Run < 1:
			return bad("run", "must be a run id, 1 or more")
		case long(st.Workflow, 120):
			return bad("workflow", "longer than 120 characters")
		case long(st.Branch, 200):
			return bad("branch", "longer than 200 characters")
		case long(st.Note, 300):
			return bad("note", "longer than 300 characters")
		case refs > 1:
			return bad("sha", "give one of sha, run or workflow")
		case refs == 1 && st.Repo == "":
			return bad("repo", "sha, run and workflow need repo")
		case !isTime(st.After) || !isTime(st.StartedAt) || !isTime(st.EndedAt):
			return bad("after", "after, startedAt and endedAt must be ISO 8601 times, like 2026-01-02T15:04:05Z (UTC when no zone is given)")
		case st.State != "" && !slices.Contains(pipelineStates, st.State):
			return bad("state", "must be one of wait, run, done, fail, skip")
		case st.URL != "" && !strings.HasPrefix(st.URL, "https://"):
			return bad("url", "must start with https://")
		case st.Lane != "" && !slices.Contains(pipelineLanes, st.Lane):
			return bad("lane", "must be one of feature, stage, main")
		}
		ids[st.ID] = true
	}
	return nil
}

// pipelineParseTime reads an ISO 8601 time: RFC 3339, or a time with no zone (as Python's utcnow().isoformat()
// writes it), read as UTC. "" is the zero time.
func pipelineParseTime(s string) (time.Time, error) {
	if s == "" {
		return time.Time{}, nil
	}
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		t, err = time.Parse("2006-01-02T15:04:05", s) // fractional seconds are accepted too
	}
	return t, err
}

// resolve answers the card for sp. A GitHub error marks only its own stage; over the budget, every stage is
// served from the cache and the card carries the budget message.
func (r *pipelineResolver) resolve(sp *pipelineSpec) pipelineCard {
	r.mu.Lock()
	defer r.mu.Unlock()
	card := pipelineCard{Title: sp.Title, UpdatedAt: pipelineTime(r.now()), Stages: []pipelineStageOut{}}
	for i, st := range sp.Stages {
		out, err := r.stage(st)
		out.ID = cmp.Or(out.ID, "_"+strconv.Itoa(i+1)) // "_" is outside the id pattern, so it never meets a given id
		var budget pipelineBudgetErr
		if errors.As(err, &budget) {
			card.Error = budget.Error()
		} else if err != nil {
			out.Error = err.Error()
		}
		card.Live = card.Live || out.State == "wait" || out.State == "run"
		card.Stages = append(card.Stages, out)
	}
	return card
}

// stage resolves one stage. A GitHub stage takes its state and times from its runs; until a run is found it keeps
// the state the agent gave it (wait by default), so a commit that starts no workflow can be marked skip or done.
func (r *pipelineResolver) stage(st pipelineStage) (pipelineStageOut, error) {
	started, _ := pipelineParseTime(st.StartedAt) // checked by pipelineCheck; answered in UTC like GitHub's times
	ended, _ := pipelineParseTime(st.EndedAt)
	out := pipelineStageOut{ID: st.ID, Label: st.Label, State: cmp.Or(st.State, "wait"), StartedAt: pipelineTime(started),
		EndedAt: pipelineTime(ended), Note: st.Note, URL: st.URL, Lane: st.Lane, Runs: []pipelineRunOut{}}
	if st.Repo == "" || (st.Sha == "" && st.Run == nil && st.Workflow == "") {
		return out, nil
	}
	var entries []*pipelineRunEntry
	var err error
	if st.Run != nil {
		var e *pipelineRunEntry
		if e, err = r.run(st.Repo, *st.Run, true); e != nil {
			entries = []*pipelineRunEntry{e}
		}
	} else {
		entries, err = r.lookup(st)
	}
	for _, e := range entries {
		out.Runs = append(out.Runs, pipelineRunView(e))
	}
	if len(out.Runs) > 0 {
		pipelineRollup(&out)
	}
	return out, err
}

// pipelineRollup sets a GitHub stage's state and times from its runs: fail if any run failed or was cancelled,
// run if any is queued or running, skip if all were skipped, else done.
func pipelineRollup(out *pipelineStageOut) {
	fail, busy, done := false, false, false
	out.StartedAt, out.EndedAt = "", ""
	for _, run := range out.Runs {
		switch run.State {
		case "fail":
			fail = true
		case "wait", "run":
			busy = true
		case "done":
			done = true
		}
		if run.StartedAt != "" && (out.StartedAt == "" || run.StartedAt < out.StartedAt) {
			out.StartedAt = run.StartedAt // RFC 3339 in UTC sorts as text
		}
		out.EndedAt = max(out.EndedAt, run.EndedAt)
	}
	switch {
	case fail:
		out.State = "fail"
	case busy:
		out.State = "run"
	case done:
		out.State = "done"
	default:
		out.State = "skip"
	}
	if busy {
		out.EndedAt = ""
	}
}

// pipelineState maps GitHub's status and conclusion to the card's states.
func pipelineState(status, conclusion string) string {
	switch status {
	case "completed":
		switch conclusion {
		case "success":
			return "done"
		case "skipped", "neutral", "stale":
			return "skip"
		}
		return "fail" // failure, cancelled, timed_out, startup_failure, action_required
	case "in_progress":
		return "run"
	}
	return "wait" // queued, waiting, pending, requested
}

// pipelineTime formats t as RFC 3339 in UTC, or "" for no time.
func pipelineTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

// pipelineRunView turns a cached run into its card row. A finished run ends when its last job did.
func pipelineRunView(e *pipelineRunEntry) pipelineRunOut {
	run := e.run
	out := pipelineRunOut{ID: run.ID, Workflow: path.Base(run.Path), Name: run.Name, URL: run.HTMLURL, Event: run.Event,
		State: pipelineState(run.Status, run.Conclusion), StartedAt: pipelineTime(cmp.Or(run.RunStartedAt, run.CreatedAt)),
		Jobs: []pipelineJobOut{}}
	var end time.Time
	for _, j := range e.jobs {
		job := pipelineJobOut{ID: j.ID, Name: j.Name, State: pipelineState(j.Status, j.Conclusion), URL: j.HTMLURL,
			Runner: j.RunnerName, StartedAt: pipelineTime(j.StartedAt), EndedAt: pipelineTime(j.CompletedAt), Steps: []pipelineStepOut{}}
		if j.Status == "queued" || j.Status == "waiting" {
			job.StartedAt = "" // GitHub stamps a queued job's start with its creation
		}
		for _, s := range j.Steps {
			job.Steps = append(job.Steps, pipelineStepOut{Name: s.Name, State: pipelineState(s.Status, s.Conclusion),
				StartedAt: pipelineTime(s.StartedAt), EndedAt: pipelineTime(s.CompletedAt)})
		}
		if j.CompletedAt.After(end) {
			end = j.CompletedAt
		}
		out.Jobs = append(out.Jobs, job)
	}
	if run.Status == "completed" {
		out.EndedAt = pipelineTime(cmp.Or(end, run.UpdatedAt))
	}
	return out
}

// call makes one GitHub call within the budget and decodes its JSON into v. A call that failed answers its error
// again until every (the throttle of what it reads) has passed, so a stage that keeps failing (a mistyped workflow,
// a sha not pushed yet, an expired gh login) costs no more calls than one that works.
func (r *pipelineResolver) call(apiPath string, every time.Duration, v any) error {
	now := r.now()
	if f, ok := r.fails[apiPath]; ok && now.Sub(f.at) < every {
		return f.err
	}
	delete(r.fails, apiPath)
	i := 0
	for i < len(r.calls) && now.Sub(r.calls[i]) >= time.Hour {
		i++
	}
	r.calls = r.calls[i:]
	if len(r.calls) >= pipelineBudget {
		return pipelineBudgetErr(r.calls[0].Add(time.Hour).Sub(now))
	}
	r.calls = append(r.calls, now)
	b, err := pipelineGH(apiPath)
	if err == nil {
		err = json.Unmarshal(b, v)
	}
	if err != nil {
		r.fails[apiPath] = pipelineFail{err, now}
		pipelineEvict(r.fails, func(f pipelineFail) time.Time { return f.at })
	}
	return err
}

// run returns the cached run id of repo, reading what is missing or stale: the run itself when it is not cached
// (a lookup's settled run can be dropped from the cache before the lookup is), or stale with reread set (a run
// named by id; a lookup's runs are refreshed by the lookup's own listing), and its jobs. An unfinished run is
// read at most every 15 s. It returns nil only when the run could not be read.
func (r *pipelineResolver) run(repo string, id int64, reread bool) (*pipelineRunEntry, error) {
	key := repo + "#" + strconv.FormatInt(id, 10)
	now := r.now()
	e := r.runs[key]
	if e != nil {
		e.used = now
		if e.final {
			return e, nil
		}
	}
	if e == nil || (reread && now.Sub(e.runAt) >= pipelineRunEvery) {
		var run pipelineGHRun
		if err := r.call("repos/"+repo+"/actions/runs/"+strconv.FormatInt(id, 10), pipelineRunEvery, &run); err != nil {
			return e, err
		}
		e = r.put(repo, run)
	}
	done := e.run.Status == "completed"
	if e.jobsAt.IsZero() || (done && e.jobsAt.Before(e.runAt)) || now.Sub(e.jobsAt) >= pipelineRunEvery {
		var res struct {
			Jobs []pipelineGHJob `json:"jobs"`
		}
		if err := r.call("repos/"+repo+"/actions/runs/"+strconv.FormatInt(id, 10)+"/jobs?per_page=100", pipelineRunEvery, &res); err != nil {
			return e, err
		}
		e.jobs, e.jobsAt = res.Jobs, now
		e.final = done && !slices.ContainsFunc(res.Jobs, func(j pipelineGHJob) bool { return j.Status != "completed" })
	}
	return e, nil
}

// put stores a run read from GitHub. A final entry stays as it is unless the run is running again (a re-run).
func (r *pipelineResolver) put(repo string, run pipelineGHRun) *pipelineRunEntry {
	key := repo + "#" + strconv.FormatInt(run.ID, 10)
	now := r.now()
	e := r.runs[key]
	if e == nil {
		e = &pipelineRunEntry{used: now}
		r.runs[key] = e
		pipelineEvict(r.runs, func(e *pipelineRunEntry) time.Time { return e.used })
	}
	e.used = now
	if e.final && run.Status == "completed" {
		return e
	}
	e.run, e.runAt, e.final = run, now, false
	return e
}

// lookup finds the runs of a sha or workflow stage and returns them, oldest first, with their jobs. The listing
// is repeated at most every 10 s until it settles: a workflow's run once it finished, a commit's runs once all of
// them finished two minutes before the listing (a workflow chained on another one's completion starts seconds
// after it, under the same commit). A listing that finds nothing is repeated every minute once it has found
// nothing for five, and never again once the agent marked the stage skip or done (a commit that starts no
// workflow, or a push GitHub never saw).
func (r *pipelineResolver) lookup(st pipelineStage) ([]*pipelineRunEntry, error) {
	key := strings.Join([]string{st.Repo, st.Sha, st.Workflow, st.Branch, st.After}, "\x00")
	now := r.now()
	l := r.looks[key]
	every, since := pipelineLookupEvery, now
	if l != nil && len(l.ids) == 0 {
		since = l.since
		if now.Sub(since) >= pipelineQuiet {
			every = time.Minute
		}
	}
	var err error
	if l == nil || (!l.settled && now.Sub(l.at) >= every) {
		var runs []pipelineGHRun
		if runs, err = r.list(st); err == nil {
			slices.SortFunc(runs, func(a, b pipelineGHRun) int { // oldest first, as the card shows them
				return cmp.Or(a.CreatedAt.Compare(b.CreatedAt), cmp.Compare(a.ID, b.ID))
			})
			l = &pipelineLookup{at: now, since: since, used: now, settled: len(runs) > 0 || st.State == "skip" || st.State == "done"}
			var last time.Time
			for _, run := range runs {
				r.put(st.Repo, run)
				l.ids = append(l.ids, run.ID)
				l.settled = l.settled && run.Status == "completed"
				if run.UpdatedAt.After(last) {
					last = run.UpdatedAt // when it finished
				}
			}
			if st.Sha != "" && now.Sub(last) < pipelineSettle {
				l.settled = false
			}
			r.looks[key] = l
			pipelineEvict(r.looks, func(l *pipelineLookup) time.Time { return l.used })
		}
	}
	if l == nil {
		return nil, err
	}
	l.used = now
	var out []*pipelineRunEntry
	for _, id := range l.ids {
		e, rerr := r.run(st.Repo, id, false)
		if e != nil {
			out = append(out, e)
		}
		err = cmp.Or(err, rerr)
	}
	return out, err
}

// list asks GitHub for a stage's runs: every run of the commit (on branch, created at or after after, when given),
// or the newest run of the workflow created at or after after.
func (r *pipelineResolver) list(st pipelineStage) ([]pipelineGHRun, error) {
	after, _ := pipelineParseTime(st.After) // checked by pipelineCheck; zero when not given
	branch := ""
	if st.Branch != "" {
		branch = "&branch=" + url.QueryEscape(st.Branch)
	}
	var res struct {
		Runs []pipelineGHRun `json:"workflow_runs"`
	}
	if st.Sha != "" {
		sha, err := r.fullSha(st.Repo, st.Sha)
		if err != nil {
			return nil, err
		}
		if err := r.call("repos/"+st.Repo+"/actions/runs?head_sha="+sha+"&per_page=50"+branch, pipelineLookupEvery, &res); err != nil {
			return nil, err
		}
		return slices.DeleteFunc(res.Runs, func(run pipelineGHRun) bool { return run.CreatedAt.Before(after) }), nil
	}
	wf, err := r.workflowFile(st.Repo, st.Workflow)
	if err != nil {
		return nil, err
	}
	if err := r.call("repos/"+st.Repo+"/actions/workflows/"+url.PathEscape(wf)+"/runs?per_page=10"+branch, pipelineLookupEvery, &res); err != nil {
		return nil, err
	}
	var newest []pipelineGHRun
	for _, run := range res.Runs {
		if !run.CreatedAt.Before(after) && (newest == nil || run.CreatedAt.After(newest[0].CreatedAt)) {
			newest = []pipelineGHRun{run}
		}
	}
	return newest, nil
}

// fullSha expands a short sha through GitHub once: the runs listing only matches a full one.
func (r *pipelineResolver) fullSha(repo, sha string) (string, error) {
	if len(sha) == 40 {
		return sha, nil
	}
	return r.once("commit\x00"+repo+"\x00"+sha, func() (string, error) {
		var c struct {
			SHA string `json:"sha"`
		}
		err := r.call("repos/"+repo+"/commits/"+sha, pipelineLookupEvery, &c)
		if err == nil && !pipelineShaRe.MatchString(c.SHA) {
			err = fmt.Errorf("no commit %s in %s", sha, repo)
		}
		return c.SHA, err
	})
}

// workflowFile is the API's name for a workflow: a file name or id as given, a workflow's display name through
// the repo's workflow list (read once).
func (r *pipelineResolver) workflowFile(repo, wf string) (string, error) {
	if strings.HasSuffix(wf, ".yml") || strings.HasSuffix(wf, ".yaml") || strings.Trim(wf, "0123456789") == "" {
		return wf, nil
	}
	return r.once("workflow\x00"+repo+"\x00"+wf, func() (string, error) {
		var res struct {
			Workflows []struct {
				Name string `json:"name"`
				Path string `json:"path"`
			} `json:"workflows"`
		}
		if err := r.call("repos/"+repo+"/actions/workflows?per_page=100", pipelineLookupEvery, &res); err != nil {
			return "", err
		}
		for _, w := range res.Workflows {
			if w.Name == wf {
				return path.Base(w.Path), nil
			}
		}
		return "", fmt.Errorf("no workflow named %q in %s", wf, repo)
	})
}

// once caches the value read answers for key, for good, and an error for 10 s (a workflow name that is not in the
// repo yet is asked again, but no more often than a listing).
func (r *pipelineResolver) once(key string, read func() (string, error)) (string, error) {
	now := r.now()
	if l := r.looks[key]; l != nil && (l.err == nil || now.Sub(l.at) < pipelineLookupEvery) {
		l.used = now
		return l.val, l.err
	}
	v, err := read()
	r.looks[key] = &pipelineLookup{val: v, err: err, at: now, settled: err == nil, used: now}
	pipelineEvict(r.looks, func(l *pipelineLookup) time.Time { return l.used })
	return v, err
}

// pipelineEvict drops the least recently used entries of m beyond pipelineCacheMax.
func pipelineEvict[T any](m map[string]T, used func(T) time.Time) {
	for len(m) > pipelineCacheMax {
		oldest, at := "", time.Time{}
		for k, v := range m {
			if t := used(v); oldest == "" || t.Before(at) {
				oldest, at = k, t
			}
		}
		delete(m, oldest)
	}
}
