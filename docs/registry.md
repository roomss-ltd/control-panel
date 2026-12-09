# Components: the registry

Both chats (a Claude pane's chat and J.A.R.V.I.S) can show **components** in a reply: charts, tables, diagrams,
HTML snaps, artefacts, files, code spans, live pipelines and replay cards. A component is a fenced block whose info
string is `cp:<name>`; the panel validates its body against the component's spec and draws it. This page covers
the protocol, the registry that implements it, and the Claude Code skill that teaches it. Each component's own
renderer has its own page, linked from [FEATURES.md](FEATURES.md#components-in-the-chats).

## What the model writes

````
```cp:<name>[ key=value | key="value with spaces" …]
<body>
```
````

- The opening fence starts at column 0 with three or more backticks. The name matches `[a-z][a-z0-9-]{0,30}`.
- It closes on a line of at least as many backticks (CommonMark), so a body that holds a line of three backticks
  is fenced with four.
- A **json** body is strict JSON that must match the spec's `schema`. An **html** or **text** body is raw text;
  the opening line may carry attributes that must match the spec's `attrs` schema. A number or boolean attribute
  is typed by that schema (`height=480` is the integer 480).
- **Aliases.** A spec may list legacy bare names (```` ```chart ````, ```` ```table ````, …). They count as
  components **only in J.A.R.V.I.S**. In the Claude chat only `cp:` fences are components, so the ordinary
  ```` ```json ````, ```` ```table ```` or ```` ```mermaid ```` code Claude writes while discussing a repository
  stays code. Any other fence is code in both chats, and a `cp:` block inside another code block stays code.

## The pieces

| Piece | What it does |
|---|---|
| `web/components/<name>.json` | One spec per component: the single source for validation, drawing and the skill. |
| `catalog.go` | Loads the specs from the embedded `web/`, serves them as `GET /cpc-specs.js`, writes the skill at start-up. |
| `web/components.js` | The registry, global `CPC`: fence extraction, validation, the cards, mounting, actions, the ctx. |
| `web/parts/*.js` | The renderers, each registered with `window.CPC_PARTS.push([name, impl])`. |
| `web/parts/components.css` | The figure, placeholder, wait and error cards, and the wide break-out. |
| `web/ai-rich.js` | J.A.R.V.I.S's thin wrappers (`richMd`, `richEnhance`) and the shared helpers the parts use. |

`index.html` loads `cpc-specs.js` and `components.js` directly before `app.js`, all deferred, so `CPC` and the
specs exist before `app.js` and `ai-rich.js` run, and there is no catalog to wait for. Parts load after every
built-in script (the `<!-- parts -->` marker); the order does not matter, because `components.js` registers what
is already in `window.CPC_PARTS` and wraps the array's `push` so later parts register at once.

## Spec fields

| Field | Meaning |
|---|---|
| `name` | The fence name; equal to the file name. |
| `aliases` | Bare names also accepted in J.A.R.V.I.S (legacy only). |
| `title` | The human name, used on the placeholder and the error card. |
| `body` | `json`, `html` or `text`. |
| `schema` | JSON Schema of a json body (the subset below). |
| `attrs` | JSON Schema of the opening line's attributes (html and text bodies). |
| `summary`, `when`, `avoid` | Like a tool description: what it is, when to use it, when not to. They feed the skill. |
| `live` | It keeps updating from its `src` file after it is sent. |
| `wide` | It may break out of the chat column (`.cpc-wide`). |
| `chats` | `["claude","jarvis"]` by default; the skill lists only specs that include `claude`. |
| `maxBytes` | The body cap (default 64 KB); above it the block is an error card. |
| `examples` | At least one; every example must validate (tested). Made-up data only. |

`catalog.go` checks the shape (valid JSON, the name equals the file name, a known body kind, a schema for a json
body, at least one example). A malformed spec is logged once and skipped; it never stops the panel.

## Validation

The validator lives in `components.js` and supports exactly this subset of JSON Schema; specs must not use
anything else (`components_test.js` fails on any other keyword):

`type` (a name or an array of `object array string number integer boolean null`), `enum`, `const`, `required`,
`properties`, `additionalProperties` (boolean), `items` (one schema), `minItems`, `maxItems`, `minLength`,
`maxLength`, `minimum`, `maximum`, `pattern`, `anyOf`, `oneOf`, and local `$ref` (`#/$defs/<name>`) with `$defs`.
`description`, `default`, `title` and `examples` are ignored.

- Errors are `{path, msg}` with paths like `datasets[0].data` and plain messages such as `expected an array, got
  a string` or `missing required field "path"`; at most 20.
- **anyOf / oneOf.** When a branch's `const` field matches the value (a card's `"card": "metric-card"`), that
  branch is the one the model meant and its own errors are reported. Otherwise the error is `matches none of: (1)
  …; (2) …` with each branch's first error.
- A type mismatch reports only itself, not the keywords below it.

## How a reply is drawn

1. **md stage** (`CPC.md(text, ctx, opts)`, returns HTML). The fences are found before `md()` runs, each one
   validated, and put back as a `<figure class="cpc cpc-<name>" data-cpc="<name>" data-cpc-id="<id>">`:
   - with the part's `render(data, ctx)` HTML when it has one (marked `data-cpc-done` when it has no `mount`);
   - otherwise with a neutral label (`<span class="cpc-ph">Chart</span>`).

   Every figure also carries its source in `<template class="cpc-src">` (and the raw attributes in `data-cpc-a`),
   so a placeholder can be mounted whatever was cached, and a copy that is never mounted, such as the Terminals
   peek, reads as the label instead of raw JSON. `id` is a short hash of the name, the opening line and the body.
2. **DOM stage** (`CPC.enhance(root, ctx)`). Every figure not yet done is mounted: `impl.mount(fig, data, ctx)`
   into the emptied figure (or, with `render`, into its HTML); afterwards the figure gets its `<template>` back. The
   mounted figure is kept under `<chat>|id:n`, where `<chat>` is the pane's key (or `jarvis`) and `n` counts the
   earlier figures with the same id under `root`, so two copies of one source keep their own nodes and the same
   block in two panes never shares one. When the chat repaints, a kept node that is no longer in the page takes the
   new placeholder's place instead of drawing again. A chat that rewrites its HTML wraps the rewrite and its
   enhance in `CPC.keep(roots, redraw)`: the mounted figures wait in a hidden box in the page and `enhance` moves
   each back with `Element.moveBefore`, so an iframe (a snap, an artefact) is never reloaded (J.A.R.V.I.S redraws
   its history once a minute and its live answer on every streamed message; the Claude chat's `paintChat` keeps
   unchanged nodes in place itself). At most 300 nodes are kept: over that, the least recently used
   nodes that are no longer in the page are dropped and get `impl.unmount?.(node)`; a node still on screen is never
   stopped. A figure that grows (a chart drawn, a diagram laid out) keeps a chat that was at the bottom at the
   bottom.
3. **Failures** show one error card, whatever the cause: invalid JSON (with its line, column and position), a body
   over `maxBytes`, schema errors, an unknown `cp:` name, a `render` or `mount` that throws or rejects, and a fence
   never closed. The card shows up to three `path: message` lines and the source behind "Show source". In the Claude
   chat it has **Ask Claude to fix**, which sends `The cp:<name> block above didn't draw: <errors>. Send it again,
   corrected.` to the pane (hidden in the Terminals peek, which is never enhanced and has no pane to send to).
4. **Streaming.** With `opts.partial` (the J.A.R.V.I.S live turn), a fence still open at the end of the text is a
   wait card ("Drawing the chart…", with its byte count). A finished text with an open fence is an error card.
   Claude Code writes each text block whole, and `transcript.go` keeps a text item that holds a fence whole up to
   256 KB (other text keeps the 16,000-character cut).

### Where the chats call it

- Claude chat (`app.js`): `mdc` calls `CPC.md(t, {chat:'claude', cwd, reply}, {files:false})`, `cwd` being the
  chat's repository, so a part's relative paths resolve while it draws (memoised by repository and text, and by
  `reply` for a text holding a `cp:buttons` block: what the owner said after that turn, or the message still on its
  way, which spends the group as in J.A.R.V.I.S); `renderBody` and `renderSub` call `CPC.enhance(body, CPC.claudeCtx())` right after `paintChat`. Its
  `[text](path)` links open the file (`md(…, {files:true})`, `data-openfile`), and `CPC.paths(text, cwd)` names the
  files a message's components show, which the turn's automatic file cards leave out.
- J.A.R.V.I.S (`ai-rich.js`): `richMd(text, reply, opts)` is `CPC.md(text, CPC.jarvisCtx(reply), {...opts,
  files:true})`; `richEnhance(root)` is `CPC.enhance(root, CPC.jarvisCtx())` then `richStyleTables(root)`.
  `opts.files` adds J.A.R.V.I.S's two extra passes: Telegram's `<details>` blocks fold, and links to the box's files
  (`[x](~/…)`, `[x](<home>/…)`, `/tmp`, `MEDIA:` lines) become file cards and images. `RICH_LOCAL`, the regex for
  those links, is rebuilt when `window.cpHome` becomes known, so links work under a home that is not `/home/<user>`.

## Parts and ctx

```js
{ // block scope: nothing leaks except what is assigned to window
  (window.CPC_PARTS ||= []).push(['snap', {
    render(data, ctx) { return '…html, every value through esc()…'; }, // optional: sync, md stage
    mount(el, data, ctx) { /* optional: DOM stage; may return a promise */ },
    unmount(el) { /* optional: clear timers */ },
  }]);
}
```

`data` is the parsed JSON, or `{body, ...attrs}` for an html or text body. A part never validates again: it is
only called with valid data. Actions use attributes that one global click handler serves through the ctx that
`enhance` left on the nearest root: `data-cpc-send="<text>"`, `data-cpc-open="<target>"`, `data-cpc-copy`
(its value, or the figure's source when empty) and `data-cpc-focus`.

| ctx field | Claude chat (`CPC.claudeCtx()`) | J.A.R.V.I.S (`CPC.jarvisCtx(reply)`) |
|---|---|---|
| `chat` | `'claude'` | `'jarvis'` |
| `key`, `session`, `pane` | the open pane | — |
| `cwd` | the pane's git root, else its folder (`agent.cwd`, `~` expanded) | `''` |
| `reply` | what the owner said after the turn (md stage only, for buttons) | what the owner said next |
| `send(text)` | queued to the pane like a typed message | `aiSend(text)` |
| `open(target)` | the targets below | the same; `control:` goes to `aiGo` |
| `focus()` | the chat's composer | J.A.R.V.I.S's composer |
| `side` | `{kind:'pane', key, session, pane}` | `{kind:'main'}` |

Open targets: `pane:<session>:<pane>` (that chat), `file:<path>[#L<from>[-<to>]]` (`window.cpOpenFile` when it
exists, else the Files page), `page:<res|ci|term|files|browser|ai>` or the bare page name,
`control:<overview|memory|skills|tools|mcp|jobs|logs>` (J.A.R.V.I.S only) and `url:<https://…>`.
`CPC.abs(path, ctx)` resolves `~/`, absolute and repository-relative paths. J.A.R.V.I.S has no repository (its
`ctx.cwd` is empty), so a relative path stays relative there: `cp:code` needs an absolute or `~/` path in
J.A.R.V.I.S, and the gallery's two repository-relative `cp:code` examples draw as error cards in `#ai`
([code.md](code.md)).

