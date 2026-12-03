# Replay cards (`cp:replay`)

The `replay` component shows the live card of a rewind run inside a chat: one case or a benchmark, turn by turn
(an **eval card**), or a long run of many tasks on one time line (a **run card**). The rewind tools already write
these cards as JSON files; the panel only reads them.

| File | What it is |
|---|---|
| `web/components/replay.json` | the spec: schema, description, examples (it is taught to Claude through the `cp-components` skill) |
| `web/parts/comp-replay.js` | the renderer and the file tail (a `CPC_PARTS` part, `mount` and `unmount`) |
| `web/parts/replay.css` | the cards' look |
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

The part polls `/api/fs/raw?path=<src>` on its own timer (DESIGN.md §2.8):

- every second it sends a `HEAD` and compares `X-Mtime`; only a changed file is fetched with `GET`;
- an eval card is live while its state is `waiting`, `rewinding` or `running` (a benchmark while any case is); a run
  card while `live` is `true`;
- after the card ends it polls every 20 s for 10 minutes (grades and notes still arrive), then stops;
- a card that says it is live but has not changed for 2 minutes is treated as ended: its producer was killed;
- a tick is skipped while the figure is off the page or the tab is hidden; `unmount` clears the timer;
- ages and the run card's "now" line use the server's clock (the `Date` header), so a laptop with a wrong clock still
  draws the right picture;
- a missing file shows "Waiting for the card file …" and is polled every 20 s for 10 minutes.

The card is redrawn in place as keyed blocks: a block whose HTML did not change is not touched, so email frames do not
reload and selections survive while a turn ticks. Open rows (`<details>`), the run card's tab and its large view are
kept by stable ids across rewrites: a case by its `run` (else `runDir`, else title), a turn and a tool call by their
position (the producers only append), a task lane by its id.

The only network requests the part makes are that `HEAD` and `GET`. It loads nothing else: no images from the card,
and emails render with the panel's own content policy (remote images are blocked).

## What it draws

**Eval card** (one case). The pill: the state, the question, turns, tool calls, seconds, model and effort (and the
current step and a progress line while it runs). Opened: the verdict (`why`, `expected`), alerts, then the rows of
`ref/run-cards.md`:

1. **Rewind**: "Rewound the twin to <moment>", then each setup stage with its `at` and seconds.
2. **Input**: the event by kind and channel, in its channel's look.
3. **Context**: each part with its tier and character count; a part with `text` opens to it.
4. **One block per turn**: the plain-line note, the turn number, tokens, seconds, what the agent said, the reasoning
   (or "No reasoning summary"), and a row per tool call with its time. A row opens to the real input and output. A
   `run_tools` call shows the Python it ran, its inner calls and what it printed.
5. **Messages**: emails as a page with their HTML in an `<iframe sandbox srcdoc>` with no permissions at all (no
   scripts, an opaque origin); texts, chats and calls as bubbles.
6. **Hand-offs**: the notes routed to another task.

**Benchmark** (`kind: "eval"` with `cases`): a pill with the done count, the turns and tools summed and the model; a
row per case that opens to the full case. Once it has ended, failed cases come first.

**Run card** (`kind: "run"`): a white card as wide as the pane, with Timeline and Memory views and a button that opens
it in a large view above the chat. The header carries the counts (done, running, open, not started, failed) and an
overview (run time, tasks, the base source's rows and tokens, reads per source, memory rows). Timeline: the numbered
steps (icon, answer, time from the start), then a lane per task, under its step and indented by depth, with a bar per
run and a blue "now" line. A lane opens to its runs (model, time, reply, error, turns and calls) and its queries.
Memory: each saved row with its time, tag, task and tokens.

State colours: running `#3B82F6`, done `#22C55E`, waiting grey, failed `#DC2626` (partly amber, open a blue ring).

Every string from the file is clipped to the producers' limits (alerts 400 characters × 40, context × 80, turns × 80,
messages × 12 with HTML up to 60,000, cases × 60, run errors 19,000, call outputs 200; anything else 20,000 characters
and 1,000 items) and goes through `esc()`.

## Readings of the card contract

The card files come from another repository; where the contract leaves a choice, the part reads it as follows.

- Run card times (`origin`, `createdAt`, `steps[].at`, `tasks[].runs[].at`, `memory[].at`) are epoch milliseconds;
  `runs[].sec` is seconds. The clock's zero is `origin`, else the step whose `icon` or `label` is `started`, else
  `createdAt`. `steps[].when` is shown as the step time's tooltip, or as its time when `at` is missing.
- An output whose `channel` is `note`, `handoff`, `hand-off` or `task` is a hand-off; any other is a message.
  `reply` is shown as a message only when there is no other message.
- A step's `icon` names a `logos` entry when one exists (a `data:image/…` URI, drawn as an image); otherwise it is
  shown as text (an emoji).
- A memory row with `q: true` carries a "query" tag.
- An email frame cannot measure itself without scripts, so its height is estimated from the text; the owner can drag
  its corner.

## Trying it

```sh
mkdir -p ~/tmp/replay && cp testdata/replay/*.json ~/tmp/replay/
node scripts/replay-frames.mjs testdata/replay/eval-case.json ~/tmp/replay/live.json    # a frame a second
node scripts/replay-frames.mjs testdata/replay/run.json ~/tmp/replay/run-live.json --frame 7
```

Then send ```` ```cp:replay {"src": "~/tmp/replay/live.json", "open": true} ```` in a chat. Without `--frame`, every
frame is written in turn (1 s apart for eval cards, 5 s for run cards, `--every MS` to change it), ending with the
finished card; `--frame N` writes one frame (`-1` is the finished card). Each frame is shifted so that its moment is
now.
