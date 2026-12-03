// Tests for pipeline.go: resolving a ship's stages from made-up GitHub answers (testdata/pipeline), the cache,
// the refresh throttle and the hourly budget, and the two routes.

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	pipelineTestRepo = "example-org/example-repo"
	pipelineTestSha  = "0123456789abcdef0123456789abcdef01234567"
	pipelineTestAPI  = "repos/" + pipelineTestRepo + "/"
)

// pipelineTestRoutes maps the API paths the tests ask for to their answer in testdata/pipeline.
var pipelineTestRoutes = map[string]string{
	pipelineTestAPI + "commits/0123456": "commit.json",
	pipelineTestAPI + "actions/runs?head_sha=" + pipelineTestSha + "&per_page=50&branch=stage":     "sha_runs.json",
	pipelineTestAPI + "actions/runs?head_sha=fedcba9876543210fedcba9876543210fedcba98&per_page=50": "sha_progress.json",
	pipelineTestAPI + "actions/runs/101":                                                      "run_101.json",
	pipelineTestAPI + "actions/runs/101/jobs?per_page=100":                                    "jobs_101.json",
	pipelineTestAPI + "actions/runs/102":                                                      "run_102.json",
	pipelineTestAPI + "actions/runs/102/jobs?per_page=100":                                    "jobs_102.json",
	pipelineTestAPI + "actions/runs/201":                                                      "run_201.json",
	pipelineTestAPI + "actions/runs/201/jobs?per_page=100":                                    "jobs_small.json",
	pipelineTestAPI + "actions/runs/301":                                                      "run_301.json",
	pipelineTestAPI + "actions/runs/301/jobs?per_page=100":                                    "jobs_301.json",
	pipelineTestAPI + "actions/workflows?per_page=100":                                        "workflows.json",
	pipelineTestAPI + "actions/workflows/release-production.yml/runs?per_page=10&branch=main": "wf_runs.json",
	pipelineTestAPI + "actions/runs/403/jobs?per_page=100":                                    "jobs_small.json",
	pipelineTestAPI + "actions/runs?head_sha=" + pipelineTestQuiet + "&per_page=50":           "runs_empty.json",
}

// pipelineTestQuiet is a commit no workflow ran for.
const pipelineTestQuiet = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

// pipelineFake answers pipelineGH from pipelineTestRoutes (anything else is GitHub's 404) and returns the paths
// asked, in order.
func pipelineFake(t *testing.T) *[]string {
	t.Helper()
	old := pipelineGH
	t.Cleanup(func() { pipelineGH = old })
	calls := &[]string{}
	pipelineGH = func(p string) ([]byte, error) {
		*calls = append(*calls, p)
		f, ok := pipelineTestRoutes[p]
		if !ok {
			return nil, errors.New("gh: Not Found (HTTP 404)")
		}
		return os.ReadFile(filepath.Join("testdata", "pipeline", f))
	}
	return calls
}

// pipelineTestResolver is a resolver whose clock reads *now.
func pipelineTestResolver(now *time.Time) *pipelineResolver {
	r := pipelineNewResolver()
	r.now = func() time.Time { return *now }
	return r
}

// pipelineSpecOf parses and checks a spec, failing the test on an error.
func pipelineSpecOf(t *testing.T, js string) *pipelineSpec {
	t.Helper()
	sp, err := pipelineParse([]byte(js))
	if err != nil {
		t.Fatalf("spec %s: %v", js, err)
	}
	return sp
}

