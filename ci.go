package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The CI page. Its settings file (-ci-config, see docs/ci.md) names the GitHub repos whose self-hosted runners it
// shows, how to group those runners into fleets, the AWS accounts the runner hosts live in and whose failed runs
// raise a note. GitHub says what the runners do (ci_remote.go, ci_progress.go); AWS says how their hosts are
// (ci_aws.go). Both are asked in the background, only while someone is looking, and the page is built from what
// they said last.

// Job is one finished CI job: a job of a completed GitHub Actions run.
type Job struct {
	Runner string   `json:"runner"`
	Name   string   `json:"name"`
	Result string   `json:"result"` // Succeeded, Failed, Canceled
	Start  int64    `json:"start"`
	End    int64    `json:"end"`
	ID     int64    `json:"id,omitempty"` // GitHub's job id: the link to its log
	Meta   *JobMeta `json:"meta,omitempty"`
}

// JobMeta is the GitHub context of a job: its run's repo, branch or pull request, workflow and who started it.
type JobMeta struct {
	Repo     string `json:"repo,omitempty"`
	PR       int    `json:"pr,omitempty"`
	Branch   string `json:"branch,omitempty"`
	Base     string `json:"base,omitempty"`
	Workflow string `json:"workflow,omitempty"`
	Event    string `json:"event,omitempty"`
	RunID    string `json:"runId,omitempty"`
	Actor    string `json:"actor,omitempty"`
	Trigger  string `json:"trigger,omitempty"` // who triggered this attempt (a re-run's), when GitHub says
	Title    string `json:"title,omitempty"`   // the run's title: a PR's title, or the commit message
}

// Runner is one self-hosted runner as GitHub reports it, with the job it is on.
type Runner struct {
	Name     string         `json:"name"`
	Repo     string         `json:"repo"`  // runners are registered per repo
	Fleet    string         `json:"fleet"` // the label of the first fleet whose pattern matches the name, else "Other"
	State    string         `json:"state"` // busy, idle, offline; stale when GitHub has not answered for its repo in ciStaleAfter
	Seen     int64          `json:"seen"`  // when GitHub last listed it
	Job      string         `json:"job,omitempty"`
	JobID    int64          `json:"jobId,omitempty"`
	Since    int64          `json:"since,omitempty"`
	Meta     *JobMeta       `json:"meta,omitempty"`
	Progress *CIJobProgress `json:"progress,omitempty"`
}

// CIFleet counts one fleet's runners by state.
type CIFleet struct {
	Label   string `json:"label"`
	Busy    int    `json:"busy"`
	Idle    int    `json:"idle"`
	Offline int    `json:"offline"`
	Stale   int    `json:"stale,omitempty"` // runners whose state is not known any more (see Runner.State)
}

// CIQueued is a job waiting for a runner: the labels it asks for and since when it waits.
type CIQueued struct {
	Job    string   `json:"job"`
	ID     int64    `json:"id,omitempty"`
	Labels []string `json:"labels"`
	Since  int64    `json:"since"`
	Meta   *JobMeta `json:"meta,omitempty"`
}

// Totals summarises a set of jobs: how many, how many failed, minutes used and the success rate.
type Totals struct {
	Jobs    int     `json:"jobs"`
	Failed  int     `json:"failed"`
	Minutes float64 `json:"minutes"`
	Success float64 `json:"success"` // % of Succeeded among Succeeded+Failed
	other   int     // Canceled: counted in Jobs, excluded from Success
}

// NameStat summarises the jobs of one name: count, success rate and average duration.
type NameStat struct {
	Name    string  `json:"name"`
	Count   int     `json:"count"`
	Success float64 `json:"success"`
	AvgSec  float64 `json:"avgSec"`
}

// WorkflowStat groups job types under their workflow (CI, Nightly, …).
type WorkflowStat struct {
	Name    string     `json:"name"`
	Count   int        `json:"count"`
	Success float64    `json:"success"`
	Jobs    []NameStat `json:"jobs"`
}

// CI is the whole CI view: the AWS accounts, the runner fleets, the queue, recent jobs and totals.
type CI struct {
	Configured  bool           `json:"configured"`
	Config      string         `json:"config,omitempty"` // the settings file it reads ("": none, see newCITracker)
	Accounts    []CIAccount    `json:"accounts"`
	Fleets      []CIFleet      `json:"fleets"`
	Runners     []Runner       `json:"runners"`
	Queue       []CIQueued     `json:"queue"`
	Day         Totals         `json:"day"`
	Week        Totals         `json:"week"`
	All         Totals         `json:"all"`                  // every finished job the panel keeps (the week, and each repo's last runs)
	TotalsFrom  int64          `json:"totalsFrom,omitempty"` // while the week is being filled in: from when the totals are whole
	ByWorkflow  []WorkflowStat `json:"byWorkflow"`
	Recent      []Job          `json:"recent"` // the newest 30 finished jobs of each repo, newest first
	Notify      []Job          `json:"-"`      // the jobs of runs notify.actors started that ended since the panel started: the only ones notes.go announces
	FailedDay   int            `json:"failedDay"`
	GHCallsHour int            `json:"ghCallsHour"` // GitHub calls that cost quota in the last hour (ciGHBudget caps it)
	GHAt        int64          `json:"ghAt,omitempty"`
	Err         string         `json:"err,omitempty"`
}

