# AGENTS.md

Guide for a coding agent (or a new contributor) working **in** this repository. For what the panel is and how to
run it, read [README.md](README.md); for the design, [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); for each
feature, [docs/FEATURES.md](docs/FEATURES.md).

## The shape of the repo

- One Go module, `control-panel` (see `go.mod` for the Go version), **a single `package main` at the repository
  root**, and no third-party Go dependencies. The web UI is plain JavaScript in `web/`, embedded with `go:embed`.
- It runs as a normal user on a Linux VM and reads that user's `/proc`, zellij sessions, `~/.claude`, files and
  git checkouts. Nothing here may assume a particular user name, host name, or home directory: use
  `os.UserHomeDir()` (or the `home` the server already carries as `s.cfg.home`) in Go and `$HOME` in shell.

## Where things live (file-name map)

Files are grouped by a name prefix; find the cluster, then the file.

| Prefix / file | Responsibility |
|---|---|
| `main.go` | flags, the `set-pin`, `btw-hook` and `claude-hooks` subcommands, starting the loops and both listeners |
| `server.go` | `config`, `newServer`, the built-in web routes (`handler()`), middleware, SSE, asset loading, `writeJSON`, `writeFileAtomic` |
| `hooks.go` | the extension points: `routeHooks` (routes a feature file adds from its `init()`) and the `web/parts/` loader |
| `auth.go` | Cloudflare Access JWT verification, PIN hash/verify, lockout, sessions, audit log |
| `agent.go` | the loopback **agent API** (`/agent/*`) and its bearer token |
| `sys.go`, `actions.go`, `limits.go`, `disk.go`, `tokens.go` | `/proc` sampling and grouping, kill with its guards, the balancer, disk usage, token use |
| `ci.go`, `ci_progress.go`, `ci_remote.go`, `ci_aws.go` | the CI page: `ci.json` settings, GitHub's runners, queue and finished runs (budgeted, ETags), and the AWS runner hosts through the `aws` CLI |
| `zellij.go`, `terminals.go`, `panes.go`, `fit.go`, `unqueue.go`, `dirs.go`, `vnc.go` | zellij CLI wrapper and prompt parsing; the Terminals model; pane HTTP handlers; tab sizing; cancelling queued messages; start-folder list; terminal-as-VNC |
| `hookstate.go` | each agent's state from Claude Code's hook events: the hook script, its registration in `~/.claude/settings.json`, the event logs and `hkReduce` |
| `claude.go`, `codex.go`, `omp.go`, `agy.go`, `devin.go` (with `sqlite.go`, a read-only SQLite reader), `transcript.go`, `agents.go`, `artifacts.go`, `skills.go`, `compact.go`, `pr.go`, `ship.go`, `git.go` | agents as the panel sees them, and what they produce |
| `browser.go`, `browserpatch.go`, `browserports.go`, `browserdevtools.go`, `browservnc.go`, `cdp.go`, `ws.go` | the owner's Chromium, its stream, localhost list and Run, DevTools, CDP client, websockets |
| `browseragents.go`, `browsertrails.go`, `browsercalls.go` | agents' browsers: registry, the `vm_browser` wrapper, recordings, captured API calls |
| `fs.go`, `fsindex.go`, `fsthumb.go`, `fsxlsx.go` | Files: routes, the name index, thumbnails, in-place xlsx patching |
| `assistant.go`, `aisession.go`, `aicard.go`, `chapters.go`, `digest.go`, `telegram.go` | the J.A.R.V.I.S view and its Hermes proxy |
| `notes.go` | notifications |
| `todos.go` | each agent's to-do list for the Terminals page (`GET /api/term/todos`) |
| `catalog.go` | the component specs: `GET /cpc-specs.js` for the page, and the `cp-components` Claude Code skill generated from them |
| `btw.go` | side threads on a comment: forked Claude sessions per thread (`/api/btw*`) and the `btw-hook` digest for the main session |
| `pipeline.go` | `cp:pipeline`: a deploy's spec file resolved against GitHub's runs, jobs and steps (`/api/pipeline`), budgeted |
| `docker.go` | the local Docker stack behind a chat's checkout, read-only over the Docker socket (`/api/pane/docker`, `/api/docker/logs`) |
| `stt.go`, `stt_worker.py` | dictation |
| `web/` | the UI (`app.js` shell and live pages, `terms.js`, `files.js`, `browser.js`, `assistant.js`, `components.js` the component registry, ...); `web/novnc/` is third-party and must stay as upstream ships it |
| `web/parts/` | feature scripts and styles every page loads after the built-in ones (component renderers `comp-*.js` and the shared branch graph `comp-graph.js`, the side panel `sidetabs.js`, the file viewer, the code editor, btw, the Docker stack, the CI page) |
| `web/components/` | one JSON spec per chat component (`<name>.json`): its schema, description and examples |

