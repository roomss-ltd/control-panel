package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// What GitHub says about the runners of the configured repos, asked through gh in the background:
//   - live, every minute: each repo's runners (online, busy) and the jobs of its in-progress and queued runs, which
//     give a busy runner's job and steps and the queue's waits;
//   - finished, every 2 minutes: the newest 100 completed runs of each repo, whose jobs are fetched once per run
//     and kept (they never change); and, while a browser is connected, the week behind them, filled in a few runs a
//     round (ghFill), the last 24 hours of every repo first, so the totals cover the window they name.
//
// Only while a browser is connected; with none, only if notify names someone, every 5 and 10 minutes. Lists go
// out with the ETag of their last answer, and a 304 (which costs no quota) reuses it. Every other call counts
// against a budget of ciGHBudget per rolling hour, because the token's 5,000 calls an hour are shared with the
// rest of the panel and the owner's own gh.

// ciGHBudget is the most GitHub calls that cost quota the CI page makes in any hour.
const ciGHBudget = 1200

// ciFillBudget is where the backfill stops for the hour: the rest of ciGHBudget stays for the live lists.
const ciFillBudget = ciGHBudget * 3 / 4

// ciFillRound is the most runs whose jobs one round fetches for the backfill, so a round stays short and the live
// lists stay fresh.
const ciFillRound = 40

// ciWeek is the longest window the totals cover, and how far back the backfill goes.
const ciWeek = 7 * 24 * time.Hour

// ciPerPage is how many runs a list asks GitHub for (its most).
const ciPerPage = 100

// ciStaleAfter is how old a repo's live lists may get (three missed rounds) before its runners show as stale: a
// failing gh or the budget would otherwise leave old busy runners on the page and in the ciBusy badge.
const ciStaleAfter = 3 * time.Minute

// ciMaxRuns is where the backfill stops filling in: the finished runs a week of these repos holds, with room to
// spare. Runs past the week go anyway (pruneRunsLocked).
const ciMaxRuns = 20000

// ciRecentRuns is how many of a repo's newest runs are kept past the week, so a quiet repo keeps its last jobs in
// Recent.
const ciRecentRuns = 30

// errCIBudget is returned instead of a call once the budget is used up.
var errCIBudget = errors.New("GitHub budget reached: " + strconv.Itoa(ciGHBudget) + " calls in the last hour; the page catches up as they age out")

// ciGHAnswer is one answer from GitHub: its body and ETag, or that the ETag sent still holds (304).
type ciGHAnswer struct {
	NotModified bool
	ETag        string
	Body        []byte
}

// ciGH runs `gh api -i <path>` with If-None-Match: etag when one is given. Tests replace it.
var ciGH = func(path, etag string) (ciGHAnswer, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	args := []string{"api", "-i", path}
	if etag != "" {
		args = append(args, "-H", "If-None-Match: "+etag)
	}
	cmd := exec.CommandContext(ctx, "gh", args...)
	cmd.Env = cleanEnv(os.Environ())
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	status, a, perr := ciParseGH(out)
	switch {
	case perr == nil && status == 304: // gh exits 1 on a 304
		return ciGHAnswer{NotModified: true}, nil
	case err != nil:
		if s := strings.TrimSpace(stderr.String()); s != "" {
			return a, errors.New(trunc(s, 200))
		}
		return a, err
	case perr != nil:
		return a, perr
	case status != 200:
		return a, fmt.Errorf("HTTP %d", status)
	}
	return a, nil
}

// ciParseGH splits gh api -i's output into the status code, the ETag header and the body.
func ciParseGH(out []byte) (int, ciGHAnswer, error) {
	var a ciGHAnswer
	head, body, ok := bytes.Cut(out, []byte("\r\n\r\n"))
	if !ok {
		head, body, ok = bytes.Cut(out, []byte("\n\n"))
	}
	lines := strings.Split(strings.ReplaceAll(string(head), "\r\n", "\n"), "\n")
	f := strings.Fields(lines[0])
	if len(f) < 2 || !strings.HasPrefix(f[0], "HTTP/") {
		return 0, a, errors.New("gh: no HTTP status in its answer")
	}
	status, err := strconv.Atoi(f[1])
	if err != nil {
		return 0, a, errors.New("gh: bad HTTP status")
	}
	for _, l := range lines[1:] {
		if k, v, found := strings.Cut(l, ":"); found && strings.EqualFold(k, "etag") {
			a.ETag = strings.TrimSpace(v)
		}
	}
	if ok {
		a.Body = body
	}
	return status, a, nil
}

