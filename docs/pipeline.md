# The deploy pipeline component (`cp:pipeline`)

A live card in a chat that shows a ship from a feature branch through stage to main: every stage, every GitHub
workflow run in it, each run's jobs and each job's steps, with start times and durations on one time axis.

The panel knows nothing about any particular deploy process. The agent that ships knows which runs belong to the
ship, so it keeps a small **spec file** listing the stages; the panel reads GitHub for the stages that point at it.

| Piece | File |
|---|---|
| Spec (schema, description, examples) | `web/components/pipeline.json` |
| Renderer | `web/parts/comp-pipeline.js`, `web/parts/pipeline.css` |
| Resolver and routes | `pipeline.go` (tests: `pipeline_test.go`, `testdata/pipeline/`) |

## How an agent uses it

1. At the start of the ship, write `~/.cache/control-panel/pipelines/<id>.json` with every planned stage in state
   `wait`.
2. Send the block once:

   ````
   ```cp:pipeline
   {"src": "~/.cache/control-panel/pipelines/<id>.json"}
   ```
   ````

3. As the ship goes on, rewrite the file (write a temporary file, then rename it). Add to each stage what GitHub
   needs to find its runs, and set `state`, `startedAt` and `endedAt` on the stages done by hand.

The block can also carry the stages inline (`{"title": …, "stages": […]}`) for a finished ship; it is then
resolved through `POST /api/pipeline`.

## The spec

```json
{"title": "Ship v1.4.0: invoice rounding",
 "stages": [
  {"id": "preflight", "label": "Preflight", "state": "done", "startedAt": "2026-01-10T09:50:00Z", "endedAt": "2026-01-10T09:58:30Z"},
  {"id": "stage-merge", "label": "Merge into stage", "repo": "example-org/example-repo", "sha": "0123456789abcdef0123456789abcdef01234567", "branch": "stage"},
  {"id": "rc-tag", "label": "Candidate tag", "repo": "example-org/example-repo", "workflow": "version-tag.yml", "branch": "v1.4.0-rc.1"},
  {"id": "release", "label": "Release run", "repo": "example-org/example-infra", "run": 123456789},
  {"id": "prove", "label": "Prove it live", "state": "wait"}]}
```

A stage is a **GitHub stage** when it has `repo` and one of:

| Field | Runs shown |
|---|---|
| `sha` | every workflow run for that commit (a short sha is expanded once through the commits API). `branch` keeps only the runs on that branch or tag; `after` only the runs created at or after that time. |
| `run` | that one run |
| `workflow` | the newest run of that workflow (file name such as `release.yml`, id, or its display name) created at or after `after`, on `branch` when given |

Every other stage is a **manual stage**: it keeps the `state` (`wait` by default), `startedAt` and `endedAt` it is
given. `note` and `url` (https only) show on every stage. Times are ISO 8601; one with no zone
(`2026-01-10T09:50:00`, as Python's `utcnow().isoformat()` writes it) is read as UTC. A stage is decoded strictly:
an unknown stage field, a bad pattern, a `repo` with a `.` or `..` part, an `id` used twice, a `run` below 1 or a
bad time is a 400 that names the field, for example `stages[2].sha: must be a commit sha`. A stage with no `id`
gets `_<its position>`, which no given id can be. The top level is open, as in the schema, so the file may carry
fields of its own beside `title` and `stages`.

## What the panel answers

`GET /api/pipeline?path=<spec>` (the path goes through the Files roots, home and `/tmp`, and must end in `.json`)
and `POST /api/pipeline` (an inline spec, at most 64 KB) answer:

```
{title, live, updatedAt, error?,
 stages:[{id, label, state, startedAt, endedAt, note, url, error?,
   runs:[{id, workflow, name, url, event, state, startedAt, endedAt,
     jobs:[{id, name, state, url, runner, startedAt, endedAt, steps:[{name, state, startedAt, endedAt}]}]}]}]}
```

- Times are RFC 3339 in UTC, or empty.
- A spec file that does not exist yet, at a path inside the roots, is a 200 waiting card:
  `{live: true, waiting: true, stages: []}`. The agent sends the block before it writes the file, and a 404 on
  every poll would be a console error each time.
- A GitHub stage's state comes from its runs: `fail` when any run failed or was cancelled, `run` when any is queued
  or running, `skip` when all were skipped, else `done`. Until a run is found it keeps the spec's own state, so a
  commit that starts no workflow can be marked `skip` or `done` by the agent.
- A run ends when its last job ended. A queued job has no start time.
- `live` is true while some stage is `wait` or `run`.
- A GitHub error (a 404, `gh` missing, a timeout) is that stage's `error`; the other stages still resolve, and the
  stage keeps what was cached before.

## GitHub budget

The owner's token is shared with the PR cards, the CI page and the owner's own `gh`, so the resolver is careful:

- Calls go through `gh api` (`pipelineGH`), only while a card polls. There is no background loop.
- A finished run whose jobs have all finished is kept for good (the least recently used of 500 are dropped).
- An unfinished run and its jobs are read at most every 15 s.
- A commit's or a workflow's listing is repeated at most every 10 s. A workflow's listing stops once its run has
  finished; a commit's once all its runs finished at least two minutes before the listing, because a workflow
  started by another one's completion appears seconds later under the same commit.
- A listing that finds no run is repeated every minute once it has found none for five minutes, and never again
  once the agent marks the stage `skip` or `done` (a commit with no workflows, or a merge whose push GitHub never
  sent).
- A call that failed (a 404, an unknown workflow name, a short sha not pushed yet, an expired `gh` login) is not
  made again before the same 10 s or 15 s has passed; its error is served meanwhile, so a failing stage costs no
  more than a working one.
- A finished run dropped from the cache while its commit's listing is still kept is read again by id.
- At most 600 calls in any hour. Above that the cached card is served with
  `error: "GitHub budget reached, retrying in N min"`.

## The card

- Header: the overall state orb, the title, when the ship started (local time) and how long it has taken, counting
  up while it is live.
- One row per stage: state, label and note, start time, duration (counting up while it runs) and a bar on the
  card's shared time axis.
- A GitHub stage opens into its runs, each run into its jobs (with the runner), each job into its steps (start,
  duration, state). A row with a page on GitHub carries a small link icon beside its label. A click anywhere else on
  the row opens it; for the keyboard the toggle is the caret and label (a button with `aria-expanded`), so the link
  is never inside the button.
- On a phone the card keeps the label and the duration only; the start time and the bars need a wider screen.
- Rows that hold a failed step open by themselves; rows the owner opens or closes stay that way across updates. A
  row's id carries its stage's and run's, so a run shown in two stages opens in one only.
- A poll that brings nothing new leaves the rows as they are. When it does redraw them, the focus goes back to the
  same row or link without scrolling the chat.
- Polling: every 5 s while the card is live, every 60 s for ten minutes after it ends, then never. A tick is
  skipped while the card is off the page or the tab is hidden. Before the spec file exists the card says it is
  waiting for it and checks every 5 s for ten minutes.

## Known limits

- A run that is re-run after it was cached as finished is not seen again unless it appears in a commit listing
  that has not settled yet. Point the stage at the new attempt (or a new `after`) to see it.
- Only the first 100 jobs of a run are read.
- One lock covers a whole resolve, GitHub calls included, so polls from several cards wait for each other. The cost
  shows on a cold cache (after a panel restart): a 12-run ship reads about 30 calls one after another, about 11 s,
  then about 4 ms once cached, and a chat that holds several past ships paints their cards one after another.
