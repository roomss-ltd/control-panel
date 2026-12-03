# The nine rich components (buttons, table, params, ratemodel, rates, asset, chart, mermaid, card)

These are the blocks J.A.R.V.I.S has always been able to draw, now ported to the component registry so the
Claude chat can use them too. Each one is a spec in `web/components/<name>.json` (the schema the registry
validates and the description the `cp-components` skill teaches) and a renderer part in `web/parts/comp-rich.js`.

| Component | Body | Cap | How it draws |
|---|---|---|---|
| `buttons` | json: an array of buttons, or `{title, buttons}` | 16 KB | `render` |
| `table` | json: `{title, columns, rows}` with typed columns | 200 KB | `render`, then `mount` wires header sorting |
| `params`, `ratemodel`, `rates`, `asset` | json: the uimaxx-style cards | 32 KB each | `render` |
| `chart` | json: Chart.js types and venn | 200 KB | `mount` (loads Chart.js on first use) |
| `mermaid` | text: the diagram source; `title` attribute | 64 KB | `mount` (loads Mermaid on first use) |
| `card` | json: `{card, props}`, one of five message-ui cards | 32 KB | `mount`, through `POST /api/ai/card` |

In the Claude chat they are written as ```` ```cp:<name> ```` fences. In J.A.R.V.I.S the bare names (```` ```chart ````,
```` ```table ```` and so on) still work as aliases.

## Actions

The parts only use the registry's action attributes; no element carries a `data-ai*` attribute.

- A button's `send` becomes `data-cpc-send` (the text goes to the chat as the owner's reply).
- `open` becomes `data-cpc-open` with the same target, and a `url` becomes `data-cpc-open="url:<url>"`, but only
  for a target the registry opens. One helper in `comp-rich.js`, `target()`, decides for buttons and asset actions
  alike. It accepts:
  - `pane:…`, `file:…`, `page:…` and `control:…`;
  - the bare page names `res`, `ci`, `term`, `files`, `browser` and `ai`;
  - `url:` followed by `https://…`, `http://…` or `/hermes/…` (a button's or action's `url` is checked as
    `url:<url>`). A `/hermes/` url may not contain `..` or an encoded dot (`%2e`): the browser would resolve
    `/hermes/../api/…` to any route of the panel.

  Anything else (`javascript:`, `data:`, `//host`, a `url:` with any other scheme) draws a **disabled** button with
  no `data-cpc-*` attribute at all: a refused `url` or `open` never falls through to `send`. The `sec` page target
  is gone.
- A button's `style` reaches its class only as `primary` or `danger`; any other value is dropped.
- The parts check these in code even though the specs carry the same rules as `pattern`s: a renderer stays safe
  when it is handed data that was never validated.
- "Other", or a button with nothing to send, becomes `data-cpc-focus`: it focuses the composer.
- Once the owner has replied (`ctx.reply`), a buttons group is spent and the matching button is marked chosen. In
  J.A.R.V.I.S the reply is the owner's next message; in the Claude chat it is the first message after the turn, or
  one still on its way (queued or being sent), so a second press never sends the answer twice.
- Table `pane` cells open that chat with `data-cpc-open="pane:…"`.

## Where the specs differ from DESIGN.md §2.10

- `buttons` `open` and `asset` `actions[].open` take the pattern
  `^(pane:|file:|page:|control:|url:(https?://|/hermes/(?!.*(\.\.|%2[eE])))|(res|ci|term|files|browser|ai)$)`.
  §2.10's buttons pattern accepted any `url:` payload, and the asset `open` had no pattern.
