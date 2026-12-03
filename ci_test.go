package main

import (
	"maps"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// ciTestTracker is a CI tracker on a settings file holding settings ("": no file), whose fetches run inline.
func ciTestTracker(t *testing.T, settings string) *ciTracker {
	t.Helper()
	path := filepath.Join(t.TempDir(), "ci.json")
	if settings != "" {
		if err := os.WriteFile(path, []byte(settings), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	c := newCITracker(config{ciCfg: path, home: t.TempDir()})
	c.spawn = func(f func()) { f() }
	return c
}

// ciFakeGitHub stands in for gh: it answers each path from pages (an empty list when it has none) and records the
// calls. A path with an ETag in etags answers 304 to a call that sends it.
type ciFakeGitHub struct {
	mu    sync.Mutex
	pages map[string]string
	etags map[string]string
	calls []string
}

// ciFakeGH puts a fake gh in place for the test.
func ciFakeGH(t *testing.T, pages map[string]string) *ciFakeGitHub {
	f := &ciFakeGitHub{pages: map[string]string{}, etags: map[string]string{}}
	maps.Copy(f.pages, pages) // a test may change its copy
	old := ciGH
	ciGH = f.answer
	t.Cleanup(func() { ciGH = old })
	return f
}

func (f *ciFakeGitHub) answer(path, etag string) (ciGHAnswer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, path+" etag="+etag)
	if etag != "" && etag == f.etags[path] {
		return ciGHAnswer{NotModified: true}, nil
	}
	body, ok := f.pages[path]
	if !ok {
		switch {
		case strings.Contains(path, "/runners"):
			body = `{"total_count":0,"runners":[]}`
		case strings.Contains(path, "/jobs"):
			body = `{"jobs":[]}`
		default:
			body = `{"workflow_runs":[]}`
		}
	}
	return ciGHAnswer{ETag: f.etags[path], Body: []byte(body)}, nil
}

// count is how many calls asked for a path containing s.
func (f *ciFakeGitHub) count(s string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if strings.Contains(c, s) {
			n++
		}
	}
	return n
}

// ciNoGH fails the test if anything asks GitHub.
func ciNoGH(t *testing.T) {
	old := ciGH
	ciGH = func(path, _ string) (ciGHAnswer, error) {
		t.Errorf("asked GitHub for %s", path)
		return ciGHAnswer{}, nil
	}
	t.Cleanup(func() { ciGH = old })
}

// ciNoAWS fails the test if anything runs the aws CLI.
func ciNoAWS(t *testing.T) {
	old := ciAWS
	ciAWS = func(args ...string) ([]byte, error) { t.Errorf("ran aws %v", args); return nil, nil }
	t.Cleanup(func() { ciAWS = old })
}

func TestCIConfigMissing(t *testing.T) {
	ciNoGH(t)
	ciNoAWS(t)
	c := ciTestTracker(t, "")
	got := c.poll(time.Now(), true)
	if got.Configured || got.Err != "" || got.Config != c.path || len(got.Runners) != 0 {
		t.Fatalf("a missing settings file is 'not configured', with no error: %+v", got)
	}
	os.WriteFile(c.path, []byte(`{"repos":["not a repo"]}`), 0o600)
	if got = c.poll(time.Now(), true); got.Configured || !strings.Contains(got.Err, `"not a repo"`) {
		t.Fatalf("a bad settings file must say why: %+v", got)
	}
}

func TestCIConfigReload(t *testing.T) {
	gh := ciFakeGH(t, nil)
	c := ciTestTracker(t, `{"repos":["example-org/app"]}`)
	now := time.Now()
	if got := c.poll(now, true); !got.Configured || got.Err != "" || gh.count("example-org/app/") == 0 {
		t.Fatalf("configured: %+v, calls %v", got, gh.calls)
	}
	os.WriteFile(c.path, []byte(`{"repos":["example-org/app","example-org/web"],"fleets":[{"label":"Build","match":"^build-"}]}`), 0o600)
	later := time.Now().Add(time.Second)
	os.Chtimes(c.path, later, later)
	c.poll(now.Add(5*time.Second), true) // new settings: asked again at once, not in a minute
	if gh.count("example-org/web/") == 0 || len(c.set.Fleets) != 1 || c.set.fleetOf("build-1") != "Build" || c.set.fleetOf("x") != "Other" {
		t.Fatalf("settings not re-read: %+v, calls %v", c.set, gh.calls)
	}
	os.WriteFile(c.path, []byte(`{"repos":[`), 0o600)
	os.Chtimes(c.path, later.Add(time.Second), later.Add(time.Second))
	if got := c.poll(now.Add(10*time.Second), true); got.Configured || !strings.Contains(got.Err, "CI settings") {
		t.Fatalf("a file that does not parse says so: %+v", got)
	}
}

func TestCIConfigIgnoredWhenInsecure(t *testing.T) {
	ciNoGH(t)
	home := t.TempDir()
	def := ciDefaultConfig(home)
	os.MkdirAll(filepath.Dir(def), 0o700)
	os.WriteFile(def, []byte(`{}`), 0o600)
	if c := newCITracker(config{home: home, insecure: true}); c.path != "" || c.poll(time.Now(), false).Configured {
		t.Fatal("a test panel read the owner's default CI settings")
	}
	if c := newCITracker(config{home: home}); !c.poll(time.Now(), false).Configured {
		t.Fatal("the panel itself must read its default settings")
	}
	if c := newCITracker(config{home: home, ciCfg: def, insecure: true}); !c.poll(time.Now(), false).Configured {
		t.Fatal("-ci-config naming the default path is read even by a test panel")
	}
	other := filepath.Join(t.TempDir(), "ci.json")
	os.WriteFile(other, []byte(`{}`), 0o600)
	if c := newCITracker(config{home: home, ciCfg: other, insecure: true}); !c.poll(time.Now(), false).Configured {
		t.Fatal("an explicit -ci-config is read even by a test panel")
	}
}

// ciRunnersPages is one repo with runners in two fleets and one in none, a busy one on a run with a PR.
var ciRunnersPages = map[string]string{
	"repos/example-org/app/actions/runners?per_page=100&page=1": `{"total_count":5,"runners":[
		{"name":"aws-ec2-be-1","status":"online","busy":true},{"name":"aws-ec2-be-2","status":"online","busy":false},
		{"name":"aws-prod-build-be-10","status":"online","busy":false},{"name":"aws-prod-build-be-2","status":"offline","busy":false},
		{"name":"stray-1","status":"online","busy":false}]}`,
	"repos/example-org/app/actions/runs?status=in_progress&per_page=100": `{"workflow_runs":[{"id":77,"run_attempt":1,"name":"CI",
		"display_title":"Speed up totals","event":"pull_request","head_branch":"feat/x","actor":{"login":"octocat"},"triggering_actor":{"login":"octocat"},
		"pull_requests":[{"number":12,"base":{"ref":"stage"}}]}]}`,
	"repos/example-org/app/actions/runs/77/jobs?per_page=100": `{"jobs":[{"id":901,"name":"test","runner_name":"aws-ec2-be-1","status":"in_progress",
		"started_at":"2026-11-05T10:00:00Z","created_at":"2026-11-05T09:59:00Z","labels":["self-hosted"],
		"steps":[{"name":"checkout","status":"completed","conclusion":"success"},{"name":"go test","status":"in_progress"},{"name":"upload","status":"queued"}]},
		{"id":902,"name":"lint","runner_name":"aws-ec2-be-2","status":"completed","conclusion":"success"}]}`,
}

func TestCIRunnersFleets(t *testing.T) {
	ciFakeGH(t, ciRunnersPages)
	c := ciTestTracker(t, `{"repos":["example-org/app"],"fleets":[{"label":"Stage host","match":"^aws-ec2-"},{"label":"Production build","match":"^aws-prod-build-"}]}`)
	got := c.poll(time.Now(), true)
	var names []string
	for _, r := range got.Runners {
		names = append(names, r.Fleet+":"+r.Name+"="+r.State)
	}
	want := "Stage host:aws-ec2-be-1=busy Stage host:aws-ec2-be-2=idle Production build:aws-prod-build-be-2=offline Production build:aws-prod-build-be-10=idle Other:stray-1=idle"
	if strings.Join(names, " ") != want {
		t.Fatalf("runners:\n%s\nwant\n%s", strings.Join(names, " "), want)
	}
	if len(got.Fleets) != 3 || got.Fleets[0] != (CIFleet{"Stage host", 1, 1, 0, 0}) || got.Fleets[1] != (CIFleet{"Production build", 0, 1, 1, 0}) || got.Fleets[2] != (CIFleet{"Other", 0, 1, 0, 0}) {
		t.Fatalf("fleets: %+v", got.Fleets)
	}
	b := got.Runners[0]
	if b.Job != "test" || b.JobID != 901 || b.Repo != "example-org/app" || b.Since != time.Date(2026, 11, 5, 10, 0, 0, 0, time.UTC).Unix() ||
		b.Meta == nil || b.Meta.PR != 12 || b.Meta.Base != "stage" || b.Meta.RunID != "77" || b.Meta.Workflow != "CI" || b.Meta.Title != "Speed up totals" {
		t.Fatalf("busy runner: %+v %+v", b, b.Meta)
	}
	if p := b.Progress; p == nil || p.Completed != 1 || p.Total != 3 || p.Status != "in_progress" || p.CheckedAt == 0 {
		t.Fatalf("step progress: %+v", p)
	}

	// GitHub stops answering: past ciStaleAfter nothing is busy or idle any more, as far as the page knows
	old := c.view(time.Now().Add(ciStaleAfter + time.Second))
	for _, r := range old.Runners {
		if r.State != "stale" || r.Job != "" || r.Seen == 0 {
			t.Fatalf("a runner GitHub has not listed for %v: %+v", ciStaleAfter, r)
		}
	}
	if old.Fleets[0] != (CIFleet{"Stage host", 0, 0, 0, 2}) || old.Fleets[2] != (CIFleet{"Other", 0, 0, 0, 1}) {
		t.Fatalf("stale fleets: %+v", old.Fleets)
	}
}

func TestCIPollsOnlyWithClients(t *testing.T) {
	gh := ciFakeGH(t, nil)
	var aws int
	old := ciAWS
	ciAWS = func(args ...string) ([]byte, error) { aws++; return []byte(`{}`), nil }
	t.Cleanup(func() { ciAWS = old })
	settings := `{"repos":["example-org/app"],"aws":[{"label":"Stage","profile":"example-stage","region":"us-east-2"}]`
	c := ciTestTracker(t, settings+`}`)
	t0 := time.Now()
	for i := 0; i < 30; i++ {
		c.poll(t0.Add(time.Duration(i)*time.Minute), false)
	}
	if len(gh.calls) != 0 || aws != 0 {
		t.Fatalf("nobody is looking and nobody gets notes: %d GitHub calls, %d aws runs", len(gh.calls), aws)
	}
	c.poll(t0, true)
	if gh.count("/runners") != 1 || gh.count("status=completed") != 1 || aws == 0 {
		t.Fatalf("a browser is connected: calls %v, aws %d", gh.calls, aws)
	}
	c.poll(t0.Add(30*time.Second), true)
	c.poll(t0.Add(61*time.Second), true)
	if gh.count("/runners") != 2 || gh.count("status=completed") != 1 {
		t.Fatalf("live every minute, finished every 2: %v", gh.calls)
	}

	// with notify, GitHub is asked without a browser too, but rarely, and AWS never
	gh = ciFakeGH(t, nil)
	c = ciTestTracker(t, settings+`,"notify":{"actors":["owner"]}}`)
	aws = 0
	c.poll(t0, false)
	c.poll(t0.Add(4*time.Minute), false)
	if gh.count("/runners") != 1 || gh.count("status=completed") != 1 {
		t.Fatalf("first look, then nothing for 5 minutes: %v", gh.calls)
	}
	c.poll(t0.Add(5*time.Minute), false)
	if gh.count("/runners") != 2 || gh.count("status=completed") != 1 {
		t.Fatalf("live every 5 minutes: %v", gh.calls)
	}
	c.poll(t0.Add(10*time.Minute), false)
	if gh.count("/runners") != 3 || gh.count("status=completed") != 2 || aws != 0 {
		t.Fatalf("finished every 10 minutes, AWS never: %v, aws %d", gh.calls, aws)
	}
}

// ciDonePages is one repo's finished runs: the owner's failed PR run, a teammate's failed run, and a teammate's
// run that the owner re-ran.
var ciDonePages = map[string]string{
	"repos/example-org/app/actions/runs?status=completed&per_page=100": `{"workflow_runs":[
		{"id":1,"run_attempt":1,"name":"CI","display_title":"Mine","event":"pull_request","head_branch":"feat/a","actor":{"login":"Owner"},"triggering_actor":{"login":"Owner"},"pull_requests":[{"number":5,"base":{"ref":"stage"}}]},
		{"id":2,"run_attempt":1,"name":"CI","display_title":"Theirs","event":"push","head_branch":"feat/b","actor":{"login":"teammate"},"triggering_actor":{"login":"teammate"},"pull_requests":[]},
		{"id":3,"run_attempt":2,"name":"Deploy","display_title":"Re-run","event":"push","head_branch":"main","actor":{"login":"teammate"},"triggering_actor":{"login":"owner"},"pull_requests":[]}]}`,
	"repos/example-org/app/actions/runs/1/jobs?per_page=100": `{"jobs":[{"id":11,"name":"test","runner_name":"aws-ec2-be-1","status":"completed","conclusion":"failure","started_at":"2026-11-05T10:00:00Z","completed_at":"2026-11-05T10:05:00Z"}]}`,
	"repos/example-org/app/actions/runs/2/jobs?per_page=100": `{"jobs":[{"id":21,"name":"test","runner_name":"aws-ec2-be-2","status":"completed","conclusion":"failure","started_at":"2026-11-05T11:00:00Z","completed_at":"2026-11-05T11:02:00Z"}]}`,
	"repos/example-org/app/actions/runs/3/jobs?per_page=100": `{"jobs":[{"id":31,"name":"ship","runner_name":"aws-ec2-be-1","status":"completed","conclusion":"failure","started_at":"2026-11-05T12:00:00Z","completed_at":"2026-11-05T12:01:00Z"}]}`,
}

func TestCINotifyOnlyOwnRuns(t *testing.T) {
	gh := ciFakeGH(t, ciDonePages)
	now := time.Date(2026, 11, 5, 13, 0, 0, 0, time.UTC)
	before := time.Date(2026, 11, 5, 9, 0, 0, 0, time.UTC) // a panel started before the fixtures' runs ended
	c := ciTestTracker(t, `{"repos":["example-org/app"]}`)
	c.start = before
	if got := c.poll(now, true); len(got.Recent) != 3 || len(got.Notify) != 0 {
		t.Fatalf("without notify nobody's runs raise notes: recent %d, notify %d", len(got.Recent), len(got.Notify))
	}
	c = ciTestTracker(t, `{"repos":["example-org/app"],"notify":{"actors":["OWNER"]}}`)
	c.start = before
	var ids []int64
	for _, j := range c.poll(now, true).Notify {
		ids = append(ids, j.ID)
	}
	if len(ids) != 2 || ids[0] != 31 || ids[1] != 11 {
		t.Fatalf("notify = the owner's runs and the run the owner re-ran: %v", ids)
	}

	// As server.tick runs it: GitHub answers in the background, so the notifier's first look (which primes it) has
	// nothing from GitHub. GitHub's first answer is history, the owner's old failures included, and raises no note;
	// of two failures that end after the panel started, the owner's raises exactly one and the teammate's none.
	c = ciTestTracker(t, `{"repos":["example-org/app"],"notify":{"actors":["owner"]}}`)
	c.start = time.Date(2026, 11, 5, 12, 30, 0, 0, time.UTC) // after the fixtures' runs ended
	var queued []func()
	c.spawn = func(f func()) { queued = append(queued, f) }
	answer := func() {
		for _, f := range queued {
			f()
		}
		queued = nil
	}
	n := newNotifier(filepath.Join(t.TempDir(), "notes.json"))
	said := func(TPane) string { return "" }
	look := func(at time.Time) { n.observe(at, Terminals{}, c.poll(at, true), Resources{}, said) }
	look(now)
	answer()
	look(now.Add(5 * time.Second))
	if len(n.Notes) != 0 {
		t.Fatalf("GitHub's first answer is history, not news: %+v", n.Notes)
	}
	list := "repos/example-org/app/actions/runs?status=completed&per_page=100"
	gh.mu.Lock()
	gh.pages[list] = strings.Replace(ciDonePages[list], "[", `[
		{"id":4,"run_attempt":1,"name":"CI","display_title":"Later","event":"push","head_branch":"feat/c","actor":{"login":"owner"},"triggering_actor":{"login":"owner"},"pull_requests":[]},
		{"id":5,"run_attempt":1,"name":"CI","display_title":"Theirs, later","event":"push","head_branch":"feat/d","actor":{"login":"teammate"},"triggering_actor":{"login":"teammate"},"pull_requests":[]},`, 1)
	gh.pages["repos/example-org/app/actions/runs/4/jobs?per_page=100"] = `{"jobs":[{"id":41,"name":"test","runner_name":"aws-ec2-be-1","status":"completed","conclusion":"failure","started_at":"2026-11-05T12:50:00Z","completed_at":"2026-11-05T13:01:00Z"}]}`
	gh.pages["repos/example-org/app/actions/runs/5/jobs?per_page=100"] = `{"jobs":[{"id":51,"name":"test","runner_name":"aws-ec2-be-2","status":"completed","conclusion":"failure","started_at":"2026-11-05T12:55:00Z","completed_at":"2026-11-05T13:01:30Z"}]}`
	gh.mu.Unlock()
	look(now.Add(2 * time.Minute))
	answer()
	look(now.Add(2*time.Minute + 5*time.Second))
	look(now.Add(2*time.Minute + 10*time.Second))
	var titles []string
	for _, x := range n.Notes {
		titles = append(titles, x.Title+" ("+x.Body+")")
	}
	if strings.Join(titles, ", ") != "CI failed: CI / test (example-org/app feat/c · Later)" {
		t.Fatalf("notes: %v", titles)
	}
}