## Conventions

- **Format and vet**: `gofmt` and `go vet` must be clean. Check with
  `go build ./... && go vet ./... && gofmt -l . | grep -v novnc` (nothing should print after the build).
- **Comments**: every exported identifier and every non-trivial unexported function has a godoc-style comment that
  starts with its name; each file opens with (or has near the top) a short comment saying what the file is for.
  Comments say what and why, in plain English for a newcomer, not the history of how the code got there.
- **Tests next to the code**: `foo.go` is tested by `foo_test.go` in the same package. Use `t.TempDir()` for state
  and the fakes the tests already have (`newTestServer` in `server_test.go` with a fake zellij and a fake Access,
  `newFsEnv`, `fakeHermes`, ...). A bug fix comes with a test that fails without it.
  Do not weaken an assertion to make a test pass.
- **No new dependencies.** Go: standard library only (the websocket, the JWT check and the CDP client are written
  in-tree on purpose). JavaScript: no framework, no bundler in the run path. The libraries in `web/` are vendored
  files; `scripts/vendor/build.sh` regenerates the ones it owns, and `THIRD_PARTY.md` lists them. Add to both if
  you vendor another.
- **`web/` is embedded.** Changing anything in it needs `go build` before the running panel serves it
  (`./ensure-panel.sh restart` does that). `index.html` names each asset by exact quoted name and `loadAssets`
  rewrites those names to `name?v=<hash>`; a script that loads another file lazily does it through a
  `<meta name="lib-...">` tag in `index.html`.
- **Run external programs as argv, never through a shell**, with `cleanEnv(os.Environ())` so a panel started from
  an agent's pane does not leak `ZELLIJ*`, `CLAUDE*` or `AI_AGENT` into children. Validate every name, path and
  number that reaches a command (`sessionNameRe`, `cleanName`, `resolveDir`, `paneParams`).
- **Every write is audited**: `s.audit.add(event, detail, clientIP(r))`. State files are written with
  `writeFileAtomic` (temp file, rename) and mode 0600 when private.
- **Both listeners stay on loopback.** `validateConfig` and `validAgentAddr` enforce it; do not add a flag that
  weakens it.
- **Each data source fails alone.** A reader that errors reports it for its own card and the rest of the page
  keeps working; do not let one failing source take down a tick.
- **Gentle on the machine.** The sampler runs every 2 s with a page open and 10 s without; anything expensive is
  cached or incremental (see how `transcript.go`, `tokens.go`, `fsindex.go`, `disk.go` do it). Calling the zellij
  CLI makes the zellij server re-broadcast to its plugins, so keep those calls rare.
- **JavaScript**: `'use strict'`, a short header comment per file saying what it is for, comments on non-obvious
  functions, text inserted with `textContent` or `esc()` (never raw HTML from a file, a transcript or a model).
  Pure helpers shared with tests live in `web/lib.js`.
- **No personal data, ever.** No real names, company or project names, hostnames, e-mail addresses, IDs,
  tokens or machine paths in code, comments, tests, fixtures or docs. Use `owner`, `example-org/example-repo`,
  `panel.example.com`, and neutral fixtures.
- **Behaviour-preserving cleanups.** Do not rename exported or shared identifiers or change signatures just for
  taste; the vm-agent contract (below) and the saved JSON files depend on current names.

## Extension points and the component protocol

New features live in their own files, so parallel work never fights over the shared ones:

- **Go routes**: a feature file registers them from an `init()` through `routeHooks` (`hooks.go`):
  `func init() { routeHooks = append(routeHooks, (*server).registerFoo) }`. `handler()` runs the hooks after the
  built-in routes. Owner routes are wrapped with `s.withSession`, as in `server.go`.
- **Web code**: a `.js` or `.css` file placed directly in `web/parts/` is loaded by every page through the
  `<!-- parts -->` marker in `index.html`, after every built-in script, sorted by name.