The open dispatcher is the last line of defence, because a part may pass model data through unchecked. It keeps one
table of these five kinds, each with its own check, and refuses everything else, logging each refused target once
in the console. A `url:` opens only an `http:` or `https:` URL, or a path on this panel under `/hermes/`, judged on
the parsed URL: `javascript:`, `data:`, `vbscript:` and `//host` are refused, and so is a `/hermes/` path holding
`..`, `%2e`, `%2f`, `%5c` or a backslash, so it cannot climb out of `/hermes/`.

Other members: `CPC.load(specs)` adds or replaces specs (tests and screenshots load extra ones), `CPC.part(name,
impl)`, `CPC.validate(schema, value)`, `CPC.errorCard(name, errors, src, ctx)`, and `CPC.gallery(root, ctx)`,
which draws every spec's examples and one deliberately broken body per json spec, for QA.

## The skill

At start-up `catalog.go` writes `<state folder>/skills/cp-components/SKILL.md` (the state folder is the audit
log's folder), only when its text changed: a fixed preamble (how to write a block, live components, which
component for what), then one section per spec offered to the Claude chat with its summary, "Use when", "Avoid",
its **Fields** (generated from the schema, or from `attrs` for html and text bodies: the top-level fields and one
level into objects and arrays of objects; each form of a `oneOf`, named by its `const`; each field's limits from
`minItems`, `maxItems` and `maxLength`, such as "2-3 items" or "up to 160 characters") and its first example as
the block to send.

