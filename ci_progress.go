package main

import (
	"strconv"
	"time"
)

// GitHub Actions runs and jobs as the REST API returns them, and how the CI page reads them: a busy runner's job
// with its step progress, a queued job's wait, a finished job's result.

// CIJobStep is one step of a job. Only public job metadata is exposed, never logs, commands or environment values.
type CIJobStep struct {
	Name       string    `json:"name"`
	Status     string    `json:"status"`
	Conclusion string    `json:"conclusion,omitempty"`
	Started    time.Time `json:"started_at"`
	Completed  time.Time `json:"completed_at"`
}

// ciGitHubJob is one job of a GitHub Actions run, as GitHub reports it.
type ciGitHubJob struct {
	ID         int64       `json:"id"`
	Name       string      `json:"name"`
	Runner     string      `json:"runner_name"`
	Status     string      `json:"status"` // queued, in_progress, completed (also waiting, pending, requested)
	Conclusion string      `json:"conclusion"`
	Labels     []string    `json:"labels"`
	Created    time.Time   `json:"created_at"`
	Started    time.Time   `json:"started_at"`
	Completed  time.Time   `json:"completed_at"`
	Steps      []CIJobStep `json:"steps"`
}

// ciGitHubRun is one workflow run, as GitHub's list of runs reports it.
type ciGitHubRun struct {
	ID         int64     `json:"id"`
	Attempt    int       `json:"run_attempt"`
	Created    time.Time `json:"created_at"`
	Name       string    `json:"name"`
	Title      string    `json:"display_title"`
	Event      string    `json:"event"`
	HeadBranch string    `json:"head_branch"`
	Actor      struct {
		Login string `json:"login"`
	} `json:"actor"`
	Triggerer struct {
		Login string `json:"login"`
	} `json:"triggering_actor"`
	PRs []struct {
		Number int `json:"number"`
		Base   struct {
			Ref string `json:"ref"`
		} `json:"base"`
	} `json:"pull_requests"`
}

// CIJobProgress is how far a running job has got: its steps and how many are completed.
type CIJobProgress struct {
	CheckedAt int64       `json:"checkedAt"`
	Status    string      `json:"status"`
	Steps     []CIJobStep `json:"steps,omitempty"`
	Completed int         `json:"completed"`
	Total     int         `json:"total"`
}

// meta is the run's context for each of its jobs.
func (r ciGitHubRun) meta(repo string) *JobMeta {
	m := &JobMeta{Repo: repo, Branch: trunc(r.HeadBranch, 120), Workflow: trunc(r.Name, 80), Event: trunc(r.Event, 40),
		RunID: strconv.FormatInt(r.ID, 10), Actor: trunc(r.Actor.Login, 60), Title: trunc(r.Title, 200)}
	if r.Triggerer.Login != r.Actor.Login {
		m.Trigger = trunc(r.Triggerer.Login, 60)
	}
	if len(r.PRs) > 0 {
		m.PR, m.Base = r.PRs[0].Number, trunc(r.PRs[0].Base.Ref, 120)
	}
	return m
}

// progress is a running job's steps and how many of them are done, as GitHub said at checked.
func (j ciGitHubJob) progress(checked time.Time) *CIJobProgress {
	p := &CIJobProgress{CheckedAt: checked.Unix(), Status: j.Status, Steps: j.Steps, Total: len(j.Steps)}
	for _, s := range j.Steps {
		if s.Status == "completed" {
			p.Completed++
		}
	}
	return p
}

// queued says whether the job waits for a runner (not for an approval, a dependency or a finished one).
func (j ciGitHubJob) queued() bool {
	return j.Status == "queued" || j.Status == "pending" || j.Status == "requested"
}

// ciResults maps the conclusions the CI page counts to its result names. A skipped job never ran and a neutral
// one has no verdict: neither is a job the page shows.
var ciResults = map[string]string{"success": "Succeeded", "failure": "Failed", "timed_out": "Failed", "startup_failure": "Failed", "cancelled": "Canceled"}

// ciFinished maps a completed run's jobs to Jobs, leaving out the ones that never ran.
func ciFinished(repo string, run ciGitHubRun, jobs []ciGitHubJob) []Job {
	var out []Job
	m := run.meta(repo)
	for _, j := range jobs {
		res, ok := ciResults[j.Conclusion]
		if j.Status != "completed" || !ok {
			continue
		}
		start := j.Started
		if start.IsZero() {
			start = j.Created
		}
		end := max(j.Completed.Unix(), start.Unix())
		out = append(out, Job{Runner: trunc(j.Runner, 100), Name: trunc(j.Name, 200), Result: res, Start: start.Unix(), End: end, ID: j.ID, Meta: m})
	}
	return out
}