func TestPipelineResolveSha(t *testing.T) {
	calls := pipelineFake(t)
	now := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	r := pipelineTestResolver(&now)
	card := r.resolve(pipelineSpecOf(t, `{"title":"Ship","stages":[{"id":"stage-merge","label":"Stage merge","repo":"example-org/example-repo","sha":"0123456","branch":"stage"}]}`))
	want := []string{
		pipelineTestAPI + "commits/0123456", // a short sha is expanded first: the runs listing only matches a full one
		pipelineTestAPI + "actions/runs?head_sha=" + pipelineTestSha + "&per_page=50&branch=stage",
		pipelineTestAPI + "actions/runs/101/jobs?per_page=100",
		pipelineTestAPI + "actions/runs/102/jobs?per_page=100",
	}
	if !slices.Equal(*calls, want) {
		t.Fatalf("calls = %q\nwant %q", *calls, want)
	}
	if card.Title != "Ship" || card.Live || card.Error != "" || len(card.Stages) != 1 {
		t.Fatalf("card = %+v", card)
	}
	st := card.Stages[0]
	if st.ID != "stage-merge" || st.State != "done" || st.StartedAt != "2026-01-10T10:00:01Z" || st.EndedAt != "2026-01-10T10:06:00Z" || len(st.Runs) != 2 {
		t.Fatalf("stage = %+v", st)
	}
	ci, img := st.Runs[0], st.Runs[1] // oldest first
	if ci.ID != 101 || ci.Workflow != "ci.yml" || ci.Name != "CI" || ci.Event != "push" || ci.State != "done" ||
		ci.URL != "https://github.com/example-org/example-repo/actions/runs/101" ||
		ci.StartedAt != "2026-01-10T10:00:01Z" || ci.EndedAt != "2026-01-10T10:03:55Z" { // the last job's end, not updated_at
		t.Errorf("CI run = %+v", ci)
	}
	if img.Workflow != "publish-image.yml" || len(img.Jobs) != 1 || img.Jobs[0].Runner != "builder-1" {
		t.Errorf("image run = %+v", img)
	}
	test := ci.Jobs[1]
	if test.Name != "test" || test.Runner != "runner-b" || test.StartedAt != "2026-01-10T10:00:11Z" || test.EndedAt != "2026-01-10T10:03:55Z" ||
		len(test.Steps) != 3 || test.Steps[1].Name != "Run tests" || test.Steps[1].State != "done" || test.Steps[2].State != "skip" ||
		test.Steps[1].StartedAt != "2026-01-10T10:00:13Z" || test.Steps[1].EndedAt != "2026-01-10T10:03:50Z" {
		t.Errorf("test job = %+v", test)
	}
}

func TestPipelineResolveRun(t *testing.T) {
	calls := pipelineFake(t)
	now := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	card := pipelineTestResolver(&now).resolve(pipelineSpecOf(t, `{"stages":[{"label":"Release to stage","repo":"example-org/example-repo","run":201,"note":"rc.1"}]}`))
	want := []string{pipelineTestAPI + "actions/runs/201", pipelineTestAPI + "actions/runs/201/jobs?per_page=100"}
	if !slices.Equal(*calls, want) {
		t.Fatalf("calls = %q", *calls)
	}
	st := card.Stages[0]
	if st.ID != "_1" || st.State != "done" || st.Note != "rc.1" || len(st.Runs) != 1 {
		t.Fatalf("stage = %+v", st)
	}
	run := st.Runs[0]
	if run.Workflow != "release-stage.yml" || run.Event != "workflow_dispatch" || run.StartedAt != "2026-01-10T10:10:00Z" ||
		run.EndedAt != "2026-01-10T10:14:20Z" || len(run.Jobs) != 1 || run.Jobs[0].Steps[0].Name != "Apply" {
		t.Fatalf("run = %+v", run)
	}
}

func TestPipelineResolveWorkflowAfter(t *testing.T) {
	calls := pipelineFake(t)
	now := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	r := pipelineTestResolver(&now)
	stage := func(after string) pipelineStageOut {
		t.Helper()
		js := `{"stages":[{"label":"Release production","repo":"example-org/example-repo","workflow":"Release production","branch":"main","after":"` + after + `"}]}`
		return r.resolve(pipelineSpecOf(t, js)).Stages[0]
	}
	// the newest run created at or after `after`: 401 (10:00) and 402 (10:30, failed) are older
	if st := stage("2026-01-10T10:45:00Z"); st.State != "done" || len(st.Runs) != 1 || st.Runs[0].ID != 403 || st.Error != "" {
		t.Fatalf("after 10:45: %+v", st)
	}
	if st := stage("2026-01-10T11:00:00Z"); len(st.Runs) != 1 || st.Runs[0].ID != 403 {
		t.Fatalf("after 11:00 (the run's own time): %+v", st)
	}
	if st := stage("2026-01-10T11:30:00Z"); st.State != "wait" || len(st.Runs) != 0 || st.Error != "" {
		t.Fatalf("after 11:30, no run yet: %+v", st)
	}
	n := 0
	for _, c := range *calls {
		if strings.HasSuffix(c, "actions/workflows?per_page=100") {
			n++
		}
	}
	if n != 1 || !slices.Contains(*calls, pipelineTestAPI+"actions/workflows/release-production.yml/runs?per_page=10&branch=main") {
		t.Fatalf("the workflow's name is looked up once, then its file is listed: %q", *calls)
	}
}

