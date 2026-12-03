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
	// the cache is bounded: the oldest runs go first
	var g ciGitHub
	for i := 0; i < ciMaxRuns+5; i++ {
		g.keepRun("example-org/app/"+strconv.Itoa(i)+"#1", nil)
	}
	if _, old := g.runs["example-org/app/0#1"]; len(g.runs) != ciMaxRuns || len(g.order) != ciMaxRuns || old {
		t.Fatalf("kept %d runs (%d in order), oldest kept: %v", len(g.runs), len(g.order), old)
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
