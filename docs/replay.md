# Replay cards (`cp:replay`)

The `replay` component shows the live card of a rewind run inside a chat: one case or a benchmark, turn by turn
(an **eval card**), or a long run of many tasks on one time line (a **run card**). The rewind tools already write
these cards as JSON files; the panel only reads them.

| File | What it is |
|---|---|
| `web/components/replay.json` | the spec: schema, description, examples (it is taught to Claude through the `cp-components` skill) |
| `web/parts/comp-replay.js` | the renderer and the file tail (a `CPC_PARTS` part, `mount` and `unmount`) |
| `web/parts/replay.css` | the cards' look |
| `web/parts/comp-graph.js`, `web/parts/graph.css` | the branch graph down an open case (shared with `cp:pipeline`; tests in `graph_test.js`) |
| `testdata/replay/*.json` | made-up finished cards: one case, a benchmark of four, a run |
| `scripts/replay-frames.mjs` | plays a finished card back into a file frame by frame, as a running producer would |
| `replay_test.js` | the tests (`node --test replay_test.js`) |

## How the agent uses it

The agent starts a run, then sends the block **once**:

````
```cp:replay
{"src": "~/.local/share/nyx/artifacts/<session id>/snaps/<card id>.json"}
```
````

| Field | Meaning |
|---|---|
| `src` (required) | the card file, ending in `.json`: absolute, `~/…`, or relative to the repository |
| `title` | replaces the card's own title |
| `open` | show an eval card opened instead of as its one-line pill (default `false`) |

**Finding `src`.** There is no auto-discovery: the agent names the file. The rewind tools write
`~/.local/share/nyx/artifacts/$CLAUDE_CODE_SESSION_ID/snaps/<id>.json`, where `<id>` is the id given to
`eval-snap --id` or `mission_page --snap`. `python -m rewind case …` picks its own id and writes `card.pid` in its run
folder; that file names the card file. The path must be inside the home folder or `/tmp` (the `/api/fs/raw` roots).

Sending the block again does not update anything: the part re-reads the file by itself. A rerun should get a new card
id, so an old card stays as it was.

## How it stays live

The part polls `/api/fs/raw?path=<src>` on its own timer:

- every second it sends a `HEAD` and compares `X-Mtime`; only a changed file is fetched with `GET`;
- an eval card is live while its state is `waiting`, `rewinding` or `running` (a benchmark while any case is); a run
  card while `live` is `true`;
- after the card ends it polls every 20 s for 10 minutes (grades and notes still arrive), then stops;
- a card that says it is live but has not changed for 2 minutes is treated as ended (its producer was killed, by a
  Ctrl-C on a case for example): it is polled every 20 s and drawn **stalled**: its running marks turn grey and stop
  pulsing, a run card loses its "now" line, and the pill or header reads "No update since <time>";
- a tick is skipped while the figure is off the page or the tab is hidden; `unmount` clears the timer;
- ages and the run card's "now" line use the server's clock (the `Date` header), so a laptop with a wrong clock still
  draws the right picture;
- a missing file shows "Waiting for the card file …" and is looked for every second for the first minute (a run
  writes it just after it starts, so a block sent right away goes live at once), then every 20 s up to 10 minutes;
- a failed read (the panel restarting, a 502, the laptop waking up) shows a note above the card, which clears at the
  next good read; a file that does not parse keeps its note above the last good card until the file changes; a card
  the drawing cannot handle is replaced by a note, and the tail goes on, so a corrected file is picked up. A field of
  the wrong type (a list that is not a list, a hole in a list) draws as empty instead.

The card is redrawn in place as keyed blocks: a block whose HTML did not change is not touched, so email frames do not
reload. A turn and each of its tool rows are shells whose parts are blocks of their own, so while a turn runs only
its header line and its running tool's row head are rebuilt each second: what it said, its reasoning and an opened
tool's Input and Output keep their scroll and selection. (A live run card's Timeline is rebuilt every 5 s, as its
"now" line moves; its opened lanes stay open.) Open rows (`<details>`), the run card's tab and its large view are
kept by stable ids across rewrites: a case by its `runDir` (else its title; `run` is a rerun counter that every case
of a benchmark starts at 1), a tool call by its turn and position (the producers only append), a task lane by its id.
The block HTML never carries which rows are open, so opening a row does not make the next file change rebuild the
block around it (an email frame in an opened row does not reload).

