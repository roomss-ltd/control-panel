package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The AWS hosts the CI runners live on, one card per account in the settings: the account id, and for each EC2
// instance the filters pick, its state, whether its SSM agent pings, its CPU and its ExpiresAt tag. Read with the
// aws CLI and the account's profile, at most once a minute and only while a browser is connected. Each account
// fails alone; a lapsed SSO login says how to renew it instead of the CLI's error.

// ciAWSAccount is one AWS account in the settings: the aws CLI profile and region to ask, and the EC2 filters that
// pick its runner hosts.
type ciAWSAccount struct {
	Label   string        `json:"label"`
	Profile string        `json:"profile"`
	Region  string        `json:"region"`
	Filters []ciAWSFilter `json:"filters"`
}

// ciAWSFilter is one EC2 describe-instances filter, as the aws CLI takes it in JSON.
type ciAWSFilter struct {
	Name   string   `json:"Name"`
	Values []string `json:"Values"`
}

// CIAccount is one AWS account's card on the CI page.
type CIAccount struct {
	Label     string   `json:"label"`
	Profile   string   `json:"profile"`
	Region    string   `json:"region"`
	Account   string   `json:"account,omitempty"`
	Hosts     []CIHost `json:"hosts"`
	Err       string   `json:"err,omitempty"`
	CheckedAt int64    `json:"checkedAt,omitempty"` // 0: not asked yet
}

// CIHost is one EC2 instance that runs CI runners.
type CIHost struct {
	ID       string   `json:"id"`
	Name     string   `json:"name,omitempty"`
	Type     string   `json:"type"`
	State    string   `json:"state"` // pending, running, stopping, stopped, …
	Launched int64    `json:"launched,omitempty"`
	SSM      string   `json:"ssm"`           // the SSM agent's ping: Online, ConnectionLost, Inactive; "" not registered
	CPU      *float64 `json:"cpu,omitempty"` // CPUUtilization, the last 5-minute average; nil: no datapoint yet
	Expires  int64    `json:"expires,omitempty"`
	Expired  bool     `json:"expired,omitempty"` // its ExpiresAt tag is in the past
}

// ciAWSState is one account's last read and whether a read is running.
type ciAWSState struct {
	busy bool
	at   time.Time
	acct CIAccount
}

// ciAWS runs the aws CLI with args (20 s at most) and returns what it printed. Tests replace it.
var ciAWS = func(args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "aws", args...)
	cmd.Env = append(cleanEnv(os.Environ()), "AWS_PAGER=")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	b, err := cmd.Output()
	if err != nil {
		if s := strings.TrimSpace(stderr.String()); s != "" {
			return nil, errors.New(s)
		}
		return nil, err
	}
	return b, nil
}

// key names an account's state: the same label, profile and region keep it across a settings reload.
func (a ciAWSAccount) key() string { return a.Label + "\x00" + a.Profile + "\x00" + a.Region }

// kickAWSLocked returns a read for each account last read a minute ago or more, and not being read now.
func (c *ciTracker) kickAWSLocked(now time.Time) []func() {
	var fs []func()
	for _, a := range c.set.AWS {
		st := c.aws[a.key()]
		if st == nil {
			st = &ciAWSState{}
			c.aws[a.key()] = st
		}
		if st.busy || now.Sub(st.at) < time.Minute {
			continue
		}
		st.busy, st.at = true, now
		account := st.acct.Account
		fs = append(fs, func() {
			acct := ciAWSRead(a, account, time.Now())
			c.mu.Lock()
			st.busy, st.acct = false, acct
			c.mu.Unlock()
		})
	}
	return fs
}

// viewAWSLocked adds a card per configured account, with its expiry warnings as of now.
func (c *ciTracker) viewAWSLocked(now time.Time, out *CI) {
	out.Accounts = []CIAccount{}
	for _, a := range c.set.AWS {
		acct := CIAccount{Label: a.Label, Profile: a.Profile, Region: a.Region}
		if st := c.aws[a.key()]; st != nil && st.acct.CheckedAt != 0 {
			acct = st.acct
		}
		acct.Hosts = append([]CIHost{}, acct.Hosts...)
		for i := range acct.Hosts {
			acct.Hosts[i].Expired = acct.Hosts[i].Expires > 0 && now.Unix() > acct.Hosts[i].Expires
		}
		out.Accounts = append(out.Accounts, acct)
	}
}

