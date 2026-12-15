# Architecture

This is how the control panel is put together: one Go process, two loopback listeners, an embedded web UI,
and a lot of small readers of things that already live on the machine (`/proc`, zellij, Claude Code's
transcripts, git, `gh`). Every claim below points at the file that does it.

- [Process and listeners](#process-and-listeners)
- [Request path and authentication](#request-path-and-authentication)
- [Live data: the sampler and server-sent events](#live-data-the-sampler-and-server-sent-events)
- [Websockets](#websockets)
- [zellij integration](#zellij-integration)
- [Agents' status and transcripts](#agents-status-and-transcripts)
- [The agent API (port 7778)](#the-agent-api-port-7778)
- [The assistant and the Hermes proxy](#the-assistant-and-the-hermes-proxy)
- [Embedding the web UI](#embedding-the-web-ui)
- [State on disk](#state-on-disk)
- [Background work and its cost](#background-work-and-its-cost)
- [Concurrency and safety habits](#concurrency-and-safety-habits)

## Process and listeners

`main.go` parses flags, then starts everything in one process:

```
your browser ──HTTPS──▶ Cloudflare Access ──▶ Cloudflare edge ◀── cloudflared on the VM (dials out)
                                                                        │ http://127.0.0.1:7777
                                                                        ▼
┌ control-panel (one Go binary) ─────────────────────────────────────────────────────────────────┐
│ 127.0.0.1:7777  web listener     s.handler()       Access JWT + PIN session                    │
│ 127.0.0.1:7778  agent listener   s.agentHandler()  bearer token  (-agent-addr)                 │
│                                                                                                │
│ sampler loops: /proc, zellij CLI, ~/.claude, gh, aws CLI      ──▶  SSE to pages                │
│ browser.go: pipe ──▶ the owner's Chromium    browseragents.go: websocket ──▶ agents' Chromiums │
│ vnc.go: unix sockets ──▶ Xtigervnc (optional)                                                  │
│ assistant.go: HTTP ──▶ 127.0.0.1:8642 (Hermes API)    /hermes/ ──▶ 127.0.0.1:9119 (dashboard)  │
└────────────────────────────────────────────────────────────────────────────────────────────────┘
        ▲  127.0.0.1:7778, Authorization: Bearer <token>
        │
   vm-agent: MCP server mcp/vm_mcp.py, bin/jarvis, hermes/scripts/fleet_pings.py
```

| Port | Who listens | Flag | Notes |
|---|---|---|---|
| 7777 | the panel's web UI and `/api/*` | `-addr` | `validateConfig` (server.go) refuses anything that is not a loopback IP. Reached from outside only through the tunnel. |
| 7778 | the agent API (`/agent/*`) | `-agent-addr` | Loopback only (`validAgentAddr`, agent.go). An empty value turns it off. |
| 8642 | Hermes' API server (not ours) | `-ai-url` | Where the J.A.R.V.I.S view sends chat turns. Started by the vm-agent repo. |
| 9119 | Hermes' dashboard (not ours) | none | Hard-coded in `server.go` (`hermesProxy("http://127.0.0.1:9119")`). Shown inside the panel at `/hermes/`. |
| random | Chromium's debugging port (agents' browsers, DevTools helper), the static-site server for "Run", Xvnc unix sockets under `/tmp/cpvnc*` | none | All on `127.0.0.1` or unix sockets. |

Background goroutines started in `main` (all in the same process):
`historyLoop` (one hour of cheap totals), `sampleLoop` (the live feed, see below), `tokensLoop` (token
use from transcripts), `chaptersLoop` (chat summaries, background model), `limits.run` (the balancer), and the browser's agent watcher (`installAgentWatch` then `agentsScan`).

There are two subcommands. `control-panel set-pin` asks for a 6 to 32 digit PIN twice without echo and writes its
PBKDF2 hash to the PIN file; it takes effect at once, no restart. `control-panel btw-hook` is the side threads'
Claude Code hook: it reads a `UserPromptSubmit` event on stdin and prints the pending digest for that session
([btw.md](btw.md)).

## Request path and authentication

`server.handler()` builds one `http.ServeMux` and wraps it:

```
securityHeaders ─▶ http.NewCrossOriginProtection ─▶ requireAccess ─▶ mux ─▶ withSession(handler)
```

1. **`securityHeaders`** sets a strict Content-Security-Policy (`default-src 'self'`, no framing),
   `nosniff`, `no-referrer`. Three paths relax it on purpose: Chromium's DevTools files
   (`/api/browser/devtools/f/`, framed by the Browser view), the split-view embed (`/?embed=`) and the proxied
   Hermes dashboard under `/hermes/` (still unframeable).
2. **Cross-origin protection** is the standard library's `CrossOriginProtection`: unsafe-method requests
   from another origin are rejected.
3. **`requireAccess`** (server.go) is the Cloudflare Access gate. Unless the panel was started with
   `-insecure-no-access`, every request must carry a valid `Cf-Access-Jwt-Assertion` header. Failures get
   a bare 403 and an `access-reject` audit line (at most one a minute, so a local spammer cannot flood
   the log). With `-insecure-no-access` the identity is the fixed string `local`.
4. **`withSession`** is the second factor: the request needs a valid `cp_session` cookie, which is issued
   by `POST /api/login` after a correct PIN. Only `/`, static assets (including `/parts/*` and `/cpc-specs.js`,
   the open-source component specs) and `/api/login` skip it.

Routes that belong to one feature are not listed in `handler()`: the feature's file appends a registration
function to `routeHooks` (`hooks.go`) from its `init()`, and `handler()` runs them after the built-in routes
(`todos.go`, `catalog.go`, `btw.go`, `pipeline.go`, `docker.go` do this).

### Cloudflare Access JWT (auth.go, `access.verify`)

The panel verifies the token itself; it does not trust the tunnel. The checks, in order:

- three dot-separated parts, header `alg` is exactly `RS256`;
- RSA PKCS#1 v1.5 / SHA-256 signature, against the key whose `kid` the header names. Keys come from
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (`-cf-team`), cached for one hour. An
  unknown `kid` or a failed fetch triggers at most one fetch a minute, and a failing fetch keeps serving
  the cached keys;
- `aud` (string or list) contains `-cf-aud`;
- `iss` equals `https://<team>.cloudflareaccess.com`;
- `exp` is set and not past (60 s of clock skew allowed); `nbf`, if set, is not in the future;
- the token has an `email`, which becomes the request's identity.

Because the panel needs the certificate fetch to work, the process must reach `<team>.cloudflareaccess.com`
directly; the run scripts unset `HTTPS_PROXY` and friends for that reason. `-cf-team` must match
`^[a-z0-9][a-z0-9-]{0,62}$` and `-cf-aud` must be non-empty, or the panel refuses to start
(`validateConfig`).

### PIN, lockout, sessions (auth.go)

- The PIN is 6 to 32 digits, stored as `pbkdf2-sha256$600000$<salt>$<key>` (mode 0600). Verification is
  constant time.
- Login and any other PIN check share one global counter: 5 wrong PINs lock logins for 15 minutes
  (`maxFails`, `lockoutFor`). It is global on purpose: per-IP counters would let an attacker rotate
  addresses. Failures and lockouts are in the audit log, and the 24-hour failure history survives restarts.
- A session is 32 random bytes in an `HttpOnly; Secure; SameSite=Strict` cookie, valid for 12 hours of
  idleness and **bound to the Access identity (email) that logged in**. `sessions.json` beside the PIN file
  stores only SHA-256 hashes of tokens, so a panel restart does not ask for the PIN again and the file
  cannot be used to log in.
- Live connections (the SSE streams, the Browser and VNC websockets) re-check the session on their keep-alive
  tick and close when it is gone (Lock, expiry). `peekSession` checks without extending the idle time: an
  open stream is not user activity.
- Audit log: append-only JSON lines (`-audit-file`): logins, PIN failures, lockouts, Access rejects,
  kills, file operations, terminal typing (once a minute per pane), creates, side threads and so on.
  The client address is `Cf-Connecting-Ip` when present, else the socket address; on the agent listener it
  is the literal `agent`.

### Local use without Cloudflare

`-insecure-no-access` skips only the Access gate. The PIN login, sessions, CSP and cross-origin checks stay.
`validateConfig` still insists on a loopback `-addr`, and `main` logs a warning at start. See
[HOSTING.md](HOSTING.md#running-without-cloudflare).

## Live data: the sampler and server-sent events

Pages do not poll. A page opens `GET /api/stream?view=<res|ci|term|ai|files|browser>` (server-sent events,
gzip when accepted) and gets a frame per tick.

- `sampleLoop` (server.go) ticks every 2 s while any stream is open and every 10 s with none, so
  notifications still catch things that happen while nobody is looking. A new subscriber wakes the loop
  so its first frame is immediate.
- One `tick` reads `/proc` (`sys.go`: CPU, memory, pressure, disks, network, process groups), the
  zellij sessions and panes (`terminals.go`), the CI page's state (`ci.go`, every 5 s: what the background
  GitHub and AWS reads last brought) and the sockets (every
  10 s, only while a page is open), then runs the bookkeeping (notifications) and sends each client the data for **its** view plus a small `badges`
  object for the sidebar.
- Only the `res`, `ci` and `term` views carry data in the frame. `ai`, `files` and `browser` get badges
  only and fetch their own data from their own routes.
- A client that cannot keep up skips frames (`client.send` drops when its buffer is full) and gets the
  next state instead of a backlog.
- Per-pane streams are separate SSE routes: `GET /api/pane/stream?session=&pane=&mode=screen|chat` and
  `GET /api/ai/stream` (the assistant chat).

The agent API can ask the sampler for one tick of a view on demand (`look` in agent.go), which is what
`GET /agent/snapshot` does.

## Websockets

The standard library has no websocket, and the project takes no dependencies, so `ws.go` implements RFC 6455
(version 13 only, no extensions, no subprotocols): the server side for the panel's pages and a client for the
agents' Chromium debugging sockets. `wsUpgrade` accepts a handshake only from the same origin, because a
socket is not covered by the cross-origin check and the cookie alone is not enough.

| Route | File | What goes over it |
|---|---|---|
| `GET /api/browser/ws` | browser.go | JSON both ways; JPEG/WebP frames and patches down as binary; mouse, keys, touch up |
| `GET /api/browser/devtools/ws/{tab}` | browserdevtools.go | the DevTools frontend's protocol, relayed to the tab |
| `GET /api/browser/vnc` | browservnc.go, vnc.go | RFB (VNC) bytes between noVNC in the page and the Xvnc display of the owner's Chromium |
| `GET /api/pane/vnc` | vnc.go | RFB for an xterm that runs a zellij client on a pane |

Flow control is by acknowledgement: the browser view has at most two frames in flight, and Chromium's
screencast is acknowledged only when some viewer has room. Anything that waits on Chromium runs on one
ordered worker per viewer, off the read loop, so input is never stuck behind a slow page.

## zellij integration

zellij is driven only through its CLI (`zellij.go`), always as argv, never through a shell.

- **Binary:** `zellij` from `PATH`, else `~/.local/bin/zellij`.
- **Environment:** every child gets `cleanEnv`, which drops `ZELLIJ*`, `CLAUDE*` and `AI_AGENT`. The panel
  may itself have been started from inside an agent's pane, and a nested `claude` or zellij must not
  think it is a child of that one.
- **Discovering sessions:** from `/proc`, not from `zellij list-sessions`. A session is live when a
  process named `zellij` with a parent of 1 owns a socket in `contract_version_*` under the directory zellij
  uses: `$ZELLIJ_SOCKET_DIR`, else `$XDG_RUNTIME_DIR/zellij` (set by every systemd login), else `$TMPDIR` (or
  `/tmp`)`/zellij-<uid>` (`defaultSockDir`, `zellijSessions` in sys.go). If zellij keeps its sockets somewhere
  else (it ran with another `XDG_RUNTIME_DIR` or `TMPDIR`, say), the panel sees no sessions.
- **Structure:** `zellij --session S action list-panes --json --all` gives tabs and panes (ids, titles,
  sizes, geometry, exit status). It is called at most about every 3 s per session, and only while a
  Terminals page is open, because every CLI call makes the zellij server re-broadcast its state to its
  plugins.
- **Reading a pane:** `dump-screen --pane-id terminal_N` (optionally `--ansi`) for the plain screen, and
  `zellij --session S subscribe --pane-id terminal_N` for the live view in the drawer. That subscribe
  process exists only while a drawer is open.
- **Typing into a pane:** `paste`, `write-chars`, `write` (raw bytes) and `send-keys`. Everything the page
  or an agent types is audited.
- **Creating and closing:** `attach --create-background`, `new-tab`, `new-pane`, `close-pane`,
  `close-tab-by-id` and `delete-session --force`. A new Claude or Codex pane gets the command typed into its shell: the value of `CP_CLAUDE_CMD`
  (default `claude`; `claudeCmd` in panes.go) for "Claude", `codex` for "Codex", `omp` for "omp" and the value of
  `CP_AGY_CMD` (default `agy`; `agyCmd` in agy.go) for "agy", the value of `CP_DEVIN_CMD` (default `devin`; `devinCmd`) for
  "Devin" (`termNew` in panes.go; a resume types
  `$CP_CLAUDE_CMD --resume <session id>`, `$CP_AGY_CMD --conversation <id>` for an agy, `$CP_DEVIN_CMD --resume <id>` for a Devin). Those commands must resolve in the pane's shell.
- **Headless attach:** zellij 0.45 only creates tabs while some client is attached, so `attachHeadless`
  runs `zellij attach` inside a pty made with util-linux `script`, at the session's own size, for the
  few moments that is needed. `fit.go` uses the same trick to size a tab to the room the page has.
- **Terminal as VNC:** `GET /api/pane/vnc` runs an `xterm` with a zellij client on a private Xvnc display
  and bridges it (vnc.go). Optional; without Xtigervnc the page falls back to the screen stream.
- **Status plugin:** `-status-dir` (default `/tmp/claude-tab-status`) is read for `<session>.json` files
  written by the `claude-tab-status` zellij plugin. It is a fallback signal (Codex status, and a Claude with
  no session file yet). The panel works without it; see below.

## Agents' status and transcripts

The status of a Claude pane is read from Claude Code's own files, not from screen scraping:

- Claude Code's hook events (`hookstate.go`), first. A real panel writes `<state>/cp-state-hook.sh` (POSIX sh and
  `jq`, a few ms per event) and registers it in `~/.claude/settings.json` for `SessionStart`, `UserPromptSubmit`,
  `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, `Notification`, `Elicitation`,
  `ElicitationResult`, `Stop`, `StopFailure`, `PreCompact`, `PostCompact` and `SessionEnd`, next to the owner's
  own hooks (backed up first as `settings.json.bak-cp-<time>`; nothing is written when nothing changed;
  `control-panel claude-hooks remove` takes it out; a test panel never touches `~/.claude`). The settings entry
  runs the script only while it exists, so a removed panel leaves no failing hook. The script appends one line per
  event of a Claude in zellij to `<state>/claude-hooks/<session id>.jsonl`: time, event, tool, notification type,
  a one-line detail of at most 120 characters, and a `Stop`'s background tasks; never a prompt, a tool's input or
  its output. Past 64 KB a log keeps its newest 16 KB; logs untouched for two days are deleted. `hkReduce` folds
  the newest 16 KB into a state (subagents' events, which carry an agent id, are skipped): `UserPromptSubmit` and
  tool events working (the tool and its detail), `PermissionRequest` and `AskUserQuestion` asking, `Stop` waiting
  or background (its `background_tasks`), `StopFailure` error, `PreCompact` compacting, `SessionStart` ready,
  `SessionEnd` exited. It wins over the session file below unless that file has since moved to another status
  (`hkView.wins`): an Esc ends a turn, and an approved permission starts its tool, with no event at all. A Claude
  started before the hook was registered is read as before until it restarts.
- `~/.claude/sessions/<pid>.json` (`claude.go`): `status` busy/idle/waiting, `waitingFor`, session id. It is
  trusted only if the pid is alive and its start time matches, so a stale file cannot mislead. The pid to pane
  mapping comes from the sampler (the process whose parent is the zellij server owns the pane; its descendants
  belong to it).
- `~/.claude/projects/<slug>/<sessionId>.jsonl` (`transcript.go`): the conversation. The pane drawer's Chat
  tab is built server-side from it (user, text, tool calls with results, notes), the last ~200 items first and
  "Load earlier" by byte offset. Subagent transcripts are read from `<sessionId>/subagents/agent-*.jsonl`.
- `~/.cache/claude-statusline/<session>.json` (optional): if a Claude Code status-line script saves its
  input there, the panel shows Claude Code's own cost and context-window numbers (`ccStatus`, claude.go);
  otherwise it infers the window from the model.
- Codex (`codex.go`): the rollout file `~/.codex/sessions/.../rollout-*-<id>.jsonl` is copied, entry by entry
  as it grows, into a file in Claude Code's transcript format, so the chat, the peek and the agent API read it
  like any other. Codex status comes from the status plugin's word and from the rollout. An older Codex keeps its
  rollouts open itself (found through `/proc/<pid>/fd`). A newer one (0.17x) is only the screen: its conversations
  run in Codex's one app-server daemon (`~/.codex/app-server-daemon/daemon.pid`), which holds every pane's rollout
  open. `codexThreads` gives each pane the thread whose name (`~/.codex/session_index.jsonl`) is in the pane's title,
  where Codex puts it; a thread not yet named goes to the oldest Codex started in its folder before it. A pane's
  subagents are the daemon's threads its copy recorded starting.
- omp (`omp.go`): the session file omp keeps open, `~/.omp/agent/sessions/<folder>/<time>_<id>.jsonl` (found
  through `/proc/<pid>/fd`), is copied by the same copier into `~/.cache/control-panel/omp/<id>.jsonl`. An edit
  or a to-do update is written when its result comes, from the result's details (the diff, the whole list). A `task`
  call becomes one Agent call per subagent, with a meta file in the copy's `subagents/` folder; each subagent's
  session file (`<parent's file less .jsonl>/<name>.jsonl`) is copied there as `agent-<name>.jsonl` while it is
  written, and omp's `task-label` model calls rename it. Its status comes from the copy alone: omp has no hooks. Its
  ask dialog is read from the screen by `ompPrompt` and answered by `ompSteps` (`promptOf` picks the reader by kind).
  omp writes a reply only once it is whole, so a real panel installs the extension `omp_live.js` as
  `~/.omp/agent/extensions/cp-live.js` (`ompLiveInstall`; never over a file of that name that isn't the panel's). On
  omp's `message_update` events it keeps the reply so far in `~/.cache/control-panel/omp/live/<omp's pid>.json` (one
  omp session line, long text cut to its end, at most every 300 ms) and removes it when the reply ends. The chat stream
  reads it once a second (`ompLive`, through the same translation) and sends it as `{"t":"live","items":[…]}`; an
  empty `live` takes it away once the whole reply is in the copy. A file not written for two minutes is a dead omp's.
- agy (`agy.go`): the conversation an agy holds open, `~/.gemini/antigravity-cli/conversations/<id>.db` (found
  through `/proc/<pid>/fd`), names its step log `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`,
  which the same copier copies into `~/.cache/control-panel/agy/<id>.jsonl`. A tool result names no call, so results
  take the pending calls in turn. Its status comes from the copy, and, once the log has been still for 10 s
  (`agyQuiet`), from its screen (`agyRead`, at most every 5 s): no spinner and no dialog is a turn you stopped, or one agy's
  service refused when an error ("⚠ …") is the last thing above its input box (`agyWarn`). Its
  dialogs are read by `agyPrompt` and answered by `agySteps`. A real panel links Claude Code's skills into
  `~/.gemini/antigravity-cli/skills` at start (`agySkillsLink`).
- Pane states (`terminals.go`): `asking`, `waiting`, `working`, `background`, `compacting`, `error`, `ready`,
  `stalled` (busy for 15 minutes with no transcript write, no tty output and under 2% CPU), `idle`, `running`,
  `stopped`, `stuck`, `exited`.
- A TUI that blocks on a question (permission prompts, option lists) is parsed from the screen
  (`parsePrompt`, zellij.go) so the page and the agent API can answer by choosing an option.

## The agent API (port 7778)

`agent.go` serves a second `http.ServeMux` on `-agent-addr`. It reuses the web handlers where it can, so a
write made through it is audited exactly like the page's, with the client shown as `agent`.

- **Auth:** `Authorization: Bearer <token>`, compared in constant time. The token is read from
  `-agent-token-file` (default `~/.config/control-panel/agent-token`); if the file is missing or shorter than
  32 characters the panel creates it (32 random bytes, hex, mode 0600) at start. No Cloudflare Access, no
  cookie: the guard is that only local processes can reach the loopback port and only readers of the token file
  have the token.
- **Routes** (all under `/agent/`):

| Route | Method | Purpose |
|---|---|---|
| `snapshot?view=` | GET | one sampler tick of a view (`res`, `ci`, `term`) |
| `pane/screen?session=&pane=` | GET | the pane's screen and, if a TUI is blocked on a question, the parsed prompt |
| `pane/chat?session=&pane=&n=` | GET | the last items of the Claude transcript in a pane (default 30, at most 300) |
| `pane/files` | GET | files that pane's session wrote or handed over |
| `pane/input` | POST | type text, press keys, or choose a prompt option |
| `pane/codexmodel` | POST | switch a Codex pane's model |
| `term/new`, `term/close` | POST | open or close a session, tab or pane |
| `notes` | GET | the panel's notifications, newest first |

- **Contract with vm-agent.** The consumers are in the sibling `vm-agent` repository: `mcp/vm_mcp.py`
  (the MCP server Hermes loads), `bin/jarvis` and `hermes/scripts/fleet_pings.py`. The
  contract tests are `vm-agent/mcp/contract/*_test.go`, run by `vm-agent/mcp/contract/run.sh <control-panel
  checkout>`: the script copies this repository to a temp directory, drops the test files in, and runs them
  against the real handlers with a fake zellij and a fake Hermes. Any change to a route, field or status in
  `agent.go` (or in the page handlers it shares, such as `notesList` and `paneFiles`) has to keep that suite
  green.
- **Owner-only decisions stay off this API.** They are page routes behind the login (`/api/*`), never
  `/agent/*`.

## The assistant and the Hermes proxy

`assistant.go` is the server side of the J.A.R.V.I.S view. It does not run a model; it talks to a separate
Hermes agent (the vm-agent repository sets one up):

- chat turns go to Hermes' API server at `-ai-url`, authenticated with the key in `-ai-key-file`
  (written by vm-agent's `setup.sh`);
- every channel's conversation (Telegram DMs, the panel's own `panel` session, agent messages) is merged
  into one chat, Main, each message labelled with its channel; what the page sends goes to the panel session.
  Main is the only conversation: Hermes sessions of any other kind (cron runs, other API clients, the
  `thread-<id>` sessions an earlier version kept) are not read;
- the page's "Connections" and "control room" panels use Hermes' own dashboard through a reverse proxy
  (`hermesProxy` in assistant.go): `/hermes/` plus the dashboard's absolute asset paths (`/assets/`,
  `/fonts/`, ...) go to `127.0.0.1:9119`, behind the same login. The proxy strips the panel's own
  credentials (`Cf-Access-Jwt-Assertion`, the `cp_session` and `CF_Authorization` cookies, `Origin`,
  `Referer`) before forwarding and adds the dashboard's session token itself.
- with no Hermes running, the view says the assistant is not set up (no key file) or answers 502 for the
  dashboard; the rest of the panel is unaffected.

## Embedding the web UI

The whole UI is the `web/` directory, compiled into the binary:

```go
//go:embed web
var webFS embed.FS
```

At start `loadAssets` (server.go) walks it once and, for every file, keeps the bytes, a MIME type, a
short content hash and a pre-gzipped copy. It rewrites `index.html` so that each asset name it mentions
becomes `name?v=<hash>`, and sets the page version to a hash of that rewritten file. Assets requested with
the right `?v=` get `Cache-Control: private, max-age=31536000, immutable`; `index.html` is `no-cache` with
an `ETag`, so a launch revalidates it with a 304. Consequences:

- **Editing anything under `web/` needs a rebuild** (`go build`) before the running panel serves it. The run
  scripts rebuild on every start.
- New files in `web/` are picked up automatically (the walk covers the tree), but they only get a cache-busted
  URL if `index.html` mentions their exact quoted name, or a script loads them through a
  `<meta name="lib-...">` tag.
- `web/novnc/` is served by the same handler under `/novnc/`.
- Every `.js` and `.css` file directly in `web/parts/` is loaded by the page, after the built-in scripts:
  `loadAssets` puts their tags where `index.html` has `<!-- parts -->` (`partsTags`, `hooks.go`).
- `GET /cpc-specs.js` (`catalog.go`) answers `window.CPC_SPECS = [...]`, every valid spec in
  `web/components/*.json`, and loads before `components.js` and `app.js`, so the component registry has its specs
  before any chat draws.
- `stt_worker.py` is embedded separately (`//go:embed stt_worker.py`) and written to the state directory when
  dictation first runs.
- The UI is plain JavaScript with no build step and no framework. `app.js` owns the sidebar, the live view,
  the pane drawer and the Resources page; `terms.js`, `files.js`, `browser.js` and `assistant.js` are the other
  pages, `web/parts/ci.js` the CI page, `components.js` the registry both chats draw components through, and
  `web/parts/sidetabs.js` the side panel whose tabs hold what a chat opens beside it. Large libraries load the
  first time a page needs them (`<meta name="lib-...">` in `index.html`).

## State on disk

Everything the panel keeps is under the user's home directory. Nothing is stored in the repository.

| Path | What |
|---|---|
| `~/.config/control-panel/pin` | PBKDF2 hash of the PIN (`-pin-file`) |
| `~/.config/control-panel/sessions.json` | hashes of live login sessions |
| `~/.config/control-panel/agent-token` | bearer token for the agent API (`-agent-token-file`) |
| `~/.config/control-panel/limits.json` | the balancer's rules |
| `~/.config/control-panel/ci.json` | the CI page's settings (`-ci-config`); written by you |
| `~/.local/state/control-panel/` | the directory of `-audit-file`: `audit.jsonl`, `notes.json`, `tokens.json`, `du.json`, `assistant.json`, `chapters.json`, `digests.json`, `compact.json`, `client-errors.jsonl`, `files-timings.jsonl`, `uploads/`, `btw.json` and `btw/` (side threads and their digests), `skills/cp-components/SKILL.md` (the generated skill) |
| `~/.claude/skills/cp-components`, `~/.agents/skills/cp-components` | symlinks to the generated skill's folder, for Claude Code and omp (not made by a test panel) |
| `~/.omp/agent/extensions/cp-live.js` | the omp extension that shares a reply while it streams (`omp_live.js`; not written by a test panel) |
| `~/.cache/control-panel/omp/` | the copies of omp's session files, and `live/<pid>.json`: each omp's reply under way |
| `~/.cache/control-panel/agy/` | the copies of agy's step logs |
| `~/.gemini/antigravity-cli/skills/<name>` | symlinks to Claude Code's skills, for agy (`agySkillsLink`; not made by a test panel) |
| `~/.cache/control-panel/snaps`, `~/.cache/control-panel/pipelines` | HTML snaps drawn in chats, stored by content hash; agents' deploy spec files |
| `~/.local/state/control-panel/browser/` | the owner's Chromium profile, tabs, DevTools files, logs |
| `~/.local/state/control-panel/agent-browsers/` | agents' browser registry, timelines and recordings (trails) |
| `~/.local/share/control-panel/browser-bin` | the mirror of Chromium builds used by the agent-browser wrapper |
| `~/.cache/control-panel/thumbs` | Files thumbnails (30 days unused) |
| `~/jarvis-files/uploads` | files attached to a J.A.R.V.I.S chat message |
| `run/` in the repository (git-ignored) | pid files and logs written by `ensure-panel.sh` |

All state files are written atomically (`writeFileAtomic`: temp file, rename), mode 0600 where they hold
anything private.

## Background work and its cost

Most loops only read the machine. Two things start model runs through the `claude` CLI (`claude -p`),
so they spend tokens on the account that CLI is logged in to:

- `chapters.go` writes one line per stretch of the J.A.R.V.I.S chat (haiku), `digest.go` rewrites agents' messages
  readably (haiku). Both run from `chaptersLoop`, a minute after start and then every 4 minutes, and each pass
  handles the stretches and messages that have no summary yet.

A side thread (`btw.go`) also runs `claude -p`, but only as the owner's explicit action, one turn per comment or
reply, so `CP_NO_BACKGROUND_MODELS` does not stop it. The CI page asks GitHub and AWS only while a browser has the
panel open (and GitHub every 5 and 10 minutes otherwise when `notify` names someone); `cp:pipeline` asks GitHub only
when a card polls. Both keep an hourly cap (1,200 and 600 calls).

Setting `CP_NO_BACKGROUND_MODELS=1` in the panel's environment turns them off (`chaptersLoop` logs
that and returns). Other switches: `CP_NO_AGENT_WATCH` (do not install the agent-browser wrapper),
`DOCKER_HOST` (the Docker socket a chat's stack chip reads), `BR_DEBUG` (browser protocol logging) and
`BR_NOCAP` (a debugging switch that turns off the sharp captures `browserpatch.go` takes).

The context compactor (`compact.go`) is on by default: when a Claude's context passes 60% it types `/compact`
into the pane once the turn is over. `-compact-sessions` limits it to sessions whose name matches a regexp, and
the page can switch it off or change the limits (`POST /api/compact`).

## Concurrency and safety habits

- Each source fails independently: a data source that errors shows `unavailable` in its card; the others keep
  working.
- Every action takes argv, never a shell string (`actions.go`): `kill` (SIGTERM, then SIGKILL after 5 s if
  it is still the same process) refuses PID 1, other users' processes, the panel, `cloudflared`, `zellij`
  and a Cube dev-VM image's own processes (`killGuard`).
- Files operations are confined to `~` and `/tmp`, and refuse paths the panel itself needs (SSH keys, its own
  folders, Claude's credentials). Delete has no bin.
- The Docker reads (`docker.go`) are GET only: the panel never starts, stops or execs a container.
- The balancer (`limits.go`) can only do what an unprivileged user can: CPU affinity, nice, idle IO priority,
  SIGSTOP/SIGCONT. It never touches the panel, `cloudflared` or another user's processes, and it will not
  pause the processes `killGuard` protects (zellij, a Cube image's own).
- Expensive reads are cached with a reason: transcripts are tailed from the last size, `du` runs niced and
  rarely, the file-name index is rebuilt every 10 minutes, GitHub lookups (`gh`) are cached for 30 s to 10 min.