// ciGitHub is what GitHub said last, and the bookkeeping for asking it again.
type ciGitHub struct {
	busy           bool                  // a fetch is running
	liveAt, doneAt time.Time             // when the live and the finished lists were last asked for
	at             time.Time             // when the last fetch ended
	err            string                // its errors, by repo
	calls          []time.Time           // calls that cost quota, oldest first (the last hour's)
	etags          map[string]ciETag     // by path
	live           map[string]ciRepoLive // by repo
	runs           map[string]ciDoneRun  // finished runs, by repo/id#attempt
	from           map[string]time.Time  // by repo: every finished run created since is in runs (absent: none yet)
}

// ciDoneRun is a finished run's jobs, with its repo and when it was created.
type ciDoneRun struct {
	repo    string
	created time.Time
	jobs    []Job
}

// ciRunsPage is a page of GitHub's list of a repo's runs, newest created first.
type ciRunsPage struct {
	Runs []ciGitHubRun `json:"workflow_runs"`
}

// ciETag is the last answer to a list: its ETag, its body, and when it was last used.
type ciETag struct {
	etag string
	body []byte
	used time.Time
}

// ciRepoLive is a repo's runners and the jobs of its in-progress and queued runs, with when GitHub said so.
type ciRepoLive struct {
	runners []ciGitHubRunner
	jobs    []ciLiveJob
	at      time.Time
}

// ciLiveJob is a job of a running or queued run, with its run.
type ciLiveJob struct {
	ciGitHubJob
	run ciGitHubRun
}

// ciGitHubRunner is a self-hosted runner as GitHub's list of a repo's runners reports it.
type ciGitHubRunner struct {
	Name   string `json:"name"`
	Status string `json:"status"` // online, offline
	Busy   bool   `json:"busy"`
}

// kickGitHubLocked returns the GitHub fetch that is due, or nil: live lists every minute and finished runs every
// 2 minutes while a browser is connected; with none, every 5 and 10 minutes when notify names someone, else never.
func (c *ciTracker) kickGitHubLocked(now time.Time, connected bool) func() {
	liveEvery, doneEvery := time.Minute, 2*time.Minute
	if !connected {
		if len(ciLower(c.set.Notify.Actors)) == 0 {
			return nil
		}
		liveEvery, doneEvery = 5*time.Minute, 10*time.Minute
	}
	live, done := now.Sub(c.gh.liveAt) >= liveEvery, now.Sub(c.gh.doneAt) >= doneEvery
	if c.gh.busy || len(c.set.Repos) == 0 || !(live || done) {
		return nil
	}
	c.gh.busy = true
	if live {
		c.gh.liveAt = now
	}
	if done {
		c.gh.doneAt = now
	}
	repos := c.set.Repos
	return func() { c.fetchGitHub(repos, live, done, connected, now) }
}

// fetchGitHub asks GitHub for the live lists of every repo first (the page fills fast), then for the finished
// runs, then (fill: someone is looking) fills in the last 24 hours of every repo and after them the week. A repo
// that fails keeps what it had and says why; the budget stops the whole round.
func (c *ciTracker) fetchGitHub(repos []string, live, done, fill bool, now time.Time) {
	var errs []string
	fail := func(repo string, err error) bool {
		if errors.Is(err, errCIBudget) {
			errs = append(errs, err.Error())
			return true
		}
		errs = append(errs, repo+": "+err.Error())
		return false
	}
	stop := false
	for _, repo := range repos {
		if live && !stop {
			if err := c.ghLive(repo); err != nil {
				stop = fail(repo, err)
			}
		}
	}
	for _, repo := range repos {
		if done && !stop {
			if err := c.ghDone(repo, now); err != nil {
				stop = fail(repo, err)
			}
		}
	}
	left := ciFillRound
	for _, back := range []time.Duration{24 * time.Hour, ciWeek} {
		for _, repo := range repos {
			if done && fill && !stop {
				if err := c.ghFill(repo, now.Add(-back), &left); err != nil {
					stop = fail(repo, err)
				}
			}
		}
	}
	at := time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gh.busy, c.gh.at, c.gh.err = false, at, strings.Join(errs, "; ")
	for k, e := range c.gh.etags { // lists of runs that are over
		if at.Sub(e.used) > 15*time.Minute {
			delete(c.gh.etags, k)
		}
	}
	if done {
		c.gh.pruneRunsLocked(now)
	}
}