// ciSettings is the settings file: the repos to ask GitHub about, the fleets, the AWS accounts and who gets notes.
type ciSettings struct {
	Repos  []string       `json:"repos"`
	Fleets []ciFleetCfg   `json:"fleets"`
	AWS    []ciAWSAccount `json:"aws"`
	Notify struct {
		Actors []string `json:"actors"` // GitHub logins whose failed runs raise a note; none by default
	} `json:"notify"`
}

// ciFleetCfg groups the runners whose name matches Match under Label.
type ciFleetCfg struct {
	Label string `json:"label"`
	Match string `json:"match"`
	re    *regexp.Regexp
}

// ciTracker keeps the CI page's state: the settings, and what GitHub and AWS said last.
type ciTracker struct {
	path  string       // the settings file; "" reads none
	spawn func(func()) // starts a background fetch (go f()); tests run it inline
	start time.Time    // when the panel started: jobs that ended before are history, never news (see CI.Notify)

	mu     sync.Mutex
	stamp  [2]int64 // the settings file's mtime and size as last read
	set    *ciSettings
	setErr string
	gh     ciGitHub
	aws    map[string]*ciAWSState
}

// ciDefaultConfig is where the settings file lives unless -ci-config says otherwise.
func ciDefaultConfig(home string) string { return filepath.Join(home, ".config/control-panel/ci.json") }

// newCITracker makes the CI tracker for the panel's settings: the -ci-config file, else the default one. A test
// panel (-insecure-no-access) never reads the default on its own, so it never asks GitHub or AWS unless -ci-config
// names a file (the default path too).
func newCITracker(cfg config) *ciTracker {
	path := cfg.ciCfg
	if path == "" && !cfg.insecure {
		path = ciDefaultConfig(cfg.home)
	}
	return &ciTracker{path: path, spawn: func(f func()) { go f() }, start: time.Now(), aws: map[string]*ciAWSState{}}
}

// poll re-reads the settings when they changed, starts whatever background fetches are due and returns the CI
// view as of now. connected says whether a browser has the panel open: GitHub and AWS are asked only then (and
// GitHub, rarely, when notify names someone).
func (c *ciTracker) poll(now time.Time, connected bool) CI {
	for _, f := range c.kick(now, connected) {
		c.spawn(f)
	}
	return c.view(now)
}

// kick decides which fetches are due and returns them, to be started outside the lock.
func (c *ciTracker) kick(now time.Time, connected bool) []func() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.reloadLocked()
	if c.set == nil {
		return nil
	}
	var fs []func()
	if f := c.kickGitHubLocked(now, connected); f != nil {
		fs = append(fs, f)
	}
	if connected {
		fs = append(fs, c.kickAWSLocked(now)...)
	}
	return fs
}

// reloadLocked reads the settings file when its mtime or size changed. A missing file means "not configured",
// which is not an error; a file that does not parse is.
func (c *ciTracker) reloadLocked() {
	fi, err := os.Stat(c.path)
	if c.path == "" || errors.Is(err, os.ErrNotExist) {
		c.set, c.setErr, c.stamp = nil, "", [2]int64{}
		return
	}
	if err != nil {
		c.set, c.setErr, c.stamp = nil, err.Error(), [2]int64{}
		return
	}
	stamp := [2]int64{fi.ModTime().UnixNano(), fi.Size()}
	if stamp == c.stamp {
		return
	}
	c.stamp = stamp
	set, err := readCISettings(c.path)
	if err != nil {
		c.set, c.setErr = nil, "CI settings "+tilde(c.path)+": "+err.Error()
		return
	}
	c.set, c.setErr = set, ""
	c.gh.liveAt, c.gh.doneAt = time.Time{}, time.Time{} // new settings: ask again at once
	for _, st := range c.aws {
		st.at = time.Time{}
	}
}

// ciProfileRe and ciRegionRe are what an aws CLI profile name and a region look like.
var (
	ciProfileRe = regexp.MustCompile(`^[A-Za-z0-9_.+-]{1,64}$`)
	ciRegionRe  = regexp.MustCompile(`^[a-z]{2}(-[a-z]+)+-[0-9]{1,2}$`)
)

// readCISettings reads and checks the settings file.
func readCISettings(path string) (*ciSettings, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var s ciSettings
	if err := json.Unmarshal(b, &s); err != nil {
		return nil, err
	}
	for _, r := range s.Repos {
		if !repoRe.MatchString(r) {
			return nil, fmt.Errorf("repo %q is not owner/name", r)
		}
	}
	for i := range s.Fleets {
		if s.Fleets[i].re, err = regexp.Compile(s.Fleets[i].Match); err != nil {
			return nil, fmt.Errorf("fleet %q: %v", s.Fleets[i].Label, err)
		}
	}
	for _, a := range s.AWS {
		if !ciProfileRe.MatchString(a.Profile) || !ciRegionRe.MatchString(a.Region) {
			return nil, fmt.Errorf("aws %q: profile %q or region %q is not valid", a.Label, a.Profile, a.Region)
		}
	}
	return &s, nil
}

