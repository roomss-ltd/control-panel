package main

import (
	"strings"
	"testing"
	"time"
)

func TestCIRecentFromRuns(t *testing.T) {
	pages := map[string]string{
		"repos/example-org/app/actions/runs?status=completed&per_page=100": `{"workflow_runs":[
			{"id":1,"run_attempt":1,"name":"CI","display_title":"Speed up totals","event":"pull_request","head_branch":"feat/x","actor":{"login":"octocat"},"triggering_actor":{"login":"octocat"},"pull_requests":[{"number":7,"base":{"ref":"stage"}}]},
			{"id":2,"run_attempt":1,"name":"Nightly","display_title":"Nightly","event":"schedule","head_branch":"main","actor":{"login":"octocat"},"triggering_actor":{"login":"octocat"},"pull_requests":[]}]}`,
		"repos/example-org/app/actions/runs/1/jobs?per_page=100": `{"jobs":[
			{"id":11,"name":"test","runner_name":"aws-ec2-be-1","status":"completed","conclusion":"success","started_at":"2026-11-05T10:00:00Z","completed_at":"2026-11-05T10:04:00Z"},
			{"id":12,"name":"deploy","runner_name":"","status":"completed","conclusion":"skipped","started_at":"2026-11-05T10:04:00Z","completed_at":"2026-11-05T10:04:00Z"}]}`,
		"repos/example-org/app/actions/runs/2/jobs?per_page=100": `{"jobs":[
			{"id":21,"name":"suite","runner_name":"aws-ec2-be-2","status":"completed","conclusion":"failure","started_at":"2026-11-05T11:00:00Z","completed_at":"2026-11-05T11:02:00Z"},
			{"id":22,"name":"suite (slow)","runner_name":"aws-ec2-be-3","status":"completed","conclusion":"cancelled","started_at":"2026-11-05T11:00:00Z","completed_at":"2026-11-05T11:01:00Z"}]}`,
		"repos/example-org/web/actions/runs?status=completed&per_page=100": `{"workflow_runs":[{"id":3,"run_attempt":1,"name":"CI","display_title":"Docs","event":"push","head_branch":"main","actor":{"login":"octocat"},"triggering_actor":{"login":"octocat"},"pull_requests":[]}]}`,
		"repos/example-org/web/actions/runs/3/jobs?per_page=100":           `{"jobs":[{"id":31,"name":"build","runner_name":"aws-ec2-web-1","status":"completed","conclusion":"success","started_at":"2026-11-05T12:00:00Z","completed_at":"2026-11-05T12:10:00Z"}]}`,
	}
	ciFakeGH(t, pages)
	now := time.Date(2026, 11, 5, 13, 0, 0, 0, time.UTC)
	got := ciTestTracker(t, `{"repos":["example-org/app","example-org/web"]}`).poll(now, true)
	var rows []string
	for _, j := range got.Recent {
		rows = append(rows, j.Meta.Repo+" "+j.Name+" "+j.Result+" "+j.Runner)
	}
	want := "example-org/web build Succeeded aws-ec2-web-1|example-org/app suite Failed aws-ec2-be-2|example-org/app suite (slow) Canceled aws-ec2-be-3|example-org/app test Succeeded aws-ec2-be-1"
	if strings.Join(rows, "|") != want {
		t.Fatalf("recent (newest ending first, skipped jobs left out):\n%s\nwant\n%s", strings.Join(rows, "|"), want)
	}
	j := got.Recent[3]
	if j.ID != 11 || j.End-j.Start != 240 || j.Meta.PR != 7 || j.Meta.Base != "stage" || j.Meta.Branch != "feat/x" || j.Meta.Workflow != "CI" ||
		j.Meta.RunID != "1" || j.Meta.Actor != "octocat" || j.Meta.Title != "Speed up totals" || j.Meta.Event != "pull_request" {
		t.Fatalf("job: %+v %+v", j, j.Meta)
	}
	if got.Day.Jobs != 4 || got.Day.Failed != 1 || got.FailedDay != 1 || got.Day.Minutes != 17 || int(got.Day.Success) != 66 {
		t.Fatalf("day: %+v", got.Day)
	}
	var wf []string
	for _, w := range got.ByWorkflow {
		wf = append(wf, w.Name+":"+itoa(w.Count)+":"+itoa(int(w.Success)))
	}
	if strings.Join(wf, " ") != "CI:2:100 Nightly:2:0" {
		t.Fatalf("by workflow: %v", wf)
	}
}

func TestCIQueuedWait(t *testing.T) {
	pages := map[string]string{
		"repos/example-org/app/actions/runs?status=in_progress&per_page=100": `{"workflow_runs":[{"id":5,"run_attempt":1,"name":"CI","head_branch":"feat/y","actor":{"login":"octocat"},"triggering_actor":{"login":"octocat"},"pull_requests":[{"number":8,"base":{"ref":"stage"}}]}]}`,
		"repos/example-org/app/actions/runs?status=queued&per_page=100":      `{"workflow_runs":[{"id":6,"run_attempt":1,"name":"Deploy","head_branch":"main"},{"id":4,"run_attempt":1,"name":"CI","head_branch":"stale"}]}`,
		"repos/example-org/app/actions/runs/5/jobs?per_page=100": `{"jobs":[
			{"id":51,"name":"lint","runner_name":"aws-ec2-be-1","status":"in_progress","started_at":"2026-11-05T10:01:00Z","created_at":"2026-11-05T10:00:00Z"},
			{"id":52,"name":"test","status":"queued","labels":["self-hosted","aws-heavy"],"created_at":"2026-11-05T10:00:00Z"}]}`,
		"repos/example-org/app/actions/runs/6/jobs?per_page=100": `{"jobs":[{"id":61,"name":"ship","status":"queued","labels":["aws-light"],"created_at":"2026-11-05T10:20:00Z"},
			{"id":62,"name":"approve","status":"waiting","labels":["aws-light"],"created_at":"2026-11-05T10:20:00Z"}]}`,
		// run 4 is queued with no jobs (a run GitHub never started): nothing waits for a runner
	}
	ciFakeGH(t, pages)
	got := ciTestTracker(t, `{"repos":["example-org/app"]}`).poll(time.Now(), true)
	if len(got.Queue) != 2 {
		t.Fatalf("queue: %+v", got.Queue)
	}
	a, b := got.Queue[0], got.Queue[1]
	if a.Job != "test" || a.ID != 52 || strings.Join(a.Labels, ",") != "self-hosted,aws-heavy" || a.Since != time.Date(2026, 11, 5, 10, 0, 0, 0, time.UTC).Unix() || a.Meta.PR != 8 {
		t.Fatalf("longest wait first, with its labels and run: %+v %+v", a, a.Meta)
	}
	if b.Job != "ship" || b.Meta.Workflow != "Deploy" || b.Since-a.Since != 20*60 {
		t.Fatalf("second: %+v", b)
	}
}