func TestPipelineManualStages(t *testing.T) {
	calls := pipelineFake(t)
	now := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	card := pipelineTestResolver(&now).resolve(pipelineSpecOf(t, `{"title":"Ship","stages":[
		{"id":"preflight","label":"Preflight","state":"done","startedAt":"2026-01-10T09:50:00Z","endedAt":"2026-01-10T09:58:00Z","note":"all green","lane":"feature"},
		{"label":"Merge","repo":"example-org/example-repo"},
		{"label":"Prove live","state":"run","startedAt":"2026-01-10T11:59:00","url":"https://panel.example.com/x"}]}`))
	if len(*calls) != 0 {
		t.Fatalf("manual stages call nothing: %q", *calls)
	}
	pre, merge, prove := card.Stages[0], card.Stages[1], card.Stages[2]
	if pre.ID != "preflight" || pre.State != "done" || pre.StartedAt != "2026-01-10T09:50:00Z" || pre.EndedAt != "2026-01-10T09:58:00Z" || pre.Note != "all green" || pre.Lane != "feature" {
		t.Errorf("preflight = %+v", pre)
	}
	if merge.ID != "_2" || merge.State != "wait" || merge.Runs == nil || merge.Lane != "" {
		t.Errorf("a repo without a sha, run or workflow waits: %+v", merge)
	}
	if prove.State != "run" || prove.URL != "https://panel.example.com/x" || !card.Live || prove.StartedAt != "2026-01-10T11:59:00Z" {
		t.Errorf("prove = %+v, live %v (a time with no zone is UTC)", prove, card.Live)
	}
	for _, bad := range []string{
		`{"stages":[]}`,
		`{"stages":[{"label":"x","state":"running"}]}`,
		`{"stages":[{"label":"x","sha":"0123456"}]}`,
		`{"stages":[{"label":"x","repo":"example-org/example-repo","sha":"0123456","run":5}]}`,
		`{"stages":[{"label":"x","repo":"example-org/example-repo; rm","run":5}]}`,
		`{"stages":[{"label":"x","startedAt":"yesterday"}]}`,
		`{"stages":[{"label":"x","colour":"red"}]}`,
		`{"stages":[{"label":"x","lane":"production"}]}`,                       // feature, stage or main
		`{"stages":[{"label":"x","repo":"example-org/example-repo","run":0}]}`, // the schema's minimum is 1
		`{"stages":[{"label":"x","repo":"../..","run":5}]}`,                    // matches the pattern, but leaves the repo
		`{"stages":[{"label":"x","repo":"example-org/..","run":5}]}`,
		`{"stages":[{"id":"a","label":"x"},{"id":"a","label":"y"}]}`, // one id, two stages
	} {
		if _, err := pipelineParse([]byte(bad)); err == nil {
			t.Errorf("%s: accepted", bad)
		}
	}
	// the top level stays open, as in the schema: an agent may keep its own notes in the file
	if _, err := pipelineParse([]byte(`{"title":"x","pr":12,"stages":[{"label":"x"}]}`)); err != nil {
		t.Errorf("an extra top-level field: %v", err)
	}
}