// ciAWSRead reads one account: its id (once: account is what an earlier read found), its hosts, their SSM ping
// and their CPU. A failure keeps what was read before it and says why.
func ciAWSRead(a ciAWSAccount, account string, now time.Time) CIAccount {
	out := CIAccount{Label: a.Label, Profile: a.Profile, Region: a.Region, Account: account, Hosts: []CIHost{}, CheckedAt: now.Unix()}
	run := func(args ...string) ([]byte, error) {
		return ciAWS(append(args, "--profile", a.Profile, "--region", a.Region, "--output", "json")...)
	}
	fail := func(err error) CIAccount {
		out.Err = ciAWSError(a.Profile, err)
		return out
	}
	if out.Account == "" {
		var id struct{ Account string }
		if err := ciAWSJSON(run, &id, "sts", "get-caller-identity"); err != nil {
			return fail(err)
		}
		out.Account = id.Account
	}
	args := []string{"ec2", "describe-instances"}
	if len(a.Filters) > 0 {
		f, _ := json.Marshal(a.Filters)
		args = append(args, "--filters", string(f))
	}
	var ec2 struct {
		Reservations []struct {
			Instances []struct {
				InstanceID   string `json:"InstanceId"`
				InstanceType string
				LaunchTime   time.Time
				State        struct{ Name string }
				Tags         []struct{ Key, Value string }
			}
		}
	}
	if err := ciAWSJSON(run, &ec2, args...); err != nil {
		return fail(err)
	}
	var ids []string
	for _, r := range ec2.Reservations {
		for _, in := range r.Instances {
			h := CIHost{ID: in.InstanceID, Type: in.InstanceType, State: in.State.Name, Launched: in.LaunchTime.Unix()}
			for _, t := range in.Tags {
				switch t.Key {
				case "Name":
					h.Name = trunc(t.Value, 100)
				case "ExpiresAt":
					if at, err := time.Parse(time.RFC3339, t.Value); err == nil {
						h.Expires = at.Unix()
					}
				}
			}
			out.Hosts = append(out.Hosts, h)
			ids = append(ids, in.InstanceID)
		}
	}
	if len(ids) == 0 {
		return out
	}
	var ssm struct {
		InstanceInformationList []struct {
			InstanceID string `json:"InstanceId"`
			PingStatus string
		}
	}
	f, _ := json.Marshal([]map[string]any{{"Key": "InstanceIds", "Values": ids}})
	if err := ciAWSJSON(run, &ssm, "ssm", "describe-instance-information", "--filters", string(f)); err != nil {
		return fail(err)
	}
	for _, s := range ssm.InstanceInformationList {
		for i := range out.Hosts {
			if out.Hosts[i].ID == s.InstanceID {
				out.Hosts[i].SSM = s.PingStatus
			}
		}
	}
	var queries []map[string]any
	for i, id := range ids {
		queries = append(queries, map[string]any{"Id": "c" + strconv.Itoa(i), "MetricStat": map[string]any{
			"Metric": map[string]any{"Namespace": "AWS/EC2", "MetricName": "CPUUtilization", "Dimensions": []map[string]string{{"Name": "InstanceId", "Value": id}}},
			"Period": 300, "Stat": "Average"}})
	}
	q, _ := json.Marshal(queries)
	var cw struct {
		MetricDataResults []struct {
			ID     string `json:"Id"`
			Values []float64
		}
	}
	if err := ciAWSJSON(run, &cw, "cloudwatch", "get-metric-data", "--metric-data-queries", string(q), "--scan-by", "TimestampDescending",
		"--start-time", now.Add(-20*time.Minute).UTC().Format(time.RFC3339), "--end-time", now.UTC().Format(time.RFC3339)); err != nil {
		return fail(err)
	}
	for _, r := range cw.MetricDataResults {
		i, err := strconv.Atoi(strings.TrimPrefix(r.ID, "c"))
		if err == nil && i >= 0 && i < len(out.Hosts) && len(r.Values) > 0 {
			v := r.Values[0] // newest first
			out.Hosts[i].CPU = &v
		}
	}
	return out
}

// ciAWSJSON runs an aws command and decodes its JSON into v.
func ciAWSJSON(run func(...string) ([]byte, error), v any, args ...string) error {
	b, err := run(args...)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}

// ciSSORe matches the aws CLI's ways of saying that a profile's SSO login has lapsed or was never made.
var ciSSORe = regexp.MustCompile(`(?i)token has expired|sso session.*(expired|invalid)|error loading sso token`)

// ciAWSError is what an account's card says about a failed read: how to log in again for a lapsed SSO session,
// else the CLI's own message.
func ciAWSError(profile string, err error) string {
	if ciSSORe.MatchString(err.Error()) {
		return "SSO expired: run aws sso login --profile " + profile
	}
	return trunc(err.Error(), 300)
}
