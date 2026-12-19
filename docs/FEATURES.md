# Features

One section per part of the panel: what it does, where the code is, how it works, and what it needs. Routes
are `GET /api/...` and friends on the web listener (behind the login) unless they start with `/agent/`, which
is the loopback agent API. See [ARCHITECTURE.md](ARCHITECTURE.md) for the shared machinery and
[HOSTING.md](HOSTING.md) for the optional tools each feature uses.

"The owner" below means the one person who runs the panel and logs in to it.

The sidebar has six pages: **J.A.R.V.I.S** (`ai`), **Terminals** (`term`), **Browser** (`browser`), **Files**
(`files`), **Resources** (`res`) and **CI** (`ci`). Single-key shortcuts (plain keys, never while typing; `?`
lists them and turns them off): `g` then `a`, `t`, `b`, `f`, `r` or `c` goes to a page, `/` jumps to a terminal or
page by name, `j`/`k` step through terminals, `n` opens notifications.

- [Terminals and agent panes](#terminals-and-agent-panes)
- [Claude, Codex, omp, agy and Devin agents](#claude-codex-omp-agy-and-devin-agents)
- [Components in the chats](#components-in-the-chats)
- [The side panel beside a chat](#the-side-panel-beside-a-chat)
- [Side threads on comments (btw)](#side-threads-on-comments-btw)
- [The local Docker stack in a chat](#the-local-docker-stack-in-a-chat)
- [Browser](#browser)
- [Files](#files)
- [Resources and the balancer](#resources-and-the-balancer)
- [CI](#ci)
- [Notifications](#notifications)
- [The J.A.R.V.I.S assistant view](#the-jarvis-assistant-view)
- [Context compaction](#context-compaction)
- [Dictation](#dictation)
- [Login, audit and security headers](#login-audit-and-security-headers)
- [The sidebar and the headers](#the-sidebar-and-the-headers)

## Terminals and agent panes

**What it does.** Mirrors zellij one to one: every live session, its tabs, and each tab's panes, in zellij's own
order (rows never jump around). Each pane wears a state icon and a plain-words state: shape, colour and motion
together (a turning blue arc while an agent works, a breathing amber "?" when it needs an answer, a pulsing orange
"!" diamond when it can't go on without you, a green check once done; a server's green ripple, amber ticking clock,
red cross, grey stop square; a shell's grey ring), the solid ones being those that need you. The same icons mark
the chats in the sidebar, the chat's header and switcher, the jump list, the split view and the notifications. Click a pane to peek at
it, click again to open its drawer: a live **screen**, a **chat** (for Claude, Codex, omp, agy and Devin panes) and a message
box. From the page you can create a session, tab or pane (choosing the start folder from a picker: `~`, `~/repos/*`,
`~/projects/*`, `~/side-quests/*`), rename, move and close them, upload an image into a chat, and put several chats
side by side in a **split view**. An agent that keeps a **to-do list** (a Claude's TodoWrite, a Codex's plan, an omp's todo tool, an agy's plan steps) shows
it on its row: what it is on now and what is left, in its own words.

**Where.** `terminals.go` (the model and the states), `zellij.go` (CLI calls, prompt parsing), `panes.go` (the
HTTP handlers: stream, input, create, close), `fit.go` (sizing a tab to the page), `vnc.go` (terminal as VNC),
`unqueue.go`, `dirs.go`, `todos.go` (the to-do lists, `GET /api/term/todos`); UI in `web/terms.js`, `web/split.js`, the state icons in `web/lib.js` (`orbHTML`, styled in `web/app.css`) and the pane drawer in `web/app.js`.
What the Terminals page and J.A.R.V.I.S lost with the feature page and threads: [remove-web.md](remove-web.md).

**How it works.**

- States: an agent is `asking` (blocked on a question or permission), `waiting` (finished, waiting for you),
  `working`, `background` (its turn is over, Claude Code waits on its background commands or agents),
  `compacting`, `error` (its turn failed on an API error), `ready` (interrupted with Esc, or no turn yet), or
  `stalled` (busy for 15 minutes with no transcript write, no tty output and under 2% CPU); a
  shell is `idle` or `running` (with the foreground command), `stopped`, `stuck` (uninterruptible I/O) or
  `exited`. "Waiting for you" is asking plus finished agents; the sidebar badge shows it.
- Sources are listed in [ARCHITECTURE.md](ARCHITECTURE.md#agents-status-and-transcripts); zellij is read at most
  every 3 s per session while a Terminals page is open.
- The **screen** is `zellij subscribe` relayed latest-wins and drawn as HTML by a small SGR parser; **Fit**
  scales the font to the pane's columns. With Xtigervnc and xterm installed, a pane can instead be shown as a
  real terminal over VNC (`/api/pane/vnc`).
- The **chat** is built from the Claude transcript. A message box types into the pane: text is pasted, Enter
  sent. When a TUI is blocked on a numbered menu or a permission prompt, the panel parses it from the screen
  and shows one button per option, and the agent API can answer the same way (`choose`).
- **Cancelling a queued message** (`unqueue.go`): Claude Code has no way to drop a message queued behind a
  running turn. The panel presses Up (which pulls the queue back into the input box), reads from the transcript
  exactly what came out, clears the box and types back every other message.
- **Creating** a pane for Claude ("Claude Multi" in the dialog), Codex, omp, agy or Devin types the value of `CP_CLAUDE_CMD` (default `claude`), `codex`, `omp`, the value of `CP_AGY_CMD` (default `agy`) or the value of `CP_DEVIN_CMD` (default `devin`) into its shell
  ([HOSTING.md](HOSTING.md#3-the-agent-launchers)). Names must match `^[A-Za-z0-9][A-Za-z0-9._-]*$` for sessions
  and be at most 64 printable characters; directories must exist.
- Panes that run dev servers show the TCP ports they listen on and the count of error and warning lines in their
  newest output.
- **To-do lists** (`todos.go`) are read from each agent's transcript (its newest TodoWrite; a Codex's
  `update_plan` arrives in its mirrored transcript as one), cached per transcript until the file grows. Recent
  Claude Code versions write `TodoWrite` only when the agent runs with `CLAUDE_CODE_ENABLE_TASKS=0` (and, for some
  models, `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`); their Task tools are not read.
  `GET /api/term/todos` answers every live session, with only the agents that keep a list:
  `{"sessions": {"<session>": {"agents": {"<session>:<pane>": {"todos": [{"content", "status", "activeForm"}], "t": <ms>}}}}}`,
  `status` being `pending`, `in_progress` or `completed`, and `t` when the list was written.
- The pane drawer also offers: the **skills** the agent can run (`skills.go`: project, user and plugin skills and
  commands), the **files** the session wrote or handed over (`artifacts.go`, from its transcript; each opens as a
  tab in the [side panel](#the-side-panel-beside-a-chat), [files.md](files.md)), the checkout's **Docker stack**
  ([below](#the-local-docker-stack-in-a-chat)), a **PR card**
  (`pr.go`) and where a merged change is deployed (`ship.go`, from GitHub deployments), and a diff size
  (lines added and removed by its edit tools).

**Needs.** zellij. Optional: the status plugin, `gh` for PR cards, Xtigervnc and xterm for VNC.

## Claude, Codex, omp, agy and Devin agents

**What it does.** An agent in a pane gets the same view whichever tool it is: chat, state, context ring (how full
its window is), cost, model, subagents and background shells it started, the PRs it linked, the lines it changed.

**Where.** `hookstate.go` (each agent's state from Claude Code's hook events: the hook script, its registration in
`~/.claude/settings.json`, the event logs and the state they give), `claude.go` (Claude Code's session files and
status-line numbers), `transcript.go` (transcripts to chat
items, subagents, "what is it doing", "is the turn over"), `codex.go` (Codex rollouts), `omp.go` (omp session files), `agy.go` (agy step logs), `tokens.go` (token use
by hour from every harness's record of it, kept incrementally in `tokens.json`), `artifacts.go`, `agents.go` (the optional
status plugin's files), `skills.go`.

**How it works.** See [ARCHITECTURE.md](ARCHITECTURE.md#agents-status-and-transcripts). Codex has no transcript the
panel can read directly, so `codex.go` copies its rollout into a Claude-format file as it grows and everything
downstream treats it as a Claude chat. A newer Codex runs every pane's conversation in one shared daemon: the panel
tells them apart by the thread name Codex puts in the pane's title, or, before the thread has a name, by folder
and start time. An omp (the oh-my-pi coding agent) is copied the same way by `omp.go`, from
the session file it keeps open (`~/.omp/agent/sessions/<folder>/<time>_<id>.jsonl`): its edits come out as Edits
with their diff, its todo tool as a TodoWrite, its `ask` as an AskUserQuestion (the questions read from its form,
your answers in its result), and its `task` as one Agent call per subagent. Each subagent's own session file (in a
folder named after the parent's) is copied beside the parent's copy with a meta file, so the chat lists omp's
subagents as it does Claude Code's, named by the label omp's small model gives each one. A write to `agent://…` shows
as a message to the subagents and one to `proc://<name>/kill` as stopping one. omp has no hooks, so its state comes
from how its conversation ends: a finished reply waits on you (working while its subagents still run), a pending
`ask` asks you something, anything else is working. The model shown is what the latest real reply ran on, never a
default. An omp's chat shows its work as its terminal does: every thought, command with its output and diff open (a
row you close stays closed), and the reply under way as it streams: omp writes a reply to its session file only once
it is whole, so the panel installs a small omp extension (`omp_live.js`, as `~/.omp/agent/extensions/cp-live.js`) that
shares the reply so far, and the chat draws its thinking, words and calls as they grow, below the turn. An omp started
before the extension was installed gets it at its next start. Once a turn is over its work folds under one line, as
in the other chats.

An **agy** (the Antigravity CLI) is copied the same way by `agy.go`, from the step log agy writes for the
conversation whose database it holds open (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`,
one line as each step ends): its commands, files and edits come out as Bash, Read, Write, Edit and MultiEdit, its
questions as an AskUserQuestion, its plan steps as a TodoWrite. agy has no hooks the panel reads, so its state comes
from the copy as an omp's does; Esc ends a turn without a word in the log, so once the log has been still for 10 s
the screen is read too: no spinner and no dialog means the turn is over, as "Interrupted", or as the error agy
printed under your message when its service refused it (`agyWarn`). Its dialogs (a question, whether you trust a
new folder) are read off its screen (`agyPrompt`) into the question card and answered with arrows and Enter; a
"Write-in..." answer is Enter, the words, Enter (`agySteps`). A question that takes several answers is answered in
its terminal. agy queues a message sent mid-turn itself, as Codex and omp do. The chat's slash list has agy's own
commands and the same skills as Claude's: a real panel links each of Claude Code's skills (`~/.claude/skills/*` and
each synced bundle's) into agy's skill folder `~/.gemini/antigravity-cli/skills` at start (`agySkillsLink`; never
over agy's own skill or a link of yours), and agy reads the panel's `cp-components` skill from `~/.agents/skills`, so
its replies draw the same components. The model pill switches its model and effort between turns: the menu lists agy's families, the slider the efforts each offers, and the panel types agy's own `/model <family>-<effort>`; agy logs no line for it, so the pill shows what was set until the next reply names the model.

A **Devin** (the Devin CLI) is copied the same way by `devin.go`, from the SQLite database Devin keeps its sessions in
(`~/.local/share/devin/cli/sessions.db`), read in place by `sqlite.go` (a read-only reader of its tables and write-ahead
log: the panel has no SQLite library). The pane's session is the one whose lock Devin holds open
(`session_locks/<id>.lock`); each message names its parent and the session's `main_chain_id` is the newest message of
its main conversation, so the copy walks back from it, leaves out Devin's subagents' and summarizer's own chains, and
at a compaction carries on from the message the summary covers, keeping the conversation before it. Devin's tools
take Claude Code's own arguments under names of their own: exec, read, edit, write, grep, find_file_by_name,
todo_write, ask_user_question and run_subagent come out as Bash, Read, Edit, Write, Grep, Glob, TodoWrite,
AskUserQuestion and Task. Its state comes from the copy as an omp's does, and its title is Devin's own. A message is
pasted with Enter, and Devin queues one sent mid-turn itself. The chat's model pill shows the model the session is on
(the one `/model` set, at once) and lists the families `devin models` gives (`GET /api/devin/models`, read at most
every half hour): Devin's first 15 and the one in use, each at the efforts it has; a pick types Devin's own
`/model <family>-<effort>`, between turns. The context ring's size is the model's own window as Devin lists it (262K
for SWE, 1M for Claude). Devin compacts itself: while it summarizes (a thread that starts "You are a Summarizer", until
its summary) the pane shows Compacting, and the chat marks where the compaction falls. Its dialogs are answered in its
terminal, and a Devin run with `--process-model daemon` (the agent outside the pane) shows no conversation.

omp's **ask dialog** is read off its screen (`ompPrompt` in `omp.go`) into the same question card a Claude's
dialog gets: the question in focus with its choices (a radio's chosen answer preselected, a checkbox question's
ticks, "Other" as free text, a text question's field), the other questions as steps, and a "Submit all answers now"
choice; with the focus on Submit, the review of every answer. An answer is typed with omp's own keys (`ompSteps`):
arrows and Enter for a choice, Space for ticks, Ctrl-u and the words for text, Tab to reach Submit.

The chat's header has a **model menu** (`MODELS` and `renderModels` in `web/app.js`): the model pill opens a list
of models and an effort slider. For a Claude it lists Opus 5.5, Fable 5.2, Sonnet 5.5 and Haiku 5.5, with effort
from low to max; a pick is sent to the pane as Claude Code's own `/model <id>` or `/effort <level>`, like a typed
message, so a switch asked for mid-turn applies when the turn ends. For a Codex it lists the models Codex's own picker
lists, read from Codex's cache (`~/.codex/models_cache.json`, `GET /api/codex/models`), each with the levels it
offers and its default (the level shown until you pick one: Codex records none), and the panel drives Codex's own
picker (`POST /api/pane/codexmodel`), choosing for this session only. Codex's "Persistent" level is not offered. For an omp it lists the Claude models and
sends omp's own `/model anthropic/<id>` or `/effort <level>`; the context ring and the panel's compactor are left to
omp, which compacts itself.

**Needs.** The `claude`, `codex`, `omp` and/or `agy` CLIs installed and used in zellij panes; the panel only observes.
Optional: a status-line script that writes `~/.cache/claude-statusline/<session>.json` for exact cost and window.

## Components in the chats

**What it does.** A model's reply can carry components besides markdown, in an agent's chat and in J.A.R.V.I.S
alike: a fenced block whose info string is `cp:<name>` (J.A.R.V.I.S also takes the legacy bare names) and whose body
is the component's data. The panel validates it and draws it; a block that is wrong shows an error card with what
is wrong, and in an agent's chat an **Ask Claude to fix** button. A finished turn folds its tool calls away, but a
message that carries a component stays in view after the fold.

| Component | What it draws | Page |
|---|---|---|
| `buttons`, `table`, `params`, `ratemodel`, `rates`, `asset`, `chart`, `mermaid`, `card` | J.A.R.V.I.S's nine: answer buttons, sortable typed tables, status cards, Chart.js charts and venn, Mermaid diagrams, message-ui cards | [rich.md](rich.md) |
| `snap` | an HTML canvas in the chat, sandboxed, sized to its content | [html.md](html.md) |
| `artifact` | a page handed over for review: it opens beside the chat to highlight, pin, draw and comment on, with replies on the page | [html.md](html.md) |
| `file` | files of any type, each opening in the viewer beside the chat (PDF, Word, Excel, PowerPoint, CSV, Markdown, images, audio, video, code) | [files.md](files.md) |
| `code` | a span of a file, read live, with **Open in editor**: an editable CodeMirror beside the chat with a minimap, merge view and Ask / Edit / Comment on a selection | [code.md](code.md) |
| `pipeline` | a ship from feature branch through stage to main, live, drawn as a git branch graph (feature, stage and main lanes): each stage's GitHub workflows, jobs and steps with their times | [pipeline.md](pipeline.md) |
| `replay` | a rewind run's live card: an eval case (its turns on a branch graph, tool calls forked off), a benchmark, or a long run's timeline | [replay.md](replay.md) |

**Where.** `web/components.js` (the registry: fences, validation, error cards, mounting, actions), the specs in
`web/components/*.json`, the renderers in `web/parts/comp-*.js`, `catalog.go` (`GET /cpc-specs.js` and the skill),
`pipeline.go`; how it fits together: [registry.md](registry.md).

**How it works.** Each spec is a JSON Schema with a tool-style description and examples. The page gets them all as
`/cpc-specs.js`; at start-up the panel also writes them as a Claude Code skill, `cp-components`
(`<state folder>/skills/cp-components/SKILL.md`), and makes `~/.claude/skills/cp-components` and
`~/.agents/skills/cp-components` (the user skill folder omp reads) symlinks to it, so every Claude and omp on the
machine knows the components and their fields. It never replaces a real folder or a link to
anything else there, and a test panel (`-insecure-no-access`) never makes the link. Files a chat hands over are
read through the Files roots (`~` and `/tmp`), not only the session's own files ([files.md](files.md)).

**Needs.** Nothing for most. `pipeline` needs `gh` signed in; `card` needs the vm-agent repository's card renderer.

## The side panel beside a chat

**What it does.** Everything an agent's chat opens beside it stacks as tabs in one side panel, as in a browser or
an editor: an HTML artefact to mark up, a file in the Files viewers, a code file in the editor, a snap opened beside
the chat, a replay card's large view. Opening what is already open focuses its tab. A tab shows an icon for its
kind, a short title and its full path on hover; a dot marks unsaved edits. Click a tab to switch; middle-click or
its x closes it; closing the last tab closes the panel. The bar's buttons hide the panel, make it full screen, open
the active tab in a browser tab and close it. Drag the panel's left edge to resize it (double-click resets it).

**Where.** `web/parts/sidetabs.js` and `sidetabs.css` (tests: `sidetabs_test.js`). The artefact panel
(`artSide`, `web/artside.js`), `cpOpenFile` (`web/parts/viewer.js`) and the replay card's large view
(`web/parts/comp-replay.js`) hand their opens to it.

**How it works.**

- The tabs belong to the chat: another chat shows its own. What each chat's tabs are (kind, path, title, never
  their content) is kept in `localStorage` (`sideTabs`, 40 chats at most), so a reload brings them back.
- A hidden tab stays alive (laid out but invisible), so its scroll, cursor, unsaved edits and playback stay as
  they were. The artefact is the exception: one artefact page is live at a time, so another artefact tab (or the
  same one after its chat was left) reloads at the scroll it had, its marks coming back from its comments file. A
  replay's large view is not brought back by a reload.
- Closing a tab with unsaved edits asks first (the code editor asks in its own bar: Save and close, Discard,
  Cancel).
- Keyboard: Alt+] and Alt+[ (Ctrl+Tab where the browser lets a page have it) cycle the tabs while focus is in the
  panel, an HTML page's frame included (its review layer passes the two keys on, and that is all it can ask); the
  tabs are a `tablist` with arrows, Home, End and Delete on a tab. A click in a document leaves the focus off the
  chat box, so PageDown and the arrows scroll it. Esc in the panel never closes the chat.
- On a phone the panel is full screen and the tab strip scrolls sideways; hidden, its strip pushes the chat aside.
- J.A.R.V.I.S's artefact panel and a split-view tile keep their own ways: J.A.R.V.I.S opens a page in the artefact
  panel alone, and a tile shows a file in its own preview pane.

## Side threads on comments (btw)

**What it does.** A comment on an artefact or a code selection in an agent's chat becomes a side thread: a fork of
that Claude session that answers in the comment's popover, can edit files, and keeps the main chat's history clean.
The main session learns what each thread decided through a digest on its next prompt.

The thread looks and works like a Figma comment thread. On the artefact each thread is a speech-bubble pin with its
number of entries, filled while a reply is unread, a green check once resolved. In the code editor a dot left of
the line numbers marks each thread. The popover shows the anchor, Resolve, a menu (Send outcome to main chat, Copy
link, Delete thread), then the entries without bubbles (avatar, name, time, the words) and a one-line reply box.
The thread shows only the owner's words; the context the model needs (the marked element's HTML, the lines around
a selection) goes to the fork alone.

**Where.** `btw.go`, `web/parts/btw.js`; the artefact panel (`web/artside.js`, `web/review.js`) and the code editor
(`web/parts/code.js`) start them. Details, the one-time hook and the limits: [btw.md](btw.md).

**Needs.** `claude`, and the `btw-hook` entry in `~/.claude/settings.json` ([HOSTING.md](HOSTING.md#side-threads-btw)).
J.A.R.V.I.S comments go to Main instead.

## The local Docker stack in a chat

**What it does.** An agent's chat shows whether its checkout has a local Docker Compose stack: a chip in the
header (`stack · 2/3`, "no stack", or "docker off"), and under it a sheet with each container's state, health,
uptime, CPU, memory, ports and restarts, and its logs (tail, follow, filter). It only reads; it never starts or
stops anything.

**Where.** `docker.go` (`GET /api/pane/docker`, `GET /api/docker/logs`), `web/parts/stack.js`. Details:
[docker.md](docker.md).

**Needs.** Read access to the Docker socket (`DOCKER_HOST`, default `/var/run/docker.sock`).

## Browser

**What it does.** A real Chromium that runs on the VM, shown in a page, so `localhost` is the VM's. Two parts:

- **Your windows**: the panel's own Chromium (persistent profile, so logins stay) with tabs, address bar,
  dialogs, popups, file choosers, downloads (`~/Downloads`), find, device presets and network throttling, a
  Problems drawer (console, exceptions, failed requests), real **Chromium DevTools** docked beside the page,
  and **Annotate**: pins, boxes, arrows, pen and text drawn on a still of the page, sent with the page's
  elements and recent problems to an agent in a pane you pick.
- **Agents**: each agent's `vm_browser` session, watched live with its command timeline; **Take over** lets you
  drive it (the agent's next command waits until you hand back); every session is **recorded** and can be
  replayed, or two replays compared side by side.

Around it: a **start page** with the web servers listening on localhost (named by process, project folder, zellij
pane and `<title>`) and the projects you can **Run** (a `package.json` dev/start/serve/preview script, Django's
`manage.py`, or a folder with `index.html` that the panel serves itself).

**Where.** `browser.go` (the owner's Chromium, tabs, streaming, the page protocol), `browserpatch.go` (patches
instead of whole frames), `cdp.go` (Chrome DevTools Protocol client over a pipe or a websocket), `ws.go`,
`browserdevtools.go`, `browserports.go` (localhost list, Run, Stop, favicons), `browseragents.go` (agent
registry, attach, timeline, hold, the `vm_browser` wrapper), `browsertrails.go` and `browsercalls.go`
(recordings and captured API calls), `browservnc.go` and `vnc.go`; UI in `web/browser.js`, `web/browser.css`,
`web/vnc.js`, `web/novnc/`.

**How it works.**

- **Chromium.** The newest Playwright build under `/opt/vm_browser/browser-binaries` or `~/.cache/ms-playwright`
  (`chromium-*/chrome-linux64/chrome`), else `chromium`, `chromium-browser` or `google-chrome` on `PATH`. It runs
  headless with `--remote-debugging-pipe`, so no other process can reach it, `--no-proxy-server`, and a fixed
  device scale factor of 2. Tabs are saved in `tabs.json` and reopened after a restart.
- **Streaming.** One websocket per open page (`/api/browser/ws`). Frames are JPEG while a page moves and one sharp
  capture follows when it rests; a viewer has at most two frames in flight, so a slow phone gets fewer frames,
  never a backlog. A change that touches only a small part of the page (a blinking caret) is sent as a patch
  rectangle. Input (mouse, wheel, touch, keys, IME text, paste) goes back the same socket.
- **VNC mode.** With Xtigervnc present the owner's Chromium runs headed on a private display and the page draws
  that display with noVNC; everything else (annotations, DevTools, input over CDP) is unchanged.
- **DevTools.** Chromium serves its own DevTools front-end files; the panel starts a short-lived helper Chromium
  with an empty profile to fetch them once per version, caches them under `browser/devtools/<version>/`, and
  frames them in the page. Its connection to a tab (`/api/browser/devtools/ws/{tab}`) is relayed by the panel
  through a debugging session of its own. On an agent's tab it is available only while you hold the tab.
- **Agents.** At start, if `/opt/vm_browser/vm_browser.mjs` and `/opt/vm_browser/browser-binaries` exist, the panel
  installs `~/.local/bin/vm_browser` (never over a file that is not its own) and a mirror of the browsers in
  which `chrome` is a wrapper adding `--remote-debugging-port=0` and registering the process in
  `~/.local/state/control-panel/agent-browsers/<pid>.json`. The panel scans that folder every second and attaches
  as a second debugging client. Sessions are identified by vm_browser's own launch id. `CP_NO_AGENT_WATCH=1`
  turns the installation off; deleting the wrapper undoes it.
- **Recordings (trails).** For every agent session, whether or not anyone watches: events (commands, navigations,
  loads, console errors, failed requests), a picture after each command and load, a low-rate motion track, and
  XHR/fetch calls with their request and response bodies. Credentials never reach disk: auth, cookie and API-key
  headers and JSON or form fields named like password, secret, token, API key, pin or otp become `[redacted]`.
  Kept 7 days by last write and at most 1 GB in all (oldest first); a pinned recording stays. Only one panel
  per home directory records (a lock file); another copy only watches.
- **For agents.** The wrapper adds two sub-commands to `vm_browser`: `history [text]` (what other sessions have
  already seen) and `api-calls [text]` (the captured calls), so an agent can read an earlier response instead of
  calling the API again.
- **Run / Stop.** Commands run in a tab of a zellij session named `servers` (created if missing), so Terminals
  shows their output. Stop sends Ctrl-C to the pane when the server is its foreground job, else SIGINT.
- **Addresses.** A bare search term goes to DuckDuckGo. Only servers whose `/` answers a 2xx HTML document count
  as web pages in the localhost list.

**Needs.** Chromium for your windows. The agent half needs `vm_browser`, an agents' browser tool (Playwright) that
is not part of this repository, installed under `/opt/vm_browser/`; on other machines it is inactive. Optional: Xtigervnc. Limit: it is one shared browser, so two screens on the same tab in
Fit mode each fit it to themselves and the last to resize wins.

## Files

**What it does.** A file manager for everything under `~` and `/tmp`: a tree on the left, tabs on the right (one
or two groups), a viewer per type, an editor for text, upload, rename, move, copy, delete, clone a git
repository, and a **search over every file name** on the box as you type (`/`, or Cmd/Ctrl-K from any page).
Files can be handed to a J.A.R.V.I.S chat or to an agent pane.

**Where.** `fs.go` (routes, confinement, raw serving), `fsindex.go` (the name index), `fsthumb.go` (thumbnails),
`fsxlsx.go` (patching edited cells into a workbook), `disk.go` (the Sizes view's disk-usage index and the delete
guard); UI in `web/files.js`, `web/files.css`, `web/office.js`, `web/sheet-worker.js`; libraries in
`web/` (`cm.min.js`, `pdf.*.mjs`, `xlsx.full.min.js`, `jszip.min.js`, `docx-preview.min.js`).

**How it works.**

| Kind | Viewer |
|---|---|
| text and code | CodeMirror 6, editable up to 5 MB (past that read-only; a log opens on its last 5 MB), find, minimap, Cmd/Ctrl-S |
| Markdown | preview, live split, or source |
| HTML | a sandboxed iframe (scripts allowed, never same-origin) plus source; design boards can be annotated with comments saved in `<page>.comments.json` and sent to an agent |
| CSV, TSV, xlsx, xls, ods | SheetJS in a worker; a virtual grid; a formula bar edits cells. An `.xlsx`/`.xlsm` save sends only the edited cells (`POST /api/fs/xlsx`) and the panel patches their XML in place, copying every other part of the zip byte for byte, so colours, fonts and charts survive |
| PDF | pdf.js, pages drawn as they scroll in |
| docx, pptx, doc, ppt | docx-preview; `office.js` draws slides from XML and reads the text of old binary formats |
| images, video, audio | native elements; big pictures come scaled from `/api/fs/thumb` (ImageMagick when present) |
| folders | grid with thumbnails, sortable list, or Sizes (disk usage) |

- Saves are atomic and refuse (HTTP 409) when the file changed on disk since it was read.
- Everything except images, media and PDF is served under a sandbox Content-Security-Policy; a file's text is
  never inserted into the page as HTML.
- Delete, move and rename refuse paths the panel itself depends on (SSH, the tunnel's folder, its own folders,
  Claude's credentials and settings). There is no bin: delete is permanent.
- The **name index** keeps every path under `~` and `/tmp` in compact arenas outside the Go heap (anonymous `mmap`) and rewalks every 10 minutes
  (and soon after a change made through Files). Queries match the longest word across the arena in parallel and
  rank exact name, prefix, word start, then substring; junk folders (`node_modules`, `.git`, caches) sink but stay
  findable. There is deliberately no inotify watch: millions of files would exhaust its limit.
- Text search inside a folder is ripgrep (8 s cap). `GET /api/fs/repos` lists your GitHub repositories with `gh`
  and `POST /api/fs/clone` clones one over HTTPS with gh's token, streaming progress.
- Every file opened reports its kind, size and load time (never a path) to `files-timings.jsonl`, so what a real
  phone gets can be read on the VM.

**Needs.** Nothing beyond the panel. Optional: `rg`, `convert`, `gh`.

## Resources and the balancer

**What it does.** Live CPU (total and per core), load, memory (apps, page cache, kernel, shared, free; swap;
memory pressure; an hour of history), disks, network, and **process groups**: processes added up per app (a zellij
pane with everything started in it, a daemon), expandable, sortable, with the one-hour change in memory. You can kill a process
and limit a group.

**Where.** `sys.go` (the sampler: `/proc` parsers, grouping), `actions.go` (kill and its guards),
`limits.go` (the balancer), `disk.go`, `tokens.go`; UI in `web/app.js` and `web/chart.umd.js`.

**How it works.** Everything is read from `/proc` and `statfs`; no root needed. Network bytes are summed over every
interface except loopback. The balancer exists because an unprivileged user has no cgroups, so there are no hard
CPU or RAM caps. What does work: the cores a group may run on (affinity, reversible), lower priority (nice 10 or
19, one-way), idle disk priority (reversible) and pause/resume (SIGSTOP/SIGCONT). Rules are keyed by process-group
key, saved in `~/.config/control-panel/limits.json`, and re-applied every 10 seconds so new processes in the group
get them too. Kills ask SIGTERM first and SIGKILL after 5 s, only for the
same process (matched by start time); see the guards in [ARCHITECTURE.md](ARCHITECTURE.md#concurrency-and-safety-habits).
The sidebar's token and agent counters come from `tokens.go`. The token count is every agent's, each read from its
harness's own record: Claude's transcripts, Codex's rollouts (each request's count, once even when Codex repeats it),
agy's step logs, omp's session files and Devin's session database (a reply Devin saves twice, once); input, output and
the prompt cache's reads and writes all count.

**Needs.** Linux with `/proc`. The pressure and per-process IO figures need a kernel that exposes them.

## CI

**What it does.** The self-hosted GitHub Actions runners of the repositories you name, and the AWS hosts they run
on: each AWS account's runner hosts (EC2 state, SSM ping, CPU, an expiry warning, or "SSO expired" with the command
to log in again), the runner fleets with what each busy runner is doing down to its steps, the jobs waiting for a
runner, the last jobs that finished, and totals by period and by workflow. There are no actions on this page.

**Where.** `ci.go` (settings, polling, notes), `ci_remote.go` (GitHub's runners and runs, ETags, the budget),
`ci_progress.go` (a job's steps), `ci_aws.go` (the `aws` CLI); UI in `web/parts/ci.js`. Details: [ci.md](ci.md).

**How it works.** Settings live in `~/.config/control-panel/ci.json` (`-ci-config`), re-read when they change.
GitHub is asked through `gh` only while a browser has the panel open (every minute for the live lists, every 2 for
finished runs), with ETags and at most 1,200 calls an hour; AWS at most once a minute per account. "CI failed" notes
are raised only for runs by the logins in `notify.actors`.

**Needs.** `gh` signed in, the `aws` CLI with a profile per account, and the settings file. Without the file the
page says how to write it.

## Notifications

**What it does.** A list (`n`) of what you would want to know: an agent finished, needs an answer or looks stuck;
a CI run by someone in `notify.actors` failed; disk or memory is filling. It is kept across restarts and gathered even with no page open (the
sampler runs every 10 s then). A click takes you to the pane or page.

**Where.** `notes.go`; routes `GET /api/notes`, `POST /api/notes/seen`.

**How it works.** Each tick compares the new terminal and CI snapshots with the last and writes notes with a
level (ok, warn, bad). The list keeps the newest 200 in `notes.json`.

## The J.A.R.V.I.S assistant view

**What it does.** A chat with the owner's Hermes agent. One conversation, Main, merges every channel (this panel,
Telegram, messages agents send with `jarvis`), each message labelled with its channel. A turn shows its work as a
trace (thinking, narration, each tool call and result) above the answer. Answers draw the same
[components](#components-in-the-chats) as an agent's chat, while they stream (the bare legacy names such as
` ```chart ` work too), and files on the VM become cards: an HTML page opens beside the chat, any other file in the
Files viewers. A composer with queue, stop, attachments, dictation and a model picker. Open a new
conversation ("new session") when a long history keeps the model refusing. **Connections** and a **control room**
(overview, memory, skills, tools, MCP, jobs, logs) are Hermes' own dashboard inside the panel, plus a form for the
Telegram bot token and your user id. An agent's HTML page opened from a chat shows beside it with annotate tools
(comment pins, highlight, draw); marks are saved next to the page and go to the chat when you press Send in the bar that shows them.

**Where.** `assistant.go` (the conversation, streaming, Hermes proxy), `aisession.go` (sessions and models),
`aicard.go` (cards), `telegram.go`, `chapters.go` and `digest.go` (the history rail's one-line summaries and
readable agent messages), `agent.go`; UI in `web/assistant.js`, `web/ai-control.js`, `web/ai-rich.js` (the chat's
wrappers over `web/components.js`),
`web/artside.js`, `web/review.js`, `web/aurora.js`, `web/eyetracker.js`.

**How it works.** See [ARCHITECTURE.md](ARCHITECTURE.md#the-assistant-and-the-hermes-proxy). Chat turns go to Hermes'
API server; the panel session is named `panel`, and a new conversation is a new session `panel-<time>`. The
Telegram form only writes the
bot token and allowed user id into Hermes' `.env` (mode 600, only those lines touched); the token is write-only,
reading says whether one is set. Cards (`aicard.go`) are rendered by the vm-agent repository's TypeScript toolkit
(`attachments/` there, run with its `node_modules/.bin/tsx`); without it a card is just not drawn.

**Needs.** The `vm-agent` repository running Hermes. Without it the page says the assistant is not set up; the
rest of the panel works.

## Context compaction

**What it does.** Keeps agents' context windows from filling without cutting one off mid-thought. Past the auto
limit (60% by default) a Claude whose turn is over is sent `/compact`; one still working is asked to stop at its
next natural break, compacted then, and told to continue. A reply that asks you something waits for your answer.
The page offers Compact from the suggest limit (40%). Claude Code's own auto-compact near a full window remains the
backstop.

**Where.** `compact.go`; `POST /api/compact` (limits, on/off) and `POST /api/pane/compact` (one agent).
`-compact-sessions '<regexp>'` limits it to sessions with matching names (empty means all).

**How it works.** A small per-session state machine (`hold`, `pausing`, `compacting`, `done`, `failed`) driven from
the sampler tick; messages it types start with `[Control panel]` so the chat can say who wrote them. A failed
compaction is retried after a rest period, and a session compacted recently is left alone so a limit lower than a
fresh start cannot loop.

## Dictation

**What it does.** A microphone in every chat box: tap and talk, tap again, and the words land at the cursor; or
hold it (or Alt+Space in the box) and let go.

**Where.** `stt.go`, `stt_worker.py` (embedded), `web/voice.js`; `POST /api/stt`.

**How it works.** The clip goes to the panel, which hands it to a long-lived Python worker (faster-whisper,
`small.en`, int8 on 4 CPU threads) in the venv at `~/.local/opt/stt`; ffmpeg decodes it. The worker keeps the
model loaded and exits after 20 idle minutes; clips are at most about 25 MB. Nothing leaves the machine.

**Needs.** The venv, the cached model and ffmpeg ([HOSTING.md](HOSTING.md#voice-dictation)); otherwise the route
answers 503.

## Login, audit and security headers

**What it does.** The PIN screen, **Lock panel** in the menu, the audit trail and the security headers described in
[ARCHITECTURE.md](ARCHITECTURE.md#request-path-and-authentication). Uncaught JavaScript errors from any browser are
sent to `client-errors.jsonl` with the user agent, so a failure that only one phone has can be read on the VM.

**Where.** `auth.go`, `server.go`, `web/report.js`.

## The sidebar and the headers

**What it does.** J.A.R.V.I.S's row in the sidebar wears two moving eyes that say how it is (calm, thinking,
its last turn failed, Hermes unreachable). Under Terminals the sidebar lists every agent chat on the machine, in the
Terminals page's urgency order with the same state orbs; a click opens it. Sidebar icons stand bare, with no box
behind a row: the page you are on shows by its icon's accent colour and a soft glow. Each page's title bar and each
chat's header is a flat strip of the page rather than a floating bar.

**Where.** `web/eyetracker.js`, `navQuick` in `web/app.js`, `web/parts/chrome.css`. Details: [chrome.md](chrome.md).