func TestPipelineStateRollup(t *testing.T) {
	for _, c := range []struct{ status, conclusion, want string }{
		{"completed", "success", "done"}, {"completed", "failure", "fail"}, {"completed", "cancelled", "fail"},
		{"completed", "timed_out", "fail"}, {"completed", "skipped", "skip"}, {"in_progress", "", "run"},
		{"queued", "", "wait"}, {"waiting", "", "wait"},
	} {
		if got := pipelineState(c.status, c.conclusion); got != c.want {
			t.Errorf("%s/%s = %s, want %s", c.status, c.conclusion, got, c.want)
		}
	}
	for _, c := range []struct {
		runs []string
		want string
	}{
		{[]string{"done", "done"}, "done"},
		{[]string{"done", "skip"}, "done"},
		{[]string{"skip", "skip"}, "skip"},
		{[]string{"done", "run"}, "run"},
		{[]string{"done", "wait"}, "run"}, // a queued run is the stage running
		{[]string{"run", "fail"}, "fail"}, // a failure shows at once
		{[]string{"fail", "done"}, "fail"},
	} {
		out := pipelineStageOut{State: "wait"}
		for i, s := range c.runs {
			end := fmt.Sprintf("2026-01-10T10:%02d:00Z", 5+i)
			if s == "run" || s == "wait" {
				end = ""
			}
			out.Runs = append(out.Runs, pipelineRunOut{State: s, StartedAt: fmt.Sprintf("2026-01-10T10:%02d:00Z", 1+i), EndedAt: end})
		}
		pipelineRollup(&out)
		busy := slices.ContainsFunc(c.runs, func(s string) bool { return s == "run" || s == "wait" })
		if out.State != c.want || out.StartedAt != "2026-01-10T10:01:00Z" || (out.EndedAt == "") != busy {
			t.Errorf("%v: %+v, want %s", c.runs, out, c.want)
		}
	}
	// live: some stage waits or runs
	pipelineFake(t)
	now := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	r := pipelineTestResolver(&now)
	if card := r.resolve(pipelineSpecOf(t, `{"stages":[{"label":"a","state":"done"},{"label":"b","state":"skip"},{"label":"c","state":"fail"}]}`)); card.Live {
		t.Errorf("nothing waits or runs, yet live: %+v", card)
	}
	if card := r.resolve(pipelineSpecOf(t, `{"stages":[{"label":"a","state":"done"},{"label":"b","repo":"example-org/example-repo","run":301}]}`)); !card.Live || card.Stages[1].State != "run" {
		t.Errorf("a running run is live: %+v", card)
	}
}

func TestPipelineCachesCompletedRuns(t *testing.T) {
	calls := pipelineFake(t)
	now := time.Date(2026, 2, 1, 12, 0, 0, 0, time.UTC) // weeks after the runs ended
	r := pipelineTestResolver(&now)
	sp := pipelineSpecOf(t, `{"stages":[
		{"label":"Stage merge","repo":"example-org/example-repo","sha":"0123456","branch":"stage"},
		{"label":"Release to stage","repo":"example-org/example-repo","run":201},
		{"label":"Release production","repo":"example-org/example-repo","workflow":"release-production.yml","branch":"main","after":"2026-01-10T10:45:00Z"}]}`)
	first := r.resolve(sp)
	if len(*calls) == 0 || first.Live {
		t.Fatalf("first resolve: %d calls, %+v", len(*calls), first)
	}
	*calls = nil
	now = now.Add(time.Hour)
	second := r.resolve(sp)
	if len(*calls) != 0 {
		t.Fatalf("a second resolve of finished runs asked GitHub again: %q", *calls)
	}
	first.UpdatedAt, second.UpdatedAt = "", ""
	if a, b := pipelineJSON(first), pipelineJSON(second); a != b {
		t.Fatalf("the cached card differs:\n%s\n%s", a, b)
	}
}