// ghCall asks GitHub for path within the budget. A list (cache) goes out with its last ETag; a 304 returns the
// body it had then.
func (c *ciTracker) ghCall(path string, cache bool) ([]byte, error) {
	now := time.Now()
	c.mu.Lock()
	c.gh.calls = ciLastHour(c.gh.calls, now)
	if len(c.gh.calls) >= ciGHBudget {
		c.mu.Unlock()
		return nil, errCIBudget
	}
	e, have := c.gh.etags[path]
	c.mu.Unlock()
	etag := ""
	if cache && have {
		etag = e.etag
	}
	a, err := ciGH(path, etag)
	c.mu.Lock()
	defer c.mu.Unlock()
	if err == nil && a.NotModified {
		if !have {
			return nil, errors.New("GitHub said 304 for a list the panel does not have")
		}
		e.used = now
		c.gh.etags[path] = e
		return e.body, nil
	}
	c.gh.calls = append(c.gh.calls, now) // anything but a 304 may have cost quota
	if err != nil {
		return nil, err
	}
	if cache && a.ETag != "" {
		if c.gh.etags == nil {
			c.gh.etags = map[string]ciETag{}
		}
		c.gh.etags[path] = ciETag{etag: a.ETag, body: a.Body, used: now}
	}
	return a.Body, nil
}

// ciLastHour drops the calls older than an hour.
func ciLastHour(calls []time.Time, now time.Time) []time.Time {
	i := 0
	for i < len(calls) && now.Sub(calls[i]) >= time.Hour {
		i++
	}
	return calls[i:]
}

// ghLive reads a repo's runners and the jobs of its in-progress and queued runs.
func (c *ciTracker) ghLive(repo string) error {
	var lv ciRepoLive
	for page := 1; page <= 10; page++ { // runners come 100 to a page
		var p struct {
			Total   int              `json:"total_count"`
			Runners []ciGitHubRunner `json:"runners"`
		}
		if err := c.ghJSON("repos/"+repo+"/actions/runners?per_page=100&page="+strconv.Itoa(page), true, &p); err != nil {
			return fmt.Errorf("runners: %w", err)
		}
		lv.runners = append(lv.runners, p.Runners...)
		if len(p.Runners) == 0 || len(lv.runners) >= p.Total {
			break
		}
	}
	var runs []ciGitHubRun
	for _, status := range []string{"in_progress", "queued"} {
		var p struct {
			Runs []ciGitHubRun `json:"workflow_runs"`
		}
		if err := c.ghJSON("repos/"+repo+"/actions/runs?status="+status+"&per_page=100", true, &p); err != nil {
			return fmt.Errorf("%s runs: %w", strings.ReplaceAll(status, "_", "-"), err)
		}
		runs = append(runs, p.Runs...)
	}
	for _, run := range runs {
		var p struct {
			Jobs []ciGitHubJob `json:"jobs"`
		}
		if err := c.ghJSON("repos/"+repo+"/actions/runs/"+strconv.FormatInt(run.ID, 10)+"/jobs?per_page=100", true, &p); err != nil {
			return fmt.Errorf("run %d: %w", run.ID, err)
		}
		for _, j := range p.Jobs {
			if j.Status == "in_progress" || j.queued() {
				lv.jobs = append(lv.jobs, ciLiveJob{j, run})
			}
		}
	}
	lv.at = time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.gh.live == nil {
		c.gh.live = map[string]ciRepoLive{}
	}
	c.gh.live[repo] = lv
	return nil
}