The only network requests the part makes are that `HEAD` and `GET`. Email HTML loads nothing: each email frame's
document starts with its own content policy (`default-src 'none'; img-src data:`), so neither remote images nor
images from the panel's own origin are fetched; inline styles and `data:` images still show. Step logos are `data:`
URIs from the card. The one other request drawing a card can cause is the panel's own Geist Mono font
(`/GeistMono-Variable.woff2`, from `app.css`), which the browser fetches the first time any mono text is on screen
if nothing on the page used it yet.

## What it draws

**Eval card** (one case). The pill: the state, the question, turns, tool calls, seconds, model and effort (and the
current step and a progress line while it runs); on a phone the figures move to a second line. Opened: the verdict
(`why`, `expected`), alerts, then these rows:

1. **Rewind**: "Rewound the twin to <moment>", then each setup stage with its `at` and seconds.
2. **Input**: the event by kind and channel, in its channel's look.
3. **Context**: each part with its tier and character count; a part with `text` opens to it.
4. **One block per turn**: the plain-line note, the turn number, tokens, seconds, what the agent said, the reasoning
   (or "No reasoning summary"), and a row per tool call with its time. A row opens to the real input and output. A
   `run_tools` call shows the Python it ran, its inner calls and what it printed.
5. **Messages**: emails as a page with their HTML in an `<iframe sandbox srcdoc>` with no permissions at all (no
   scripts, an opaque origin); texts, chats and calls as bubbles.
6. **Hand-offs**: the notes routed to another task.
7. **The outcome**: the grade (Pass, Fail, Partly, …) and the case's seconds, or "Outcome pending" while it runs.

These rows hang on a **branch graph** down the case's left edge, drawn like a git commit graph (`comp-graph.js`, the
same as `cp:pipeline`'s; [pipeline.md](pipeline.md) has the drawing rules). The main lane, under the pill's state
mark, runs through Rewind, Input, Context, each turn, Messages, Hand-offs and the outcome, one node each. Each turn's
tool calls fork off its node to a side lane, a node per call, and merge back into the next node on the main lane, so
an opened call's input and output sit beside an unbroken side lane. Nodes take the state's colour (running blue with
a breathing halo, done green, failed red, partly amber, waiting a hollow ring); Rewind's is its setup stages' rollup
(running while the card rewinds). The outcome node is larger and carries a check, a cross or a dash; while the case
runs it is a hollow ring. Every line is a gradient between the colours of the two nodes it joins, and the line into
a running node carries a faint moving light. A node sits on the first line of its row's text, so a turn note that
wraps on a phone keeps its node beside its first line; on a phone the lanes narrow. A stalled card's running nodes
and lines turn grey and stop moving. The graph is one SVG per case, redrawn after each update and whenever the case
changes size (a row opened, an email frame sized, a narrower pane). A run card's Timeline is unchanged.

**Benchmark** (`kind: "eval"` with `cases`): a pill with the done count, the turns and tools summed and the model; a
row per case that opens to the full case. Once it has ended, failed cases come first.

**Run card** (`kind: "run"`): a white card as wide as the pane, with Timeline and Memory views and a button that opens
it in a large view: a tab of the side panel in a pane chat, a dialog above the chat in J.A.R.V.I.S. Closing the tab
brings the card back into the chat. The header carries the counts (done, running, open, not started, failed) and an
overview (run time, tasks, the base source's rows and tokens, reads per source, memory rows). Timeline: the numbered
steps (icon, answer, time from the start), then a lane per task, under its step and indented by depth, with a bar per
run and a blue "now" line. A step's answer (`detail`) is shown whole, one line per line the writer wrote. A lane opens to its runs (model, time, reply, error, turns and calls) and its queries.
Memory: each saved row with its time, tag, task and tokens.

State colours: running `#3B82F6`, done `#22C55E`, waiting grey, failed `#DC2626` (partly amber, open a blue ring).

Every string from the file is clipped to the producers' limits and goes through `esc()`. An eval card (and every
case of a benchmark) takes the eval writer's own table (`rewind/eval_snap.py` `_MOST` and `_MOST_ITEMS`, copied from
nyx's `schema.ts`): title, expected and why 600 characters, moment 60, step, label, subject, to and address 200,
name, from 80, channel and kind 40, input, output, text and reply 6,000, reasoning 4,000, say 600, note 300, runDir
400, html 60,000, alerts 400; lists: context, turns 80, tools, calls 40, messages 12, alerts 40, cases 60. A run card
takes what `mission_page.py` cuts (run errors 19,000, call outputs 200), because the eval table would cut its task
names and turn notes, which the run writer keeps longer. Anything not named: 20,000 characters and 1,000 items.