func TestPipelineRefreshThrottle(t *testing.T) {
	calls := pipelineFake(t)
	t0 := time.Date(2026, 1, 10, 11, 2, 0, 0, time.UTC)
	now := t0
	r := pipelineTestResolver(&now)
	run := pipelineSpecOf(t, `{"stages":[{"label":"Release production","repo":"example-org/example-repo","run":301}]}`)
	step := func(at time.Duration, sp *pipelineSpec, want int, what string) pipelineCard {
		t.Helper()
		*calls, now = nil, t0.Add(at)
		card := r.resolve(sp)
		if len(*calls) != want {
			t.Fatalf("%s: %d calls %q, want %d", what, len(*calls), *calls, want)
		}
		return card
	}
	card := step(0, run, 2, "first read")
	if st := card.Stages[0]; st.State != "run" || st.EndedAt != "" || st.Runs[0].Jobs[1].State != "run" || st.Runs[0].Jobs[2].StartedAt != "" ||
		st.Runs[0].Jobs[1].Steps[1].EndedAt != "" || st.Runs[0].Jobs[1].Steps[2].State != "wait" {
		t.Fatalf("running stage = %+v", st)
	}
	step(10*time.Second, run, 0, "10 s later")
	step(14*time.Second, run, 0, "14 s later")
	step(15*time.Second, run, 2, "15 s after the read")

	// a commit's listing every 10 s gives the run's state; its jobs still every 15 s
	sha := pipelineSpecOf(t, `{"stages":[{"label":"Merge","repo":"example-org/example-repo","sha":"fedcba9876543210fedcba9876543210fedcba98"}]}`)
	r = pipelineTestResolver(&now)
	step(0, sha, 2, "first listing")
	step(5*time.Second, sha, 0, "5 s later")
	step(10*time.Second, sha, 1, "10 s: listed again, jobs not yet")
	step(15*time.Second, sha, 1, "15 s: jobs again, listing not yet")
}

func TestPipelineBudget(t *testing.T) {
	calls := pipelineFake(t)
	t0 := time.Date(2026, 1, 10, 11, 2, 0, 0, time.UTC)
	now := t0
	r := pipelineTestResolver(&now)
	sp := pipelineSpecOf(t, `{"stages":[{"label":"Release production","repo":"example-org/example-repo","run":301},{"label":"Prove live","state":"wait"}]}`)
	r.resolve(sp) // 2 calls
	var v any
	for i := 0; i < pipelineBudget-2; i++ {
		r.call("repos/"+pipelineTestRepo+"/actions/runs/301", pipelineRunEvery, &v)
	}
	if len(*calls) != pipelineBudget {
		t.Fatalf("%d calls", len(*calls))
	}
	now = t0.Add(20 * time.Second) // the run is stale: it would be read again
	card := r.resolve(sp)
	if len(*calls) != pipelineBudget {
		t.Fatalf("call %d was made over the budget", len(*calls))
	}
	if card.Error != "GitHub budget reached, retrying in 60 min" || card.Stages[0].Error != "" ||
		len(card.Stages[0].Runs) != 1 || card.Stages[0].State != "run" || len(card.Stages[0].Runs[0].Jobs) != 3 {
		t.Fatalf("over the budget the cached card carries the message: %+v", card)
	}
	now = t0.Add(time.Hour + time.Second) // the first hour's calls have aged out
	if card := r.resolve(sp); card.Error != "" || len(*calls) != pipelineBudget+2 {
		t.Fatalf("an hour later: %d calls, %+v", len(*calls), card)
	}
}

