# HTML in the chat: snaps, artefacts and the artefact panel

Two components let an agent hand the owner HTML, and the artefact panel beside the chat is where the owner marks a
page up and the agent answers on it. Both components follow the component protocol (fenced ```` ```cp:<name> ````
blocks, specs in `web/components/`, renderers in `web/parts/`).

| File | What it is |
|---|---|
| `web/components/snap.json`, `web/parts/comp-snap.js` | `cp:snap`: raw HTML drawn in the chat |
| `web/components/artifact.json`, `web/parts/comp-artifact.js` | `cp:artifact` (bare `artifact` in J.A.R.V.I.S): a card for a page to review |
| `web/artside.js` | the artefact panel beside the chat: tools, saves, the live watch, sending marks to the chat; in a pane chat it is a tab of the side panel (`web/parts/sidetabs.js`) |
| `web/review.js` | the layer inside the page (`/api/fs/raw?review=1`): draws pins, highlights and drawings, and proposes a new comment's place; never its words |
| `web/parts/html.css` | the two cards' styles |
| `html_test.js` | `node --test html_test.js`: the three-way merge and the snap's doctype handling |

## Snap

````
```cp:snap title="Two button styles"
<style>…</style><button>…</button>
```
````

- **Storage.** The body is stored once, content-addressed, at `~/.cache/control-panel/snaps/<h>.html`, where `<h>` is
  the first 16 hex characters of the body's SHA-256. It goes through the existing `PUT /api/fs/file` with `mtime=0`
  (create only) and `nolink=1`. The folders are made a level at a time with `POST /api/fs/mkdir`.
- **No probes that fail.** What is already stored is read from `GET /api/fs/list` of each folder (once per page
  load), not from a `HEAD` of the file: the browser logs every 404 or 409 as a console error. A file that appears
  meanwhile (another tab) answers the PUT with 409, which is taken as success. Every copy of one snap on a page shares
  one promise, so one body is written at most once.
- **Frame.** `<iframe sandbox="allow-scripts allow-popups" src="/api/fs/raw?path=…">`: the Files sandbox CSP applies
  (inline `<style>` and `<script>`, `https:` libraries, fonts and images; `connect-src 'none'`; no access to the
  panel). A `srcdoc` or `blob:` frame would inherit the panel's own CSP, which blocks inline scripts.
- **Height.** A small script put in the stored file posts `{type:'cp-snap', h}` from a `ResizeObserver`. It measures
  the content, not the body's box: the lowest of the body's children (with their bottom margin) and loose text (`position:fixed` ones
  skipped),
  plus the body's bottom padding, border and margin. A body sized to the frame (`min-height:100vh`, `height:100%`:
  the usual centred design preview) therefore settles at its content's height instead of growing with each report.
  Content that still follows the frame (a `100vh` wrapper inside a body margin, a `space-between` column) is caught
  as a report that grew by exactly as much as the frame did; that report is not sent, so the frame stays put. It goes
  right after a leading `<!DOCTYPE …>` so a full document keeps standards mode
  (`document.compatMode === 'CSS1Compat'`), or first in a fragment, after a `<!DOCTYPE html>` of its own: in quirks
  mode the body is as tall as the frame, so content stretched to it (a flex row of cards) would follow the frame. The panel takes the message only from that
  frame's own window and sets the height, up to 1200 px; `height=` fixes it instead (120–2000), only for content that
  must scroll or animate in a fixed box: the skill tells Claude to leave it out.
- **Header.** The title, **Open beside chat** (the artefact panel, comments on, through `artSide(path, title,
  ctx.side)`: a tab of the side panel in a pane chat), **Copy HTML** and **Full screen** (an overlay with the same
  frame; Esc or its Close button, with an Esc hint beside it, closes it).

## Artefact card

```cp:artifact
{"path": "~/reports/pricing-plan.html", "title": "Pricing plan, draft 2", "by": "Claude", "note": "Mark anything that reads wrong."}
```

- The card shows the file-type badge (HTML), the title, `by`, "updated N min ago", the comment count (the marks in
  `<page>.comments.json`), **Open**, a **Download** button (left out when the page is not found), the note, the path
  as `~/...` (the full path on hover), and a preview at 25 % (`pointer-events:none`). The page's folder listing gives
  its time and whether it has a marks file, so a page without marks costs no failing request.
- **Open** puts the page beside the chat (`artSide`, with `ctx.side`: the pane in a Claude chat, where it opens
  as a tab of the side panel; Main in J.A.R.V.I.S). A path that is not HTML goes through the registry's `ctx.open('file:<path>')`: `window.cpOpenFile`
  when it exists, else the Files page.
- **Auto-open**: once per path (remembered in this browser, `localStorage` `cpcArtOpened`, the last 200), when the
  message is under a minute old and its chat is on screen. "The message's time" is the item behind the message:
  in the Claude chat the item its Copy button names (`[data-copyi]`), in J.A.R.V.I.S the item its answer's Copy
  button names (`[data-aicopy]`, looked up in `AI.items`); J.A.R.V.I.S's turn still being written counts as now.
  Only a card outside both chats (a test harness) falls back to the page's modification time. `"open": false` turns
  it off.
- Relative paths are resolved against the chat's repository (`CPC.abs`). In J.A.R.V.I.S there is none, so a relative
  path stays relative: the card says "not an absolute path" and asks the server nothing.

## The artefact panel: replies, safe saves, live comments, Ask

`artSide(path, title, ctx)` opens a page beside the chat it belongs to. `ctx` is `{kind:'pane', key, session,
pane}` or `{kind:'main'}`. In a pane chat the page is a tab of the side panel
([FEATURES.md](FEATURES.md#the-side-panel-beside-a-chat)): leave the chat and its tabs hide with it; come back and
the page reloads at the scroll it had, its marks read again from the marks file. One artefact page is live at a
time, so switching to another artefact tab reloads it the same way. In J.A.R.V.I.S the panel stands alone, and
leaving J.A.R.V.I.S closes it.

**Marks** (`<page>.comments.json`, `{page, saved_at, comments:[mark]}`):

```
{id, kind: pin|hl|pen|arrow|box|text, at, x, y, el?, pts?, target, quote?, text, label?, done?, sent?, ask?, thread?,
 shapes?: [{kind: pen|arrow|box, x, y, el?, pts, target}], replies?: [{by: 'owner'|'agent', text, at}]}
```

`shapes` holds the further drawings of a comment drawn as several (its own fields are its first shape, where its
pin sits; twelve shapes at most). A mark without it, as every mark made before, is one shape.

`x`, `y` is the point the mark is about (`x` a fraction of the page's width, `y` in px; a box's or a drawing's
middle, an arrow's tip, a highlight's end, where its pin sits as on a Figma text comment). `el` is `{p, fx, fy}`: a
CSS path to the element under that point (from the body, or from the nearest unique id) and where the point sits
in its box, as fractions. When the page reflows (another panel width, a phone), each mark is drawn where its element is now, moved by the same amount, so a pin stays on what it
marks; a box is about the element it covers best (`el.fw`, `el.fh`: its size against that element's) and stays
around it at any width; a highlight follows its quote. A mark whose element is gone, or made before `el` existed, stays at `x`, `y`.

`thread` holds the id of the mark's btw side thread, in a Claude pane ([btw.md](btw.md) § Where threads start).

The header's tools: Comment (a pin), **Browse** (a pointing hand: no annotation at all, the page as it is, its links
and its own cursors, where selecting text brings up the bar below), Draw, Arrow, Box and Text. Browse is the tool
when none is on: a second click on the tool in hand, or Esc (in the panel or in the page, which tells the panel with
`{op:'esc'}`, honoured only while its frame holds the focus), goes back to it. Then two toggles, each undone by a
second click:

- **Hide marks** (an eye struck through) takes every drawing and highlight off the page; the pins stay. A pin's click
  draws its mark in full while its popover is open (`{op:'shown', id}`).
- **Show resolved** (an eye with a check) brings back the pins of resolved comments, which the page leaves out by
  default. This browser remembers it (`localStorage` `asResolved`).

What a mark draws: while its side thread runs, only its pin, with the amber dot (its drawings fold into it, so the
page stays clear for the rest of the review); once resolved, nothing, unless Show resolved is on (the pin) or its
popover is open (the pin and the drawings). The list keeps every mark, done ones dimmed. Sending comments to the chat (Send, or Enter in `asPop`) sets `sent`,
not `done`: Send skips them next time and the list says "sent", but they stay open until the owner resolves them.

- **Writing a comment.** The page is an agent's HTML, and its scripts share `review.js`'s frame, so the page only
  proposes where (`{op:'anchor'}`: a click with the pin or text tool, a drawing, or Comment or Ask on a selection's
  bar) and which mark to open (`{op:'open', id, rect}`). A selection never proposes on its own: on release, whatever
  the tool (but a drawing one), a bar beside it offers Copy, Comment and Ask; a click elsewhere or Esc drops it.
  The proposal's `rect` is where the gesture ended (the click; the passage's end, clear of its lines, or of its last
  line when it fills a third of the view; where the pointer let go of a drawing), not the box of what it is on,
  which can be a whole table. The panel cleans the place
  (`asAnchor`), opens its own popover there, empty and focused, and only then tells the page to draw the draft pin
  (`{op:'draft', draft}`), so a pin never waits for a popover that is not there; the owner's words, typed in the
  panel, make the mark. In a Claude pane it is a side thread ([btw.md](btw.md)); in J.A.R.V.I.S or a pane without
  Claude it is `asPop`, and Enter makes the mark and sends it to the chat at once. The most a page can do is open
  an empty popover, and only while its frame holds the focus: the owner's own press in the page put it there
  (the browser focuses a frame with every press in it, and `review.js` cancels none: not a drawing's, not the
  selection bar's, whose passage it holds from the press instead). With the focus
  anywhere else (the chat box, a popover, a panel button) the proposal is ignored, so a proposal never moves the
  owner's cursor; a popover whose box holds the owner's words is never replaced. The one exception is the mark the
  panel's own list asked the page to show.
- **Several drawings, one comment.** While a drawing's new comment (pen, arrow, box) is open, each further drawing
  joins it, words typed or not (`asAddShape`): one mark, one pin, one thread. The popover stays where it is with its
  words, its header counts the shapes ("3 drawings around “TCS rating”"), and its box takes the focus back after each
  one. The same focus rule holds: a drawing joins only while the frame holds the focus. Enter makes the mark with
  every shape (the thread's context and the text sent to a chat name each one's element); Esc or × drops the draft
  and all its shapes. A pin or a selection while it is open starts a new comment only when the draft holds no words
  and one shape; otherwise it is ignored.
- **Replies.** A mark's popover lists its replies (as text, never HTML) and has a reply box. An owner reply is
  appended to the mark, saved, and sent to the chat as `[Reply on the artefact "…"]`, quoting the mark. Pins carry a
  badge with the number of replies; a resolved mark's pin shows only with Show resolved.
- **The header's Send** sends the open marks without a thread (one whose send failed, one the agent wrote into the
  marks file) only after a bar over the page shows exactly the text that would go; its Send waits a moment after
  the bar appears or changes, and sends only if the text is still the one shown.
- **Asking the agent to answer on the page.** Every message the panel sends ends with: answer each comment by
  appending `{"by":"agent","text":"…","at":"<ISO time>"}` to that mark's `replies` in `<page>.comments.json`,
  keeping every other field.
- **Ask.** Select text: the bar offers Copy, Comment and **Ask**. Ask opens the comment's
  popover with "Explain this passage." in its box; Enter sends it as a highlight mark with the quote and
  `ask: true` (kept only when those words are sent as they are). In J.A.R.V.I.S the message tells the agent it is
  a question to answer on the page; in a Claude pane it starts a side thread instead ([btw.md](btw.md)).
- **Live comments.** Every 1.5 s the panel HEADs the page (a changed page reloads at the same scroll) and, while the
  marks file exists, the marks file. A change is fetched, merged and handed to the page
  (`{type:'cp-comments', op:'loaded'}`), so an agent's reply shows in an open popover within about 1.5 s, without a
  reload. A missing marks file is not polled: only the owner's saves create one, and a polled 404 would be logged
  as an error every tick.
- **Saves never overwrite.** The panel keeps `base`: the marks as last loaded or saved, with that file's
  `X-Mtime`. A save writes with `mtime=<base X-Mtime>` (`0` when there is no file yet), never `force=1`. Before the
  write it asks for the file's version (a `HEAD`, or the folder's listing while there is no file) and, when the file
  changed, fetches and merges it first, so the write itself meets a 409 (logged by the browser as a console error)
  only when the agent writes in that same instant. On a 409 it fetches the file, merges with
  `mergeMarks(base, local, disk)` and tries once more. Loads and saves run one at a
  time. The page never sends marks: every change to them is made in the panel.

### `mergeMarks(base, local, disk)`

Pure, in `web/artside.js`, exported for node. Marks are keyed by `id`.

| Case | Result |
|---|---|
| on both sides | each field from the side that changed it since `base` (local when both did); `replies` = the union keyed by `(by, at, text)`, sorted by time |
| on one side, not in `base` | added there: kept |
| in `base`, missing on one side, unchanged on the other | deleted: dropped |
| in `base`, missing on one side, changed on the other (an edit, new replies) | kept, as changed |

## Page state: what the owner sets on a page stays

A page beside a chat runs in a sandbox with an opaque origin: no `localStorage`, and every reload (the agent's edit,
the panel's tab, the artefact opened again) starts it fresh. So what the owner sets on it is kept beside it, in
`<page>.state.json` (`pagestate.go`), and handed back as it loads, with no change needed in the page.

- **Form controls** (`web/review.js`): the value of every `select`, `textarea`, `details` (open or not) and `input`
  (text-like, number, date and time, range, colour, checkbox, radio; never a password or a file), recorded from the
  owner's own `input`, `change` and `toggle` (trusted events only), keyed by a CSS selector: the control's path (its
  id when unique) with `[name="…"]`. As the page loads they come back, each with the `input` and `change` it would
  fire, so the page's scripts follow (a row recolours with its status): once before the page's load handlers, and
  once loaded for controls its scripts made. A selector that matches nothing, or a control of another kind, or an
  option that is gone, is skipped and kept in the file.
- **Storage** (`web/pagestate.js`): reading `localStorage` or `sessionStorage` in that sandbox throws
  `SecurityError` in Chromium, WebKit (Safari) and Gecko alike, and in all three both are own, configurable accessors
  on `window` (checked with Playwright: Chromium 136, WebKit 18.4, Firefox 137), so `Object.defineProperty(window,
  …)` replaces them, the bare name included. `fs.go` puts the saved state (a JSON script element, `<` escaped) and
  the shim right after the doctype, before any of the page's own scripts; each storage that throws becomes an
  in-memory one (`getItem`, `setItem`, `removeItem`, `clear`, `key`, `length`; not property access) seeded from it.
- **Saving.** Both post the whole state (`{op:'state', state: {form, local, session}}`) once per task; the panel
  takes it only from its frame's own window, holds it to the caps (`asStateCap`) and writes it a quarter second
  later (the latest of a burst) with `PUT /api/fs/pagestate?path=<the page it shows>`, never a path the page names.
  The server checks the page (an `.html` file inside the Files roots), the caps (500 values, keys up to 300
  characters, values up to 20 KB, 512 KB in all, strings only in the storage maps) and writes the file in one step
  beside it (a link at that name replaced, never followed); every write is audited. A reload waits for the last
  write, so the page always comes back with its newest state.
- **Reset page state** (the toolbar's eraser, with a confirmation bar) writes an empty state, which removes the
  file, and reloads the page as written.
- **Claude is told.** The text sent to the chat and a side thread's first context end with the state file's path
  and how many values it holds, so the agent can read what the owner set (which gaps are in progress).

## Limits

- A page's own script can take the keyboard: Chromium (151) lets the sandboxed frame call `window.focus()` or a
  field's `focus()` without a gesture, and neither `inert` on the frame nor `allow="focus-without-user-activation
  'none'"` stops it. Keys typed then go to the page, and its proposals pass the frame-focus check. The panel can't
  tell this from the owner's click: it sees no pointer events or `:hover` over a frame running in another process.

- An agent that creates a marks file for a page that had none is not picked up until the panel opens again: only
  an existing marks file is watched.
- A control found by its place only (no unique id, no name) takes the value of whatever control the rewritten page
  puts at that place: give the controls ids. A page's own posts can write its own state file (as far as the caps go);
  they never write anything else or reach the chat.
- Two edits of the same field on both sides keep the local one; the disk side's edit of that field is lost (replies
  are never lost: they are a union).
- Snaps are never deleted by the panel; `~/.cache/control-panel/snaps` can be cleared by hand at any time (a snap
  whose file is gone is written again when it is shown after the next page load).
