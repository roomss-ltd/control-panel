# The CI page

The CI page shows the self-hosted GitHub Actions runners of a few repositories and the AWS hosts they run on. It
asks GitHub (through `gh`) what the runners are doing and AWS (through the `aws` CLI) how the hosts are. It reads
nothing from the machine the panel runs on, and it changes nothing: there are no actions on this page.

From top to bottom:

- **Accounts**: one card per AWS account, with its account id and region, and each runner host the filters pick:
  its name, instance id and type, EC2 state, the SSM agent's ping, CPU (the last 5-minute average from CloudWatch)
  and when it was launched. A host whose `ExpiresAt` tag is in the past gets a warning.
- **Runner fleets**: the runners grouped by name into the fleets of the settings (the rest under "Other"), with
  busy, idle and offline counts. A busy runner shows its job: repository, workflow, job, branch or pull request,
  how long it has run, and its steps (how many are done, the one running now, and the full list). When GitHub has
  not answered for a repository in 3 minutes (`gh` fails, or the budget is used up), that repository's runners
  show as stale, with when GitHub last answered, and count as neither busy nor idle.
- **Queue**: the jobs waiting for a runner, with the labels they ask for and how long they have waited.
- **Recent**: the newest 30 jobs that finished across the repositories: result, workflow and job, repository, branch
  or pull request, runner, who started the run, how long it took and when it ended. Above the list, a chip per
  repository says when its last job ended and narrows the list to that repository's last 30 jobs, so a quiet
  repository's jobs stay one click away next to a busy one.
- **Totals** for the last 24 hours and 7 days, and **By workflow** over the 7 days. After a start the panel
  fills in the week a few runs at a time (below); until it has, the tiles say from when they are complete
  ("since 14:05") instead of "24 h", and add "(filling in)" to the week.
- In small print, how many GitHub calls the page used in the last hour.

## Settings

The page reads one JSON file, `~/.config/control-panel/ci.json` by default (the `-ci-config` flag names another).
It is re-read within seconds when it changes. Without it the page says how to write it; that is not an error.

```json
{
  "repos": ["example-org/app", "example-org/infra"],
  "fleets": [
    {"label": "Stage host", "match": "^aws-ec2-"},
    {"label": "Production · build", "match": "^aws-production-build-"}
  ],
  "aws": [
    {"label": "Stage", "profile": "example-stage", "region": "us-east-2",
     "filters": [{"Name": "tag:Purpose", "Values": ["github-runner"]}]}
  ],
  "notify": {"actors": ["example-user"]}
}
```

| Key | Meaning |
|---|---|
| `repos` | `owner/name` of each repository whose runners and runs to show. Runners are registered per repository. |
| `fleets` | Runner groups: a runner belongs to the first fleet whose `match` (a Go regular expression) matches its name, else to "Other". |
| `aws` | AWS accounts: the `aws` CLI `profile` and `region` to use, and the EC2 `filters` (as `aws ec2 describe-instances --filters` takes them in JSON) that pick the runner hosts. Without filters, every instance in the region is listed. |
| `notify.actors` | GitHub logins whose failed runs raise a "CI failed" note (the run's actor, or whoever re-ran it), for jobs that end while the panel runs: a restart never announces old failures again. Leave it out and no CI failure raises a note, so a teammate's failure never pings you. |

A test panel (one started with `-insecure-no-access`) does not read the settings unless `-ci-config` names a file
(the default path too), so it never asks GitHub or AWS on its own.

## How often it asks, and what it costs

- **GitHub**, only while a browser has the panel open: each repository's runners and its in-progress and queued
  runs' jobs every minute, and its newest 30 completed runs every 2 minutes. A finished run's jobs are fetched
  once and kept for the week (and a repository's last 30 runs past it, for Recent). With no browser open, it asks
  only if `notify` names someone, every 5 and 10 minutes, so the notes keep working.
- **Filling in the week.** The newest 30 runs cover an hour or so of a busy repository, so while a browser is
  open each 2-minute round also lists older finished runs (by creation time, 100 to a call) and fetches their jobs,
  at most 60 calls a round: the last 24 hours of every repository first, then the rest of the week. It stops for
  the hour once the page's calls reach 900, leaving the rest of the budget to the live lists. A day of a few
  hundred runs takes about a quarter of an hour; a week of a few thousand, some hours. If more than 30 runs finish
  between two looks (nobody had the page open), it fills in again from under the newest page.
- Lists go out with the `ETag` of their last answer; GitHub's "not modified" answer costs no quota and reuses it.
  Every other call counts against a cap of **1,200 calls per rolling hour**; past it the page says "GitHub budget
  reached" and catches up as the calls age out. The token's 5,000 calls an hour are shared with the rest of the
  panel and with your own `gh`.
- **AWS**, only while a browser has the panel open, at most once a minute per account: `sts get-caller-identity`
  (once, for the account id), `ec2 describe-instances`, `ssm describe-instance-information` and
  `cloudwatch get-metric-data`. Each account fails alone and its card says why.

## AWS logins

With an SSO profile, the card says **SSO expired: run aws sso login --profile &lt;profile&gt;** once the login lapses;
run that on the machine the panel runs on. For a page that stays live, give the panel a profile of its own with
read-only rights: `ec2:DescribeInstances`, `ssm:DescribeInstanceInformation`, `cloudwatch:GetMetricData` and
`sts:GetCallerIdentity`.
