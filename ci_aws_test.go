package main

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

// ciFakeAWS stands in for the aws CLI: answer gets the profile and the command (service and operation) and the
// whole argv, and returns what the CLI would print. It records every run.
type ciFakeAWS struct {
	mu   sync.Mutex
	runs []string
}

// ciFakeAWSWith puts a fake aws CLI in place for the test.
func ciFakeAWSWith(t *testing.T, answer func(profile, cmd string, args []string) (string, error)) *ciFakeAWS {
	f := &ciFakeAWS{}
	old := ciAWS
	ciAWS = func(args ...string) ([]byte, error) {
		profile := ""
		for i, a := range args {
			if a == "--profile" && i+1 < len(args) {
				profile = args[i+1]
			}
		}
		cmd := args[0] + " " + args[1]
		f.mu.Lock()
		f.runs = append(f.runs, profile+" "+cmd)
		f.mu.Unlock()
		out, err := answer(profile, cmd, args)
		return []byte(out), err
	}
	t.Cleanup(func() { ciAWS = old })
	return f
}

// count is how many runs were cmd for profile.
func (f *ciFakeAWS) count(profile, cmd string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, r := range f.runs {
		if r == profile+" "+cmd {
			n++
		}
	}
	return n
}

// ciAWSFixture answers like an account with two runner hosts: a running one with an SSM agent and CPU data
// (expiring at expires), and a stopped one with neither.
func ciAWSFixture(account, expires string) func(string, string, []string) (string, error) {
	return func(_, cmd string, args []string) (string, error) {
		switch cmd {
		case "sts get-caller-identity":
			return `{"UserId":"X","Account":"` + account + `","Arn":"arn:aws:sts::` + account + `:assumed-role/x/y"}`, nil
		case "ec2 describe-instances":
			return `{"Reservations":[{"Instances":[
				{"InstanceId":"i-0aaa","InstanceType":"m7i.2xlarge","LaunchTime":"2026-11-05T02:50:34+00:00","State":{"Code":16,"Name":"running"},
				 "Tags":[{"Key":"Name","Value":"ci-runner"},{"Key":"ExpiresAt","Value":"` + expires + `"},{"Key":"Purpose","Value":"github-runner"}]}]},
				{"Instances":[{"InstanceId":"i-0bbb","InstanceType":"m8i.8xlarge","LaunchTime":"2026-11-04T00:00:00+00:00","State":{"Code":80,"Name":"stopped"},"Tags":[]}]}]}`, nil
		case "ssm describe-instance-information":
			return `{"InstanceInformationList":[{"InstanceId":"i-0aaa","PingStatus":"Online","LastPingDateTime":"2026-11-05T10:00:00+00:00"}]}`, nil
		case "cloudwatch get-metric-data":
			return `{"MetricDataResults":[{"Id":"c0","Label":"i-0aaa","Timestamps":["2026-11-05T10:00:00+00:00","2026-11-05T09:55:00+00:00"],"Values":[12.5,40],"StatusCode":"Complete"},
				{"Id":"c1","Label":"i-0bbb","Timestamps":[],"Values":[],"StatusCode":"Complete"}],"Messages":[]}`, nil
		}
		return "", errors.New("unexpected aws " + strings.Join(args, " "))
	}
}

const ciTwoAccounts = `{"aws":[
	{"label":"Stage","profile":"example-stage","region":"us-east-2","filters":[{"Name":"tag:Purpose","Values":["github-runner"]}]},
	{"label":"Production","profile":"example-production","region":"us-east-2","filters":[{"Name":"tag:component","Values":["ci-host","ci-build"]}]}]}`