// view builds the CI page from what GitHub and AWS said last.
func (c *ciTracker) view(now time.Time) CI {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := CI{Configured: c.set != nil, Config: c.path, Err: c.setErr}
	if c.set == nil {
		return out
	}
	c.viewGitHubLocked(now, &out)
	c.viewAWSLocked(now, &out)
	return out
}

// fleetOf is the label of the first fleet whose pattern matches a runner's name, else "Other".
func (s *ciSettings) fleetOf(name string) string {
	for _, f := range s.Fleets {
		if f.re.MatchString(name) {
			return f.Label
		}
	}
	return "Other"
}

// ciTotals fills the per-period totals and the per-workflow stats (the week's) from the finished jobs kept.
func ciTotals(out *CI, all []Job, now time.Time) {
	dayCut, weekCut := now.Add(-24*time.Hour).Unix(), now.Add(-7*24*time.Hour).Unix()
	type agg struct {
		n, ok, bad int
		sec        float64
	}
	byName := map[[2]string]*agg{} // workflow, job name
	wf := map[string]*agg{}
	for _, j := range all {
		if j.Start >= dayCut {
			addJob(&out.Day, j)
		}
		if j.Start >= weekCut {
			addJob(&out.Week, j)
		}
		addJob(&out.All, j)
		if j.Start < weekCut {
			continue
		}
		w := "Other"
		if j.Meta != nil && j.Meta.Workflow != "" {
			w = j.Meta.Workflow
		}
		for _, a := range []*agg{getAgg(byName, [2]string{w, j.Name}), getAgg(wf, w)} {
			a.n++
			a.sec += float64(j.End - j.Start)
			switch j.Result {
			case "Succeeded":
				a.ok++
			case "Failed":
				a.bad++
			}
		}
	}
	for _, t := range []*Totals{&out.Day, &out.Week, &out.All} {
		t.Success = pct(t.Jobs-t.Failed-t.other, t.Jobs-t.other)
	}
	out.FailedDay = out.Day.Failed
	for w, a := range wf {
		ws := WorkflowStat{Name: w, Count: a.n, Success: pct(a.ok, a.ok+a.bad)}
		for k, j := range byName {
			if k[0] == w {
				ws.Jobs = append(ws.Jobs, NameStat{Name: k[1], Count: j.n, Success: pct(j.ok, j.ok+j.bad), AvgSec: j.sec / float64(j.n)})
			}
		}
		sort.Slice(ws.Jobs, func(i, j int) bool {
			a, b := ws.Jobs[i], ws.Jobs[j]
			return a.Count > b.Count || (a.Count == b.Count && a.Name < b.Name)
		})
		out.ByWorkflow = append(out.ByWorkflow, ws)
	}
	sort.Slice(out.ByWorkflow, func(i, j int) bool { // named workflows first, "Other" last
		a, b := out.ByWorkflow[i], out.ByWorkflow[j]
		if (a.Name == "Other") != (b.Name == "Other") {
			return b.Name == "Other"
		}
		return a.Count > b.Count || (a.Count == b.Count && a.Name < b.Name)
	})
}

// getAgg returns m[k], allocating a zero value on first use.
func getAgg[K comparable, V any](m map[K]*V, k K) *V {
	if m[k] == nil {
		m[k] = new(V)
	}
	return m[k]
}

// addJob counts j in t.
func addJob(t *Totals, j Job) {
	t.Jobs++
	t.Minutes += float64(j.End-j.Start) / 60
	switch j.Result {
	case "Failed":
		t.Failed++
	case "Succeeded":
	default:
		t.other++
	}
}

// pct is a as a percentage of b, 0 when b is 0 or less.
func pct(a, b int) float64 {
	if b <= 0 {
		return 0
	}
	return float64(a) / float64(b) * 100
}

// ciNameNumRe splits a runner name into its stem and trailing number.
var ciNameNumRe = regexp.MustCompile(`^(.*?)(\d+)$`)

// ciNameLess orders runner names by stem, then by their trailing number (be-2 before be-10).
func ciNameLess(a, b string) bool {
	ma, mb := ciNameNumRe.FindStringSubmatch(a), ciNameNumRe.FindStringSubmatch(b)
	if ma == nil || mb == nil || ma[1] != mb[1] {
		return a < b
	}
	na, _ := strconv.Atoi(ma[2])
	nb, _ := strconv.Atoi(mb[2])
	return na < nb
}

// prRef names a pull request: repo is owner/name, pr its number.
type prRef struct {
	repo string
	pr   int
}

// repoRe is what an owner/repo name looks like; anything else is never passed to gh.
var repoRe = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)

// ciLower returns the lowercased logins as a set.
func ciLower(logins []string) map[string]bool {
	m := map[string]bool{}
	for _, l := range logins {
		if l = strings.ToLower(strings.TrimSpace(l)); l != "" {
			m[l] = true
		}
	}
	return m
}