A session sees only the skill's `description` until it loads the skill, and a session asked "show me where X is
computed" with a description about charts and pages answered with a plain code fence and never loaded it. So the
description's first trigger is pointing at code: load the skill before answering where something is in the code, and
show each place as a `cp:code` block. `TestCpcSkill` keeps it ahead of the rest, and keeps the description one plain
YAML line (no `: ` or ` #`) of at most 1,024 characters.

The description also says that in the control panel a chart is a `cp:chart` block, never an MCP chart tool: a box
with a chart plugin installed (easel's `chart`) otherwise has Claude draw there and say "I charted it" next to a chat
with no chart in it.

On a real panel it then makes `~/.claude/skills/cp-components` and `~/.agents/skills/cp-components` (where omp
reads user skills) symlinks to that folder, so every Claude and omp session on the box loads it. Each link is
treated alike:

- nothing there: the link is created;
- a link that dangles, or points at another `…/skills/cp-components` (another panel's state folder): replaced;
- a link already pointing at this folder: left;
- a real file or folder, or a link to anything else: left as it is, and logged.

A test panel (`-insecure-no-access`) writes `SKILL.md` in its own state folder and never touches `~/.claude`. A
change to the link is audited (`cpc-skill-link`). The skill's description names the owner's own phrasings ("as a
chart", "stage by stage", "like a pipeline"...), and the `btw-hook` adds a short routing note to every prompt of a
chat in a zellij pane ([btw.md](btw.md#the-hook-one-time-owner-step)), so a session reaches for the skill without
being told.

## Tests

- `node --test components_test.js`: every validator keyword, the `oneOf` const-branch reporting, the extractor
  (`cp:` names, aliases per chat, 4-backtick fences, quoted attributes, open fences, bad JSON, schema errors,
  unknown names), the `id:n` keys, the file links, the Claude ctx's `cwd`, the open dispatcher's refusals
  (`url:javascript:`, `url:data:`, `url://host`, `/hermes/../`, unknown kinds), and **every spec in
  `web/components/`**: its fields, only supported schema keywords, and each example validating and drawing as a
  block.
- `go test -run 'TestCpc|TestParts|TestChatKeepsComponentText' .`: the specs script (no session, sorted, malformed
  specs skipped, ETag), the skill text, the install rules on a temporary home, the parts loader and route, and the
  256 KB text rule.