## Readings of the card contract

The card files come from another repository; where the contract leaves a choice, the part reads it as follows.

- **Run card times.** As `mission_page.py` writes them, `steps[].at`, `tasks[].runs[].at` and `memory[].at` are
  seconds from the run's zero (`round(began - origin, 1)`), `runs[].sec` is seconds, and only `createdAt` is epoch
  milliseconds. The writer keeps `origin` (epoch seconds) for itself and does not put it in the card. The axis runs
  from 0 to the last run's end; a mark before the zero (the owner's invite, `at` below 0) is drawn at the start and
  its time reads `−40s`. A step with `at: null` has not started. `steps[].when` is the writer's own wall-clock words
  ("24 Nov, 14:00", no year), shown only on hover. A turn's `think` is its count of thinking tokens.
- **The "now" line** (while `live`), in seconds from the zero: `Date.now()/1000 − origin` when the card carries
  `origin`; else, from a step named `started` whose `when` is a full date (ISO text or epoch ms), that wall time less
  its `at`; else `(Date.now() − createdAt)/1000`, since the writer stamps `createdAt` when it starts, close to the
  run's start. The run writer today writes neither of the first two, so `createdAt` is what clocks real cards. The
  line never sits before the end of a running bar: a running run's `sec` is counted to the newest time its writer
  saw, so a writer started after the run (a late `createdAt`) cannot pull the line back. `Date.now()` is the
  server's clock (corrected by the `Date` header).
- **Step icons** are the run writer's names. `L:<key>` (and a bare key) draws `logos[<key>]` when the card carries
  it (a `data:image/…` URI; the writer only fills `appfolio` and `gmail`); otherwise every name (`mail`, `plug`,
  `spark`, `users`, `drive`, `cal`, `clock`, `voice`, `home`, `file`, `chat`, `key`, `tool`, `coin`, `phone`,
  `list`, `tune`, `q`, and `gmail`/`appfolio` without a logo) is drawn as one of the panel's own icons (`ic()` in
  `web/icons.js`); an unknown name, a prototype name such as `constructor` included, is a neutral dot. The raw name
  is never printed.
- **Hand-offs.** The eval writer marks a note routed to another task by its text (`[Routed from task <id>] …`) and
  names the receiver in `to` (`task <id>`); the row's `channel` is the outbound row's own. An output is a hand-off
  when its text starts with `[Routed from task`, or its `to` starts with `task `, or (a fallback) its channel is
  `note`, `handoff`, `hand-off` or `task`. `reply` is shown as a message only when there is no other message.
- **Message rows.** An inbound one has `name` and `address` (the sender), `from` (their role, such as "Tenant") and
  `to` (the agent's address); a sent one has `to` in the writer's words ("Email to …", "Sms to …") and, for an
  email, `address` and `name` (the recipient). Moments (`moment`, `input.at`, `output[].at`) arrive as words
  ("Nov 24, 14:00 UTC") and are shown as written; epoch ms and ISO text are formatted the same way.
- A memory row with `q: true` carries a "query" tag.
- An email frame cannot measure itself without scripts, so its height is estimated from its text and block count at
  the frame's real width once it is on screen (a frame in a closed row is sized when the row opens); the owner can
  drag its corner.

## Trying it

```sh
mkdir -p ~/tmp/replay && cp testdata/replay/*.json ~/tmp/replay/
node scripts/replay-frames.mjs testdata/replay/eval-case.json ~/tmp/replay/live.json    # a frame a second
node scripts/replay-frames.mjs testdata/replay/run.json ~/tmp/replay/run-live.json --frame 7
```

Then send this block in a chat (the JSON goes on the line after the opening fence):

````
```cp:replay
{"src": "~/tmp/replay/live.json", "open": true}
```
````

Without `--frame`, every frame is written in turn (1 s apart for eval cards, 5 s for run cards, `--every MS` to
change it), ending with the finished card; `--frame N` writes one frame (`-1` is the finished card). Only each
frame's `createdAt` (and `origin`, if a card has one) is moved, so that its moment is now; every other time counts
from a start and stays as written.