func TestCIAWSHosts(t *testing.T) {
	var argv [][]string
	fixture := ciAWSFixture("111111111111", "2099-01-01T00:00:00Z")
	aws := ciFakeAWSWith(t, func(p, cmd string, args []string) (string, error) {
		argv = append(argv, args)
		return fixture(p, cmd, args)
	})
	c := ciTestTracker(t, `{"aws":[{"label":"Stage","profile":"example-stage","region":"us-east-2","filters":[{"Name":"tag:Purpose","Values":["github-runner"]}]}]}`)
	now := time.Date(2026, 11, 5, 10, 2, 0, 0, time.UTC)
	got := c.poll(now, true)
	if len(got.Accounts) != 1 {
		t.Fatalf("accounts: %+v", got.Accounts)
	}
	a := got.Accounts[0]
	if a.Label != "Stage" || a.Account != "111111111111" || a.Region != "us-east-2" || a.Err != "" || a.CheckedAt == 0 || len(a.Hosts) != 2 {
		t.Fatalf("account: %+v", a)
	}
	h := a.Hosts[0]
	if h.ID != "i-0aaa" || h.Name != "ci-runner" || h.Type != "m7i.2xlarge" || h.State != "running" || h.SSM != "Online" ||
		h.CPU == nil || *h.CPU != 12.5 || h.Launched != time.Date(2026, 11, 5, 2, 50, 34, 0, time.UTC).Unix() || h.Expired || h.Expires == 0 {
		t.Fatalf("running host: %+v", h)
	}
	if h := a.Hosts[1]; h.State != "stopped" || h.SSM != "" || h.CPU != nil || h.Expires != 0 {
		t.Fatalf("stopped host: %+v", h)
	}
	for _, args := range argv {
		s := strings.Join(args, " ")
		if !strings.Contains(s, "--profile example-stage --region us-east-2 --output json") {
			t.Fatalf("argv: %q", s)
		}
		if args[1] == "describe-instances" && !strings.Contains(s, `--filters [{"Name":"tag:Purpose","Values":["github-runner"]}]`) {
			t.Fatalf("filters: %q", s)
		}
	}
	c.poll(now.Add(30*time.Second), true)
	c.poll(now.Add(61*time.Second), true)
	if aws.count("example-stage", "ec2 describe-instances") != 2 || aws.count("example-stage", "sts get-caller-identity") != 1 {
		t.Fatalf("at most once a minute, the account id once: %v", aws.runs)
	}
}

func TestCIAWSAccountFailsAlone(t *testing.T) {
	ok := ciAWSFixture("111111111111", "2099-01-01T00:00:00Z")
	ciFakeAWSWith(t, func(p, cmd string, args []string) (string, error) {
		if p == "example-production" && cmd == "ec2 describe-instances" {
			return "", errors.New("An error occurred (UnauthorizedOperation) when calling the DescribeInstances operation: not authorized")
		}
		return ok(p, cmd, args)
	})
	got := ciTestTracker(t, ciTwoAccounts).poll(time.Now(), true)
	stage, prod := got.Accounts[0], got.Accounts[1]
	if stage.Err != "" || len(stage.Hosts) != 2 {
		t.Fatalf("stage: %+v", stage)
	}
	if !strings.Contains(prod.Err, "UnauthorizedOperation") || len(prod.Hosts) != 0 || prod.Account != "111111111111" || prod.Label != "Production" {
		t.Fatalf("production fails alone, saying why: %+v", prod)
	}
}

func TestCIAWSSSOExpired(t *testing.T) {
	for _, msg := range []string{
		"Error when retrieving token from sso: Token has expired and refresh failed",
		"The SSO session associated with this profile has expired or is otherwise invalid. To refresh this SSO session run aws sso login with the corresponding profile.",
		"Error loading SSO Token: Token for example does not exist",
	} {
		ciFakeAWSWith(t, func(p, cmd string, args []string) (string, error) {
			if p == "example-stage" {
				return "", errors.New(msg)
			}
			return ciAWSFixture("222222222222", "2099-01-01T00:00:00Z")(p, cmd, args)
		})
		got := ciTestTracker(t, ciTwoAccounts).poll(time.Now(), true)
		if got.Accounts[0].Err != "SSO expired: run aws sso login --profile example-stage" || got.Accounts[1].Err != "" {
			t.Fatalf("%q: %+v", msg, got.Accounts)
		}
	}
}

func TestCIExpiryWarning(t *testing.T) {
	ciFakeAWSWith(t, ciAWSFixture("111111111111", "2026-11-06T21:31:30Z"))
	c := ciTestTracker(t, ciTwoAccounts)
	before := time.Date(2026, 11, 6, 21, 0, 0, 0, time.UTC)
	if h := c.poll(before, true).Accounts[0].Hosts[0]; h.Expired || h.Expires != time.Date(2026, 11, 6, 21, 31, 30, 0, time.UTC).Unix() {
		t.Fatalf("not yet expired: %+v", h)
	}
	if h := c.poll(before.Add(time.Hour), true).Accounts[0].Hosts[0]; !h.Expired {
		t.Fatalf("its ExpiresAt has passed: %+v", h)
	}
	if h := c.poll(before.Add(time.Hour), true).Accounts[0].Hosts[1]; h.Expired {
		t.Fatalf("a host with no ExpiresAt never expires: %+v", h)
	}
}
