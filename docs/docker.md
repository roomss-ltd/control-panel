# The local Docker stack in a chat

When a chat (a pane drawer) is open, the header shows whether a local Docker Compose stack belongs to the checkout the
pane works in, and a sheet above the chat shows that stack: its containers, their state, figures, ports and logs. It
is a read-only, local view in the spirit of a Kubernetes dashboard. Code: `docker.go`, `web/parts/stack.js`,
`web/parts/stack.css`; tests: `docker_test.go`.

## What you see

- **The chip**, after the chat's state pill, on every pane chat:
  - the stack's compose project and its count, `shopfront · 2/3 up`, with an orb: green when every container runs,
    amber when some do, grey when none do. A long project name is cut short (the whole one is in the tooltip). Click it
    to open or close the sheet.
  - a faint **no stack** when no compose stack runs from this checkout;
  - a faint **docker off** when the panel cannot reach Docker; the reason (for example a permission error on the
    socket) is in its tooltip. "no stack" and "docker off" are kept apart on purpose: one means "there is none", the
    other "can't tell".
- **The sheet**, between the header and the chat (the chat column keeps its width):
  - a summary: the compose project, the folder, how many containers run, and the stack's CPU and memory totals;
  - one row per container: service, image, state and health (with an orb), uptime (or Docker's own status for a
    stopped container, cut to the column's width; the whole status is on hover), CPU, memory, ports and restarts. A
    published port is a `localhost:<port>` link that opens in the panel's Browser, which runs on the same machine as
    the stack (⌘- or Ctrl-click opens a new tab instead). If the Browser has already failed to start, the link opens a
    new tab; if it fails to start while the click waits for it, a message says so (the wait lasts as long as the
    Browser is starting, which can take a minute, and at most two);
  - click a row (or Enter on it) for that container's **logs**: the last 200 lines, then new lines every 2 s while
    **Follow** is on; stderr lines are tinted red; a filter box; a copy button (copies the lines shown). Colour codes
    are stripped. Escape clears the filter, then closes the logs, then folds the sheet. The logs close by themselves
    when their container goes (the stack taken down, or the container recreated under a new id).
  - Whether the sheet is open is remembered per folder in the browser (`localStorage`, `stack.open:<folder>`). It
    also applies when the stack comes up while the chat is already open.
  - On a narrow phone the table drops the Image column (it is in the row's tooltip), the State column (the service's
    orb carries it), Restarts while every count is 0, and the private port after a link, so the ports fit without
    scrolling sideways.
- The panel never starts, stops, restarts or execs into a container. Use the terminal for that.

## How a pane finds its stack

1. The folder is the pane's checkout root (`git.root`, the worktree itself for a worktree), so a pane working in a
   subfolder still finds the stack. A pane outside any checkout uses its own folder.
2. The panel lists every container, stopped ones too, whose compose label
   `com.docker.compose.project.working_dir` is that folder. Compose sets it to the folder of the compose file (or
   `--project-directory`).
3. If there are none, it reads `COMPOSE_PROJECT_NAME` from `<folder>/.env` and lists the containers of that compose
   project (`com.docker.compose.project`). This finds a worktree's stack when its compose file lives elsewhere.

## Routes

Both are owner routes (a signed-in session) and GET only.

| Route | Answer |
|---|---|
| `GET /api/pane/docker?session=&pane=` | `{root, project, found, running, total, cpu, mem, containers:[{id, name, service, image, state, status, health, startedAt, restarts, cpu, memUsage, memLimit, ports:[{private, public, ip, type}]}], err}`. `err` is set (and `found` false) when Docker cannot be reached. 404 when the panel has not sampled that pane. |
| `GET /api/docker/logs?id=&tail=200&since=<unix>` | `{lines:[{t, stream: "out"\|"err", text}], until}`. `tail` is at most 2,000. `since` is a Unix time with up to nine decimals; pass the previous answer's `until` (just after its last line) to get only newer lines. A container without a compose project label is refused with 403; one Docker does not know answers 404. |

`cpu` is a percentage where 100 is one busy core, as `docker stats` counts it; `memUsage` is the memory in use less the
page cache the kernel can drop, also as `docker stats` shows it. The pane route's answer is cached for 3 s per folder.

## How it talks to Docker

- Through the Docker Engine API on its unix socket: `DOCKER_HOST` when it is `unix://…`, else
  `/var/run/docker.sock`. The panel's user must be able to open the socket (on Linux, be in the `docker` group).
- **GET only.** Membership of the `docker` group is equivalent to root on that machine, so the panel only reads.
- **Unversioned API paths** (`/containers/json`, not `/v1.41/containers/json`): Docker Engine 29 refuses old API
  versions, and an unversioned path gets the daemon's current one.
- Timeouts: 2 s per call, 5 s for a stats call (`stats?stream=false` samples the CPU twice, a second apart). At most 8
  calls run at once, whoever makes them.
- Polling, from the page: the chip every 5 s (so a stop or start shows within seconds with the sheet closed too; the
  3 s cache keeps it to one Docker read per folder however many tabs ask), the open sheet every 3 s, followed logs
  every 2 s; all of it only while the drawer shows a pane and the browser tab is visible. Followed logs stop when
  Docker no longer knows the container, and the sheet is read again at once.

## For the owner

The machine the panel runs on has the Compose v2 plugin (`docker compose …`) but no `docker-compose` binary, so a
project whose scripts call `docker-compose` (for example a `make start-local` target) fails there. A two-line wrapper
fixes it:

```sh
printf '#!/bin/sh\nexec docker compose "$@"\n' > ~/.local/bin/docker-compose && chmod +x ~/.local/bin/docker-compose
```

The panel itself does not need it: it reads the Docker API directly.