// ghDone reads a repo's newest 100 finished runs and fetches the jobs of each one it has not seen, once: run every
// round, it keeps up with what finishes. Past the week it fetches only the newest ciRecentRuns (Recent's). It also
// says where the runs it knows end (gh.from), for ghFill: a page that reaches past the week holds the whole week;
// a full page whose oldest run is new means more finished since the last look than a page holds (or this is the
// first look), so what was known no longer meets the newest runs and ghFill starts again under this page.
func (c *ciTracker) ghDone(repo string, now time.Time) error {
	var p ciRunsPage
	if err := c.ghJSON("repos/"+repo+"/actions/runs?status=completed&per_page="+strconv.Itoa(ciPerPage), true, &p); err != nil {
		return fmt.Errorf("completed runs: %w", err)
	}
	n := len(p.Runs)
	whole := n < ciPerPage || now.Sub(p.Runs[n-1].Created) > ciWeek
	c.mu.Lock()
	if !whole && !c.gh.hasRun(repo, p.Runs[n-1]) {
		delete(c.gh.from, repo)
	}
	c.mu.Unlock()
	for i, run := range p.Runs {
		if i >= ciRecentRuns && now.Sub(run.Created) > ciWeek {
			break // newest first: the rest are older still
		}
		if err := c.ghRun(repo, run); err != nil {
			return err
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.gh.from == nil {
		c.gh.from = map[string]time.Time{}
	}
	if _, known := c.gh.from[repo]; whole {
		c.gh.from[repo] = now.Add(-ciWeek)
	} else if !known {
		c.gh.from[repo] = p.Runs[n-1].Created
	}
	return nil
}

// ghFill fills in a repo's finished runs from where the known ones end (gh.from) down to floor, a page at a time,
// newest first. It fetches the jobs of at most *left runs, and stops for the round once the hour's calls reach
// ciFillBudget or ciMaxRuns runs are kept.
func (c *ciTracker) ghFill(repo string, floor time.Time, left *int) error {
	full := func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.gh.calls = ciLastHour(c.gh.calls, time.Now())
		return *left <= 0 || len(c.gh.calls) >= ciFillBudget || len(c.gh.runs) >= ciMaxRuns
	}
	for !full() {
		c.mu.Lock()
		from, ok := c.gh.from[repo]
		c.mu.Unlock()
		if !ok || !from.After(floor) {
			return nil
		}
		var p ciRunsPage
		span := floor.UTC().Format(time.RFC3339) + ".." + from.UTC().Format(time.RFC3339)
		if err := c.ghJSON("repos/"+repo+"/actions/runs?status=completed&per_page="+strconv.Itoa(ciPerPage)+"&created="+span, false, &p); err != nil {
			return fmt.Errorf("completed runs %s: %w", span, err)
		}
		for _, run := range p.Runs {
			c.mu.Lock()
			have := c.gh.hasRun(repo, run)
			c.mu.Unlock()
			if !have {
				if full() {
					return nil
				}
				*left--
				if err := c.ghRun(repo, run); err != nil {
					return err
				}
			}
			c.lowerFrom(repo, run.Created)
		}
		if len(p.Runs) < ciPerPage { // nothing older in the span
			c.lowerFrom(repo, floor)
		} else if c.lowerFrom(repo, from) == from {
			c.lowerFrom(repo, from.Add(-time.Second)) // ponytail: a page of runs all created in one second skips the rest of that second
		}
	}
	return nil
}

// lowerFrom moves where a repo's known runs end back to t, never forward, and returns where it is.
func (c *ciTracker) lowerFrom(repo string, t time.Time) time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	if from, ok := c.gh.from[repo]; ok && t.Before(from) {
		c.gh.from[repo] = t
	}
	return c.gh.from[repo]
}

