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
- `open` becomes `data-cpc-open` with the same target (`pane:`, `file:`, `page:`, `control:`, or a bare page name);
  a `url` becomes `data-cpc-open="url:<url>"`. The `sec` page target is gone.
- "Other", or a button with nothing to send, becomes `data-cpc-focus`: it focuses the composer.
- In J.A.R.V.I.S, once the owner has replied (`ctx.reply`), a buttons group is spent and the matching button is
  marked chosen. The Claude chat has no `reply`, so its buttons stay live.
- Table `pane` cells open that chat with `data-cpc-open="pane:…"`; asset actions follow the same rules as buttons.

## What changed on the way

- **Chart options are deep-merged over the theme.** A model that sets `options.plugins.legend` keeps the themed
  axes, grid and tooltip (before, the shallow spread dropped them).
- **`stacked: true`** stacks both axes; `options.scales` can still override one of them.
- **`datasets[].color`** sets the border colour and the fill: the colour at 20% opacity for line and radar charts,
  the colour itself for bars and the rest. Hex and `rgb()` colours get the opacity; a named colour is used whole.
  Every other dataset key passes through to Chart.js unchanged, and wins over the theme.
- **`polarArea`** draws: the old renderer lower-cased the type, which Chart.js does not know.
- **Failures are visible.** A Mermaid syntax error, a Chart.js error, a chart missing its data, or a card the
  server could not render (any non-2xx from `/api/ai/card`, with the server's message) makes `mount` reject, and the
  registry shows its error card instead of a silent fall-back to a code block.
- Button icon names are checked before they reach the markup.
- Cards no longer fall back to a serif font: their markup names Inter inline, and `web/parts/rich.css` lets the
  panel's Geist stand in where Inter is not installed.

`comp-rich.js` exports its pure helpers (`deepMerge`, `alpha`, `chartConfig`, `vennConfig`) for node.

## Tests

- `node --test rich_test.js`: the deep merge, `stacked`, `color`, the button actions, and that each of the nine
  specs parses and has every spec field. Validating every example against its schema is the registry's
  `components_test.js`.
- The screenshots called every part directly with each spec example (the wave-1 harness in `DESIGN.md` §3.1), in a
  host inside `#ai` and in a pane chat's drawer.

## Limits

- The `card` examples render through vm-agent's `render.tsx`, which still fills a left-out optional prop with the
  card's sample value until the vm-agent change lands.
- `alpha()` only fades hex and `rgb()` colours; a named or `hsl()` colour in `datasets[].color` fills at full
  strength.