func TestPipelinePathOutsideRoots(t *testing.T) {
	calls := pipelineFake(t)
	f := newFsEnv(t)
	outside := filepath.Join(t.TempDir(), "spec.json")
	writeFile(t, outside, `{"stages":[{"label":"x","state":"done"}]}`)
	var out map[string]any
	if code := f.call(t, "GET", "/api/pipeline?path="+q(outside), nil, &out); code != 403 {
		t.Fatalf("outside the roots: %d %v", code, out)
	}
	if code := f.call(t, "GET", "/api/pipeline?path="+q("~/.ssh/id_rsa"), nil, &out); code != 400 {
		t.Fatalf("not a .json file: %d %v", code, out)
	}
	writeFile(t, filepath.Join(f.home, "bad.json"), `{"stages":[{"label":"x",}]}`)
	if code := f.call(t, "GET", "/api/pipeline?path="+q("~/bad.json"), nil, &out); code != 400 || !strings.Contains(out["error"].(string), "not valid JSON") {
		t.Fatalf("bad JSON: %d %v", code, out)
	}
	// a spec not written yet waits, so the card's polls are not errors; outside the roots it is still refused
	for _, p := range []string{"~/missing.json", "~/.cache/not-yet/pipelines/ship.json"} {
		var card pipelineCard
		if code := f.call(t, "GET", "/api/pipeline?path="+q(p), nil, &card); code != 200 || !card.Waiting || !card.Live || card.Stages == nil {
			t.Fatalf("missing %s: %d %+v", p, code, card)
		}
	}
	if code := f.call(t, "GET", "/api/pipeline?path="+q(filepath.Join(t.TempDir(), "nope", "ship.json")), nil, &out); code != 403 {
		t.Fatalf("missing outside the roots: %d %v", code, out)
	}
	writeFile(t, filepath.Join(f.home, "p", "ship.json"), `{"title":"Ship","stages":[{"label":"Preflight","state":"done"}]}`)
	var card pipelineCard
	if code := f.call(t, "GET", "/api/pipeline?path="+q("~/p/ship.json"), nil, &card); code != 200 || card.Title != "Ship" || card.Stages[0].State != "done" {
		t.Fatalf("inside home: %d %+v", code, card)
	}
	if len(*calls) != 0 {
		t.Fatalf("GitHub was asked: %q", *calls)
	}
	if r := f.do(t, "GET", "/api/pipeline?path="+q("~/p/ship.json"), "", map[string]string{"Cf-Access-Jwt-Assertion": f.jwt}); r.StatusCode != 401 {
		t.Fatalf("without a session: %d", r.StatusCode)
	}
}

func TestPipelineGHFailureIsPerStage(t *testing.T) {
	pipelineFake(t)
	now := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	card := pipelineTestResolver(&now).resolve(pipelineSpecOf(t, `{"stages":[
		{"label":"Gone","repo":"example-org/example-repo","run":999},
		{"label":"Release to stage","repo":"example-org/example-repo","run":201},
		{"label":"Missing workflow","repo":"example-org/example-repo","workflow":"Nightly"}]}`))
	gone, ok, missing := card.Stages[0], card.Stages[1], card.Stages[2]
	if !strings.Contains(gone.Error, "Not Found") || gone.State != "wait" || len(gone.Runs) != 0 {
		t.Errorf("failing stage = %+v", gone)
	}
	if ok.Error != "" || ok.State != "done" || len(ok.Runs) != 1 {
		t.Errorf("the other stage still resolves: %+v", ok)
	}
	if !strings.Contains(missing.Error, `no workflow named "Nightly"`) {
		t.Errorf("unknown workflow name: %+v", missing)
	}
	if card.Error != "" || !card.Live {
		t.Errorf("card = %+v", card)
	}
}

func TestPipelineFailureThrottle(t *testing.T) {
	calls := pipelineFake(t)
	t0 := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	now := t0
	r := pipelineTestResolver(&now)
	sp := pipelineSpecOf(t, `{"stages":[
		{"label":"Unknown commit","repo":"example-org/example-repo","sha":"deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"},
		{"label":"Gone","repo":"example-org/example-repo","run":999},
		{"label":"Missing workflow","repo":"example-org/example-repo","workflow":"Nightly"},
		{"label":"Short sha not pushed","repo":"example-org/example-repo","sha":"abcdef0"}]}`)
	// a failure is asked again no more often than a success would be: lookups every 10 s, a run every 15 s
	for _, c := range []struct {
		at   time.Duration
		want int
	}{{0, 4}, {5 * time.Second, 0}, {10 * time.Second, 3}, {15 * time.Second, 1}} {
		*calls, now = nil, t0.Add(c.at)
		card := r.resolve(sp)
		if len(*calls) != c.want {
			t.Fatalf("at %v: %d calls %q, want %d", c.at, len(*calls), *calls, c.want)
		}
		for _, st := range card.Stages {
			if st.Error == "" || st.State != "wait" {
				t.Fatalf("at %v the failure is still shown: %+v", c.at, st)
			}
		}
	}
}