// ghRun fetches a finished run's jobs, once.
func (c *ciTracker) ghRun(repo string, run ciGitHubRun) error {
	c.mu.Lock()
	have := c.gh.hasRun(repo, run)
	c.mu.Unlock()
	if have {
		return nil
	}
	var jp struct {
		Jobs []ciGitHubJob `json:"jobs"`
	}
	if err := c.ghJSON("repos/"+repo+"/actions/runs/"+strconv.FormatInt(run.ID, 10)+"/jobs?per_page=100", false, &jp); err != nil {
		return fmt.Errorf("run %d: %w", run.ID, err)
	}
	jobs := ciFinished(repo, run, jp.Jobs)
	if jobs == nil {
		jobs = []Job{} // seen, with nothing to show: not asked again
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.gh.runs == nil {
		c.gh.runs = map[string]ciDoneRun{}
	}
	c.gh.runs[ciRunKey(repo, run)] = ciDoneRun{repo: repo, created: run.Created, jobs: jobs}
	return nil
}

// ciRunKey names a run attempt: a re-run is a new attempt, whose jobs are fetched again.
func ciRunKey(repo string, run ciGitHubRun) string {
	return repo + "/" + strconv.FormatInt(run.ID, 10) + "#" + strconv.Itoa(run.Attempt)
}

// hasRun says whether the panel has a run attempt's jobs.
func (g *ciGitHub) hasRun(repo string, run ciGitHubRun) bool {
	_, ok := g.runs[ciRunKey(repo, run)]
	return ok
}

// pruneRunsLocked forgets the runs created before the week, except each repo's newest ciRecentRuns (Recent's,
// which ghDone would otherwise fetch again).
func (g *ciGitHub) pruneRunsLocked(now time.Time) {
	byRepo := map[string][]string{}
	for k, r := range g.runs {
		byRepo[r.repo] = append(byRepo[r.repo], k)
	}
	for _, keys := range byRepo {
		sort.Slice(keys, func(i, j int) bool { return g.runs[keys[i]].created.After(g.runs[keys[j]].created) })
		for i, k := range keys {
			if i >= ciRecentRuns && now.Sub(g.runs[k].created) > ciWeek {
				delete(g.runs, k)
			}
		}
	}
}

// ghJSON asks GitHub for path and decodes the answer into v.
func (c *ciTracker) ghJSON(path string, cache bool, v any) error {
	b, err := c.ghCall(path, cache)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

// viewGitHubLocked fills the runners, fleets, queue, recent jobs and totals from what GitHub said last.
func (c *ciTracker) viewGitHubLocked(now time.Time, out *CI) {
	set := c.set
	counts := map[string]*CIFleet{}
	labels := []string{}
	for _, f := range set.Fleets {
		if counts[f.Label] == nil {
			counts[f.Label] = &CIFleet{Label: f.Label}
			labels = append(labels, f.Label)
		}
	}
	var all []Job
	for _, repo := range set.Repos {
		lv := c.gh.live[repo]
		stale := now.Sub(lv.at) > ciStaleAfter
		for _, r := range lv.runners {
			rn := Runner{Name: trunc(r.Name, 100), Repo: repo, Fleet: set.fleetOf(r.Name), State: "idle", Seen: lv.at.Unix()}
			switch {
			case stale:
				rn.State = "stale"
			case r.Status != "online":
				rn.State = "offline"
			case r.Busy:
				rn.State, rn.Job = "busy", "Starting a job"
				for _, j := range lv.jobs {
					if j.Status == "in_progress" && j.Runner == r.Name {
						rn.Job, rn.JobID, rn.Since, rn.Meta, rn.Progress = trunc(j.Name, 200), j.ID, j.Started.Unix(), j.run.meta(repo), j.progress(lv.at)
						break
					}
				}
			}
			out.Runners = append(out.Runners, rn)
			f := counts[rn.Fleet]
			if f == nil {
				f = &CIFleet{Label: rn.Fleet}
				counts[rn.Fleet] = f
				labels = append(labels, rn.Fleet)
			}
			switch rn.State {
			case "busy":
				f.Busy++
			case "idle":
				f.Idle++
			case "stale":
				f.Stale++
			default:
				f.Offline++
			}
		}
		for _, j := range lv.jobs {
			if j.queued() {
				out.Queue = append(out.Queue, CIQueued{Job: trunc(j.Name, 200), ID: j.ID, Labels: j.Labels, Since: j.Created.Unix(), Meta: j.run.meta(repo)})
			}
		}
	}
	for _, r := range c.gh.runs { // a repo taken out of the settings drops out of the page
		if slices.Contains(set.Repos, r.repo) {
			all = append(all, r.jobs...)
		}
	}
	order := map[string]int{}
	for i, l := range labels {
		order[l] = i
		out.Fleets = append(out.Fleets, *counts[l])
	}
	sort.SliceStable(out.Runners, func(i, j int) bool {
		a, b := out.Runners[i], out.Runners[j]
		if a.Fleet != b.Fleet {
			return order[a.Fleet] < order[b.Fleet]
		}
		return ciNameLess(a.Name, b.Name)
	})
	sort.SliceStable(out.Queue, func(i, j int) bool { return out.Queue[i].Since < out.Queue[j].Since })

	ciTotals(out, all, now)
	sort.Slice(all, func(i, j int) bool {
		return all[i].End > all[j].End || (all[i].End == all[j].End && all[i].ID > all[j].ID)
	})
	perRepo := map[string]int{} // a quiet repo keeps its last jobs on the page next to a busy one
	for _, j := range all {
		if perRepo[j.Meta.Repo] < 30 {
			perRepo[j.Meta.Repo]++
			out.Recent = append(out.Recent, j)
		}
	}
	// The notifier learns what it sees on its first look, but GitHub answers after that look: its first answer is
	// the last 30 runs of each repo, history that would come out as fresh failures on every restart.
	who, since := ciLower(set.Notify.Actors), c.start.Unix()
	for _, j := range all {
		if len(out.Notify) < 200 && j.End >= since && j.Meta != nil && (who[strings.ToLower(j.Meta.Actor)] || who[strings.ToLower(j.Meta.Trigger)]) {
			out.Notify = append(out.Notify, j)
		}
	}
	for _, repo := range set.Repos { // the totals are whole from when every repo's runs are known (0: the week)
		from, ok := c.gh.from[repo]
		if !ok {
			from = now
		}
		if now.Sub(from) < ciWeek {
			out.TotalsFrom = max(out.TotalsFrom, from.Unix())
		}
	}
	c.gh.calls = ciLastHour(c.gh.calls, now)
	out.GHCallsHour = len(c.gh.calls)
	if !c.gh.at.IsZero() {
		out.GHAt = c.gh.at.Unix()
	}
	if c.gh.err != "" {
		out.Err = c.gh.err
	}
}
