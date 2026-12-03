package main

import (
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestCIRunJobsCachedForever(t *testing.T) {
	gh := ciFakeGH(t, ciDonePages)
	c := ciTestTracker(t, `{"repos":["example-org/app"]}`)
	t0 := time.Now()
	for i := 0; i < 5; i++ {
		c.poll(t0.Add(time.Duration(i)*3*time.Minute), true)
	}
	if gh.count("status=completed") != 5 || gh.count("/runs/1/jobs") != 1 || gh.count("/runs/2/jobs") != 1 {
		t.Fatalf("a finished run's jobs are fetched once: %v", gh.calls)
	}
	// a re-run is a new attempt of the same run: its jobs are fetched once more
	gh.pages["repos/example-org/app/actions/runs?status=completed&per_page=30"] = strings.Replace(ciDonePages["repos/example-org/app/actions/runs?status=completed&per_page=30"], `"id":1,"run_attempt":1`, `"id":1,"run_attempt":2`, 1)
	c.poll(t0.Add(20*time.Minute), true)
	if gh.count("/runs/1/jobs") != 2 {
		t.Fatalf("re-run attempt: %v", gh.calls)
	}
	// past the week the runs go, but each repo keeps its newest ciRecentRuns (Recent's): app keeps its run of the
	// week and its 29 newest older ones, web its one run of a month ago
	g := ciGitHub{runs: map[string]ciDoneRun{}}
	for i := 0; i < ciRecentRuns+5; i++ {
		g.runs["old"+strconv.Itoa(i)] = ciDoneRun{repo: "example-org/app", created: t0.Add(-ciWeek - time.Duration(i+1)*time.Hour)}
	}
	g.runs["new"] = ciDoneRun{repo: "example-org/app", created: t0.Add(-time.Hour)}
	g.runs["web"] = ciDoneRun{repo: "example-org/web", created: t0.Add(-30 * 24 * time.Hour)}
	g.pruneRunsLocked(t0)
	_, kept := g.runs["old28"]
	_, gone := g.runs["old29"]
	if len(g.runs) != ciRecentRuns+1 || !kept || gone || g.runs["new"].repo == "" || g.runs["web"].repo == "" {
		t.Fatalf("kept %d runs, old28 %v, old29 %v", len(g.runs), kept, gone)
	}
}

// ciRunsJSON is a page of runs with these ids, created at these times.
func ciRunsJSON(ids []int, at func(i int) time.Time) string {
	var rs []string
	for i, id := range ids {
		rs = append(rs, `{"id":`+strconv.Itoa(id)+`,"run_attempt":1,"name":"CI","created_at":"`+at(i).Format(time.RFC3339)+`","actor":{"login":"octocat"}}`)
	}
	return `{"workflow_runs":[` + strings.Join(rs, ",") + `]}`
}

// ciSpan is the backfill's list of a repo's finished runs created from floor to from.
func ciSpan(floor, from time.Time) string {
	return "repos/example-org/app/actions/runs?status=completed&per_page=100&created=" + floor.UTC().Format(time.RFC3339) + ".." + from.UTC().Format(time.RFC3339)
}

// The totals cover the window they name: the newest page of runs first, then the last 24 hours, then the week,
// at most ciFillRound runs' jobs a round and none once the hour's calls reach ciFillBudget. Until the week is in,
// TotalsFrom says from when the totals are whole.
func TestCIFillsTheWeek(t *testing.T) {
	now := time.Date(2026, 11, 5, 13, 0, 0, 0, time.UTC)
	seq := func(from, n int) []int {
		var ids []int
		for i := 0; i < n; i++ {
			ids = append(ids, from+i)
		}
		return ids
	}
	head := "repos/example-org/app/actions/runs?status=completed&per_page=30"
	headAt := func(i int) time.Time { return now.Add(-time.Duration(i+1) * time.Minute) }             // 12:59 back to 12:30
	dayAt := func(i int) time.Time { return now.Add(-2*time.Hour - time.Duration(i)*10*time.Minute) } // 11:00 back to 00:20
	oldest := headAt(29)
	cut := dayAt(58) // where the first round ends: one list and 59 runs' jobs
	gh := ciFakeGH(t, map[string]string{
		head:                                   ciRunsJSON(seq(1, 30), headAt),
		ciSpan(now.Add(-24*time.Hour), oldest): ciRunsJSON(seq(201, 65), dayAt),
		ciSpan(now.Add(2*time.Minute-24*time.Hour), cut):                           ciRunsJSON(seq(259, 7), func(i int) time.Time { return dayAt(58 + i) }),
		ciSpan(now.Add(2*time.Minute-ciWeek), now.Add(2*time.Minute-24*time.Hour)): ciRunsJSON([]int{301, 302}, func(i int) time.Time { return now.Add(-time.Duration(2+4*i) * 24 * time.Hour) }),
		"repos/example-org/app/actions/runs/265/jobs?per_page=100":                 `{"jobs":[{"id":2651,"name":"test","status":"completed","conclusion":"failure","started_at":"2026-11-05T00:20:00Z","completed_at":"2026-11-05T00:30:00Z"}]}`,
		"repos/example-org/app/actions/runs/301/jobs?per_page=100":                 `{"jobs":[{"id":3011,"name":"test","status":"completed","conclusion":"success","started_at":"2026-11-03T13:00:00Z","completed_at":"2026-11-03T13:05:00Z"}]}`,
		"repos/example-org/app/actions/runs/302/jobs?per_page=100":                 `{"jobs":[{"id":3021,"name":"test","status":"completed","conclusion":"success","started_at":"2026-10-30T13:00:00Z","completed_at":"2026-10-30T13:05:00Z"}]}`,
	})
	c := ciTestTracker(t, `{"repos":["example-org/app"],"notify":{"actors":["owner"]}}`) // notify: rounds run without a browser too

	// nobody looking: the newest page only, and the totals say they are whole from its oldest run
	got := c.poll(now, false)
	if gh.count("/jobs") != 30 || gh.count("created=") != 0 || got.TotalsFrom != oldest.Unix() {
		t.Fatalf("without a browser: %d jobs lists, %d backfill lists, totals from %d (want %d)", gh.count("/jobs"), gh.count("created="), got.TotalsFrom, oldest.Unix())
	}

	// someone looks: the last 24 hours first, ciFillRound calls a round
	c.gh.doneAt = time.Time{}
	got = c.poll(now, true)
	if gh.count("/jobs") != 89 || gh.count("created=") != 1 || got.TotalsFrom != cut.Unix() {
		t.Fatalf("first round: %d jobs lists, %d backfill lists, totals from %d (want %d)", gh.count("/jobs"), gh.count("created="), got.TotalsFrom, cut.Unix())
	}
	// the next round finishes the day, then the week, and the totals cover it
	got = c.poll(now.Add(2*time.Minute), true)
	if gh.count("/jobs") != 97 || got.TotalsFrom != 0 || got.Day.Jobs != 1 || got.Day.Failed != 1 || got.Week.Jobs != 3 || got.Week.Failed != 1 {
		t.Fatalf("second round: %d jobs lists, totals from %d, day %+v, week %+v", gh.count("/jobs"), got.TotalsFrom, got.Day, got.Week)
	}
	var spans []string
	for _, call := range gh.calls {
		if strings.Contains(call, "created=") {
			spans = append(spans, call)
		}
	}
	if len(spans) != 3 || !strings.Contains(spans[2], ciSpan(now.Add(2*time.Minute-ciWeek), now.Add(2*time.Minute-24*time.Hour))) {
		t.Fatalf("the day, then the week: %v", spans)
	}

	// over the backfill's share of the hour, only the newest page is asked for
	for i := 0; i < ciFillBudget; i++ {
		c.gh.calls = append(c.gh.calls, time.Now())
	}
	c.gh.from["example-org/app"] = now // as if a gap had opened
	c.poll(now.Add(4*time.Minute), true)
	if gh.count("created=") != 3 {
		t.Fatalf("over ciFillBudget the backfill waits: %v", gh.calls[len(gh.calls)-3:])
	}

	// more finished than one page holds since the last look: the backfill starts again under the new page
	c.gh.calls = nil
	gh.mu.Lock()
	gh.pages[head] = ciRunsJSON(seq(501, 30), func(i int) time.Time { return now.Add(6*time.Minute - time.Duration(i)*time.Second) })
	gh.mu.Unlock()
	c.poll(now.Add(6*time.Minute), true)
	under := now.Add(6*time.Minute - 29*time.Second)
	if gh.count(ciSpan(now.Add(6*time.Minute-24*time.Hour), under)) != 1 {
		t.Fatalf("after a gap the backfill restarts under the newest page: %v", gh.calls[len(gh.calls)-3:])
	}
}

func TestCIETagNotModified(t *testing.T) {
	gh := ciFakeGH(t, ciRunnersPages)
	runners := "repos/example-org/app/actions/runners?per_page=100&page=1"
	gh.etags[runners] = `W/"r1"`
	c := ciTestTracker(t, `{"repos":["example-org/app"]}`)
	t0 := time.Now()
	first := c.poll(t0, true)
	paid := first.GHCallsHour
	second := c.poll(t0.Add(61*time.Second), true)
	if gh.count(runners+` etag=W/"r1"`) != 1 {
		t.Fatalf("the second ask sends the ETag: %v", gh.calls)
	}
	if len(second.Runners) != 5 || second.Runners[0].State != "busy" {
		t.Fatalf("a 304 reuses the last answer: %+v", second.Runners)
	}
	if second.GHCallsHour != paid+3 { // the in-progress and queued lists and run 77's jobs; not the runners (304)
		t.Fatalf("a 304 costs no quota: first round %d calls, after the second %d", paid, second.GHCallsHour)
	}

	// what gh api -i prints: the status line, the headers, a blank line, the body
	status, a, err := ciParseGH([]byte("HTTP/2.0 200 OK\r\nContent-Type: application/json\r\nEtag: W/\"abc\"\r\n\r\n{\"x\":1}"))
	if err != nil || status != 200 || a.ETag != `W/"abc"` || string(a.Body) != `{"x":1}` {
		t.Fatalf("200: %d %+v %v", status, a, err)
	}
	status, _, err = ciParseGH([]byte("HTTP/2.0 304 Not Modified\nEtag: \"abc\"\n"))
	if err != nil || status != 304 {
		t.Fatalf("304: %d %v", status, err)
	}
	if _, _, err = ciParseGH([]byte("gh: not logged in")); err == nil {
		t.Fatal("no status line accepted")
	}
}

func TestCICallBudget(t *testing.T) {
	gh := ciFakeGH(t, nil)
	c := ciTestTracker(t, `{"repos":["example-org/app"]}`)
	now := time.Now()
	for i := 0; i < ciGHBudget; i++ {
		c.gh.calls = append(c.gh.calls, now.Add(-30*time.Minute))
	}
	got := c.poll(now, true)
	if len(gh.calls) != 0 || !strings.Contains(got.Err, "GitHub budget reached") || got.GHCallsHour != ciGHBudget {
		t.Fatalf("over budget: %d calls, err %q, %d this hour", len(gh.calls), got.Err, got.GHCallsHour)
	}
	// an hour on, those calls have aged out and the page asks again
	for i := range c.gh.calls {
		c.gh.calls[i] = now.Add(-61 * time.Minute)
	}
	got = c.poll(now.Add(2*time.Minute), true)
	if len(gh.calls) == 0 || got.Err != "" || got.GHCallsHour != len(gh.calls) {
		t.Fatalf("after the hour: %d calls, err %q, %d this hour", len(gh.calls), got.Err, got.GHCallsHour)
	}
}