func TestPipelineEmptyListings(t *testing.T) {
	calls := pipelineFake(t)
	t0 := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
	now := t0
	count := func(state string, to time.Duration) int { // polls every 5 s from t0 to t0+to on a fresh cache
		t.Helper()
		r := pipelineTestResolver(&now)
		sp := pipelineSpecOf(t, `{"stages":[{"label":"Merge","repo":"example-org/example-repo","sha":"`+pipelineTestQuiet+`","state":"`+state+`"}]}`)
		*calls = nil
		for at := time.Duration(0); at < to; at += 5 * time.Second {
			now = t0.Add(at)
			if st := r.resolve(sp).Stages[0]; st.State != state || st.Error != "" {
				t.Fatalf("%s at %v: %+v", state, at, st)
			}
		}
		return len(*calls)
	}
	// marked skip or done by the agent: listed once, then never again
	if n := count("skip", time.Hour); n != 1 {
		t.Errorf("skip: %d calls in an hour, want 1", n)
	}
	if n := count("done", time.Hour); n != 1 {
		t.Errorf("done: %d calls in an hour, want 1", n)
	}
	// still waiting: every 10 s for five minutes (30 listings), then every minute (55 more in the hour)
	if n := count("wait", time.Hour); n != 30+55 {
		t.Errorf("wait: %d calls in an hour, want 85", n)
	}
}

func TestPipelineRereadsEvictedRuns(t *testing.T) {
	calls := pipelineFake(t)
	now := time.Date(2026, 2, 1, 12, 0, 0, 0, time.UTC)
	r := pipelineTestResolver(&now)
	sp := pipelineSpecOf(t, `{"stages":[{"id":"stage-merge","label":"Stage merge","repo":"example-org/example-repo","sha":"0123456","branch":"stage"}]}`)
	first := r.resolve(sp)
	// later ships fill the run cache: this ship's runs go, its settled lookup stays
	now = now.Add(time.Minute)
	for i := range pipelineCacheMax {
		r.put("example-org/other-repo", pipelineGHRun{ID: int64(1000 + i), Status: "completed"})
	}
	*calls = nil
	now = now.Add(time.Minute)
	second := r.resolve(sp)
	want := []string{pipelineTestAPI + "actions/runs/101", pipelineTestAPI + "actions/runs/101/jobs?per_page=100",
		pipelineTestAPI + "actions/runs/102", pipelineTestAPI + "actions/runs/102/jobs?per_page=100"}
	if !slices.Equal(*calls, want) {
		t.Fatalf("calls = %q\nwant %q", *calls, want)
	}
	first.UpdatedAt, second.UpdatedAt = "", ""
	if a, b := pipelineJSON(first), pipelineJSON(second); a != b || second.Stages[0].Error != "" {
		t.Fatalf("the card after eviction differs:\n%s\n%s", a, b)
	}
}

func TestPipelinePostInline(t *testing.T) {
	calls := pipelineFake(t)
	f := newFsEnv(t)
	var card pipelineCard
	code := f.call(t, "POST", "/api/pipeline", `{"title":"Inline","stages":[{"label":"Release to stage","repo":"example-org/example-repo","run":201}]}`, &card)
	if code != 200 || card.Title != "Inline" || card.Stages[0].State != "done" || len(card.Stages[0].Runs[0].Jobs) != 1 || len(*calls) != 2 {
		t.Fatalf("inline: %d %+v %q", code, card, *calls)
	}
	var out map[string]any
	if code := f.call(t, "POST", "/api/pipeline", `{"stages":[{"label":"x","repo":"example-org/example-repo","sha":"ABCDEF0"}]}`, &out); code != 400 ||
		!strings.Contains(out["error"].(string), "stages[0].sha") {
		t.Fatalf("bad sha: %d %v", code, out)
	}
	big := `{"title":"` + strings.Repeat("x", pipelineMaxSpec) + `","stages":[{"label":"x"}]}`
	if code := f.call(t, "POST", "/api/pipeline", big, &out); code != 413 {
		t.Fatalf("over 64 KB: %d", code)
	}
	if len(*calls) != 2 {
		t.Fatalf("a refused spec asked GitHub: %q", *calls)
	}
}

// pipelineJSON is v as JSON, for comparing two cards.
func pipelineJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