- **Names**: everything is one Go package and one page, so a new file's package-level Go names start with its own
  prefix (`todo`, `cpc`, `btw`, `pipeline`, `docker`, `ci`), and a `web/parts/` script wraps its code in a block
  `{ … }` or an IIFE and publishes only what it means to, as `window.<name> = …`. Two parts files with the same
  top-level `const` would stop the second one from loading.

**Components** are how a model's reply draws more than markdown, in both chats ([docs/registry.md](docs/registry.md)):

- The model writes a fenced block whose info string is `cp:<name>`. J.A.R.V.I.S also takes the legacy bare names
  (` ```chart `, ` ```table `, …); in the Claude chat a bare fence stays code.
- `web/components/<name>.json` is the single source of truth: the JSON Schema the registry validates against, the
  description (`summary`, `when`, `avoid`) the skill teaches, and examples that must validate (`components_test.js`).
- A renderer is a part, `(window.CPC_PARTS ||= []).push([name, {render, mount, unmount}])`. `render(data, ctx)`
  runs at the md stage and returns HTML; in the Claude chat its ctx is only `{chat: 'claude', cwd}` (the text is
  drawn, and cached per repository, before the pane is known), so anything that needs the pane (`send`, `side`,
  `key`) belongs in `mount(el, data, ctx)`, which runs in the page with the chat's full ctx. A part never validates
  again, uses only the `data-cpc-send` / `-open` / `-copy` / `-focus` actions, and puts every model value through
  `esc()` or `textContent`. Live parts poll on their own timer, skip a tick while off the page or hidden, and stop in `unmount`.
- `CPC.gallery(root, ctx)` draws every spec's examples and a broken body per spec: the quickest check that a part
  and the registry agree.
- At start-up the panel writes the `cp-components` skill from the specs into its state folder and links it into
  `~/.claude/skills` (never from a test panel, `-insecure-no-access`). A spec's wording is what a model reads:
  change `summary`, `when`, `avoid` and field `description`s with a cold model in mind.

## Build, run, test

```sh
go build -o control-panel .                    # the binary; web/ is inside it
./control-panel set-pin                        # once: the PIN (~/.config/control-panel/pin)
./control-panel -insecure-no-access            # local run on 127.0.0.1:7777 / :7778, no Cloudflare check
```

To try a change **without touching your real panel's state**, give the copy its own home and ports:

```sh
H=$(mktemp -d); mkdir -p "$H/tmp" "$H/run"; chmod 700 "$H/run"
HOME=$H TMPDIR=$H/tmp ./control-panel set-pin
env -u ZELLIJ_SOCKET_DIR HOME=$H TMPDIR=$H/tmp XDG_RUNTIME_DIR=$H/run \
  ./control-panel -addr 127.0.0.1:17777 -agent-addr 127.0.0.1:17778 -insecure-no-access -ai-url ''
```

(`XDG_RUNTIME_DIR` and `TMPDIR` also give that copy a private zellij socket directory, so it cannot see or touch
your sessions: zellij and the panel look in `$ZELLIJ_SOCKET_DIR`, else `$XDG_RUNTIME_DIR/zellij`, else
`$TMPDIR/zellij-<uid>`.)

| Check | Command |
|---|---|
| format, vet, build | `go build ./... && go vet ./... && gofmt -l . \| grep -v novnc` |
| a targeted Go test | `go test -count=1 -run 'TestName\|TestOther' .` |
| the whole Go suite | `go test .` (a few minutes) |
| the same without the shared-browser tests | `scripts/go-test-safe.sh ALL` (or `'<regex>'`); it excludes `TestBrowserLive`, `TestBrowserPatches`, `TestBrowserDevTools`, `TestAgentWatch`, which drive one real Chromium and should not run twice at once |
| JavaScript tests | `node --test *_test.js` (each `*_test.js` at the root; `node --check <file>` for a changed script) |
| vendored viewer libraries | `cd scripts/vendor && npm install && ./build.sh` |

Do not run tests that start zellij or Chromium against your live session, and do not point a test at the real
`$HOME`.

## The agent API contract with vm-agent

`agent.go` is the surface the sibling `vm-agent` repository is built on: its MCP server `mcp/vm_mcp.py`, the
`bin/jarvis` helper and `hermes/scripts/fleet_pings.py` all call `/agent/*` with a bearer token. The contract tests live there and run against **this** repository's real handlers:

```sh
sh ../vm-agent/mcp/contract/run.sh "$PWD"      # needs go, git and uv; RACE=1 for the race detector, RUN=<regex> to select
```

It copies this checkout (uncommitted changes included) into a temp directory, adds vm-agent's `*_test.go` files,
and runs them with a fake zellij and a fake Hermes. Rules that follow:

- A change to a route's path, method, request field, response field or status code in `agent.go`, or in a handler
  it shares with the page (`notesList`, `paneFiles`, `paneInput`, `termNew`, ...), must keep that suite green; if
  the change is intended, change vm-agent in the same breath and say so.
- Decisions that belong to the owner are **page routes** (`/api/*`, behind the owner's session), never `/agent/*`.
  Do not expose them to agents.

## Do

- Read the file and its test before changing it; follow the pattern of its neighbours.
- Keep a change small and local; extend a cluster of files rather than inventing a new layer.
- Write the failing test first for a bug, then fix.
- Update [docs/FEATURES.md](docs/FEATURES.md) or [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) when behaviour,
  routes, flags or on-disk state change, and the flag table in [README.md](README.md) when you add a flag.
- When you hit something that needs a product decision (a change in what a route returns, a rename, a new
  dependency), stop and ask rather than guess.

## Don't

- Don't add Go modules, npm runtime dependencies, a bundler, or a framework.
- Don't bind a listener to anything but loopback, and don't add a way around the Access check other than the
  existing `-insecure-no-access`.
- Don't build shell strings from user input, or put a secret in a flag, an environment variable, a log line or the
  repository.
- Don't edit `web/novnc/` or hand-edit the minified libraries in `web/`; rebuild or replace them as a whole.
- Don't commit `panel.env`, the built `control-panel` binary, `run/`, or anything under a real home directory.
- Don't make the test suite depend on network access, a real Hermes, a real GitHub account, or paid model calls.
  The code that would run `claude -p` is switched off in scratch instances with `CP_NO_BACKGROUND_MODELS=1`.
- Don't "fix" a machine-specific path (`/opt/vm_browser/...`, `vm_browser`, `/opt/cube/` in `killGuard`) by
  deleting it: it is how the agent-browser watcher detects the tool it needs, and how the kill guard spares the
  machine's own processes; it is inactive elsewhere by design.

## Known environment assumptions

These are in the code today. Know them before you are surprised by them:

- The value of `CP_CLAUDE_CMD` (default `claude`; `claudeCmd` in `panes.go`), `codex`, `omp` and the value of
  `CP_AGY_CMD` (default `agy`; `agyCmd` in `agy.go`) and of `CP_DEVIN_CMD` (default `devin`; `devinCmd` in `panes.go`, no chat) are typed into new panes; `$CP_CLAUDE_CMD --resume <id>`
  (`codex resume <id>`, `omp --resume <id>`, `$CP_AGY_CMD --conversation <id>`) is typed to resume (`panes.go`). The New session dialog calls the Claude choice "Claude Multi", for a box whose `CP_CLAUDE_CMD` is
  a multi-agent launcher; the value is the same command.
- Agents' to-do lists are read from Claude Code's `TodoWrite` tool calls (a Codex's `update_plan`, an omp's
  `todo`, an agy's `update_steps`). Recent Claude Code versions plan with their Task tools instead, which the panel does not read, and offer
  either only to some models: an agent started with `CLAUDE_CODE_ENABLE_TASKS=0 CLAUDE_CODE_ENABLE_TODO_TOOLS=1` in its environment
  writes `TodoWrite` again. An agent without it has no list on the page.
- The agent-browser wrapper activates only where `/opt/vm_browser/vm_browser.mjs` and
  `/opt/vm_browser/browser-binaries` exist (`browseragents.go`); `killGuard` (`actions.go`) also protects the
  processes of a Cube dev-VM image (`/opt/cube/`, `/workspace/.cube/`).
- zellij sessions are found from sockets under `$ZELLIJ_SOCKET_DIR`, else `$XDG_RUNTIME_DIR/zellij`, else
  `$TMPDIR` (or `/tmp`) `/zellij-<uid>`, in `contract_version_*` (`defaultSockDir`, `sys.go`).
- The Hermes dashboard is proxied from the fixed address `127.0.0.1:9119` (`server.go`).
- Project folders are looked up under `~/repos`, `~/projects` and `~/side-quests`.