- `buttons` `url` and `asset` `actions[].url` take `^(https?://|/hermes/(?!.*(\.\.|%2[eE])))` (§2.10: no dot-dot
  rule, and no pattern at all on the asset's `url`).
- `asset` `meta[].logo` takes a boolean **or** a string, where §2.10 says string: any true value draws the small
  diamond (the renderer never drew the text), so `true` is the natural spelling, and a string from a model that
  follows §2.10 still validates.

## What changed on the way

- **Chart options are deep-merged over the theme.** A model that sets `options.plugins.legend` keeps the themed
  axes, grid and tooltip (before, the shallow spread dropped them).
- **`stacked: true`** stacks both axes; `options.scales` can still override one of them.
- **`datasets[].color`** sets the border colour and the fill: the colour at 20% opacity for line and radar charts,
  the colour itself for bars and the rest. Any CSS colour works (hex, `rgb()`, a name, `hsl()`): in the page a
  canvas normalises it before the opacity is applied.
  Every other dataset key passes through to Chart.js unchanged, and wins over the theme.
- **Stacked bars** round only the two ends of each stack (Chart.js `borderSkipped: 'middle'`), so a stack reads as
  one bar instead of a pile of pills.
- **`color` on a pie, doughnut or polarArea is ignored**: the slices keep the palette and their dark separators
  (one colour made one undivided disc). To colour the slices, pass `backgroundColor` as an array; it passes through.
- **One value per label.** On a line, bar, pie, doughnut, radar or polarArea chart with `labels`, a dataset of
  numbers (null for a gap) must hold one per label: `chartConfig` throws "datasets[1].data has 2 values but labels
  has 3", so the error card shows instead of an empty slot. The spec types `data` items as a number, an object, an
  array (Chart.js's floating bars) or null, so a word such as "one hundred" fails validation.
- **Venn `areas` are each region's own count**: how many are in exactly those sets and in no other (the rule of
  `chartjs-chart-venn`, which `sets` also follows). The spec's description says so with a worked example, and the
  fourth chart example uses `areas`.
- **The palette** (`RICH_COLORS`) has no near-twins on the dark theme: orange `#fb923c` and lime `#a3e635` replace a
  green beside the teal and a second blue.
- **`params` with 3 or 4 gauges** wraps them two to a row; only each row's right-hand gauge has the divider.
- **`rates` draws a shape, not values**: no axes, no point values, and its range tabs are labels. Its spec's "Avoid"
  sends a series the owner must read point by point to `chart`.
- **`polarArea`** draws: the old renderer lower-cased the type, which Chart.js does not know.
- **Narrow chats** (a phone, a split drawer): a card keeps its own fixed width and is scaled down (CSS `zoom`) to
  the chat's width, refitted when the chat resizes, instead of being squeezed, centred past the left edge or
  clipped; round and venn charts keep a minimum width; venn leaves side room for its set labels
  (`web/parts/rich.css`, `cardMount`, `vennConfig`).
- **Chart legend dots** are 8 px (`boxHeight` with `boxWidth`): without it Chart.js sized them from the font and
  they ran into their labels.
- **A Chart.js constructor that throws** (an unknown scale type) no longer leaves its half-built chart in
  `Chart.instances` with its listeners: `chartMount` destroys it before rejecting.
- **Failures are visible.** A Mermaid syntax error, a Chart.js error, a chart missing its data, or a card the
  server could not render (any non-2xx from `/api/ai/card`, with the server's message) makes `mount` reject, and the
  registry shows its error card instead of a silent fall-back to a code block.
- Button icon names are checked before they reach the markup.
- Cards no longer fall back to a serif font: their markup names Inter inline, and `web/parts/rich.css` lets the
  panel's Geist stand in where Inter is not installed.

`comp-rich.js` exports its pure helpers (`deepMerge`, `alpha`, `chartConfig`, `vennConfig`) for node.

## Tests

- `node --test rich_test.js`: the deep merge, `stacked`, `color`, the button actions, the injection payload
  (`style:'x" onmouseover=…'`, `javascript:` and `//host` targets on buttons and asset actions: no attribute, no
  such target, a disabled button), and that each of the nine specs parses and has every spec field. Validating every example against its schema is the registry's
  `components_test.js`.
- The screenshots called every part directly with each spec example (the wave-1 harness in `DESIGN.md` §3.1), in a
  host inside `#ai` and in a pane chat's drawer.

## Limits

- The `card` examples render through vm-agent's `render.tsx`, which still fills a left-out optional prop with the
  card's sample value until the vm-agent change lands.
- Under node (the tests), `alpha()` only fades hex and `rgb()` colours; the page normalises every other colour
  first.
