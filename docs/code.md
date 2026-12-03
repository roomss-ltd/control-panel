# The code editor and `cp:code`

A code file an agent hands over opens in an editor beside its chat, as a tab of the side panel: the owner reads it with colours, line numbers
and a minimap, edits and saves it in place, sees the agent's changes arrive live, and asks about or changes a
selection without leaving the file. The `cp:code` component shows a span of a file in the chat and opens it there.

It stays on the CodeMirror 6 bundle the Files page already uses (`web/cm.min.js`); there is no second editor.
"Formatted correctly" means correct display: indentation and tabs as in the file, no soft wrap, line numbers and
colours. There is no Format action (it would need a formatter per language on the box).

## Where the code is

| File | What |
|---|---|
| `web/parts/code.js` | `CODE.open` (the editor in a host element) and `CODE.ask` (where a selection action goes) |
| `web/parts/code.css` | the editor's header, bars and selection toolbar, and the `cp:code` card |
| `web/parts/comp-code.js` | the `cp:code` renderer, registered through `window.CPC_PARTS` |
| `web/components/code.json` | the `cp:code` spec: its schema, description and examples |
| `scripts/vendor/cm-entry.js` | the CodeMirror bundle's source: languages, theme, minimap, merge view |
| `code_test.js` | `node --test code_test.js`: span parsing, paths and the Ask and Edit prompts |

## `CODE.open(host, path, {line, ctx, readOnly, onClose, focus})`

Returns `{close(), dirty(), reveal(line)}`. `path` may be absolute, `~/…`, or relative to `ctx.cwd` (the pane's
repository). The editor fills `host`, which should give it a height. The editor has its own header with a close
button that empties `host`; a host that must go too (the side panel's tab, a split-view tile's preview pane) passes
`onClose` to take it down. `focus: true` puts the cursor in the editor once the file has loaded (the `cp:code` overlay does).
`reveal(line)` called before the file has loaded is kept and applied when it has.

- **Reading.** Through `GET /api/fs/raw`, keeping its `X-Mtime` as the version. A file over 4 MB opens read-only on
  its first 4 MB. A binary file, or one that is not UTF-8 (a Latin-1 file, say), shows a message instead: decoded
  anyway, every byte it could not read would be saved back as U+FFFD. A file whose every line ends in CRLF is saved
  with CRLF, and a UTF-8 BOM is kept; a file with mixed line ends is saved with LF, as the Files editor does.
- **Header.** The path relative to the repository, a dot while there are unsaved changes, Save (⌘S), Open in
  Files (at the cursor's line), Copy path, and close. Closing with unsaved changes asks: Save and close, Discard
  or Cancel. Open in Files saves unsaved changes first (Files reads the disk), and stays put if the save is
  refused; then it closes the editor and opens the Files page.
- **Saving.** `PUT /api/fs/file?path=&mtime=` with the version it read. If the file changed on disk since, the
  server answers 409 and the conflict bar offers Show diff (the disk's version against the owner's, in the merge
  view), Reload (take the disk's) and Overwrite (`force=1`).
- **Live reload.** While the editor is on screen it asks `HEAD /api/fs/raw` for the version every 1.5 s. A clean
  editor takes a new version in place as one minimal change, so the cursor, the selection and the scroll stay
  where the file did not change; the selection toolbar, and an Ask or Edit box already open, move with the selected
  lines and name their new numbers. An editor with unsaved changes never reloads silently: it shows the conflict bar
  and keeps the owner's text.
- **Reviewing an edit.** After the owner sends an Edit, the editor waits for the file to change. The change then
  shows as a unified merge view (`@codemirror/merge`): red is what the file was, green what it is now. Accept
  keeps it; Reject writes the old text back with the version check (line ends and BOM as they were). While the
  edit is under review the editor is read-only, so Reject can never throw away typing; Edit is off until it is
  accepted or rejected. The cursor goes to the change's first line, and the editor scrolls only when the change
  (its old lines and its new ones) is not all on screen, and then only as far as it takes to show it: lines already
  in view stay where they are.
- **Display.** Tabs and indentation as in the file (Enter and Tab indent the way the file does: tabs, or its
  2, 4 or 8 spaces; this is `CM.editor`'s opt-in `detectIndent`, so the Files editor indents as before), no soft
  wrap, line numbers, folding, search (⌘F), bracket matching, and the minimap: the file
  in miniature down the right edge, hidden when the editor is narrower than 520 px.
- **Languages.** Those the Files editor had, plus C and C++ (`c h cpp cc hpp`), Java, PHP, Kotlin (`kt kts`),
  Scala, C# (`cs`) and Swift.

## The selection toolbar and `CODE.ask`

Selecting text shows a small toolbar at the selection, naming the lines (`L41–44`). **⌘K** (Edit) and **⌘L** (Ask)
(Ctrl+K and Ctrl+L off a Mac) open the same boxes from the keyboard, at the selection or, with nothing selected, at
the caret's line, as in Cursor:

- **Ask** opens a question box. Enter sends the chat a message with the lines in a fence labelled with their place,
  then the question:

  ````
  ```go internal/billing/invoice.go:L41-44
  …the lines…
  ```
  Why round only once?
  ````

  The fence's first word is always a language (`makefile`, `dockerfile`, or `text` when nothing names one), so the
  path is always the second. A span of more than 400 lines is named instead of quoted.
- **Edit** opens an instruction box. Enter sends `Edit only lines 41-44 of internal/billing/invoice.go: <the
  instruction>. Change nothing else.` and the editor waits for the change (see Reviewing an edit). With nothing
  selected (⌘K at the caret) it sends `Insert new code at line 41 of internal/billing/invoice.go (the cursor's
  line): <the instruction>. Change nothing else.`, so code can be generated on an empty line. Unsaved changes are
  saved first, because the agent edits the file on disk (a save refused by a conflict stops the Edit, with the
  conflict bar). Edit is off while the file is read-only or an edit waits to be accepted or rejected.
- **Comment** opens a btw thread on those lines (`BTW.open({anchor: {path, kind: 'lines', from, to, quote}, ctx,
  at})`). It shows only in a Claude pane's chat, where a thread can fork.

Ask and Edit show when the editor has a chat to send to (`ctx.send`) and, in a Claude pane, even without one,
because there they start side threads. Every action goes through one function,
`CODE.ask(kind, anchor, text, ctx, at, bar)`, with `kind` `ask`, `edit` or `comment`, `anchor` `{path, from, to,
quote, caret, around}` (`caret`: nothing was selected, from and to are the caret's line) (whole lines; `around` is `{from, text}`, the selection with up to 20 lines on each side, which a side
thread gets as context: [btw.md](btw.md)), `at` where `BTW.open` puts the thread's popover (the editor's `at(thread)`:
the lines, wherever they have moved, and while an edit is under review the lines and the whole change; it is read
again whenever the editor scrolls or its layout changes, so the popover follows the code) and `bar` the editor's
bar, which the popover never covers. In a Claude pane, Ask, Edit and Comment all start btw threads (see [btw.md](btw.md) § Where
threads start); elsewhere Ask and Edit go to the chat as messages. The editor still arms the merge view for an Edit,
whoever carries it out.

## `cp:code`

````
```cp:code
{"path": "web/app.js", "lines": "15-22", "note": "fmtB is the one place a byte count turns into KB, MB or GB."}
```
````

- `path` (required): absolute, `~/…`, or relative to the repository the agent works in. J.A.R.V.I.S has no
  repository, so a relative path there is an error card (without asking the server).
- `lines`: `"40-72"` or `"40"`; by default the first 60 lines; never more than 400.
- `note`: a sentence shown above the code.
- `open`: also open the file in the editor beside the chat, once per block.

The card reads the file from disk, shows the span with the chat's code colours and the file's own line numbers,
and reads it again when the file changes while the card is on screen (every 2 s, only while visible). **Open in
editor** opens the file at the span's first line as a code tab of the side panel (`cpOpenFile`, `web/parts/viewer.js`;
in a split-view tile, the tile's preview pane), or in an overlay when that is not on the page. A file already open
in a tab is focused and moved to that line. A file that cannot be read becomes the registry's error card.

The card keeps the lines it first read. When the file changes, it finds them again, the nearest place they all
still are (`CODE.find`), so lines added or removed above move the card with its code: the label, the line numbers
and the line Open in editor goes to follow. When they are no longer there whole (the span itself was edited), it
shows what is now at the old place, under the note "These lines changed since this reply."

## File references in a chat

In a chat with a repository (a pane's, `ctx.cwd`), inline code that names one of its files becomes a link to it:
`relative/path.ext`, `path.ext:12` or `path.ext:12-20` (`codeRef`; not an absolute or `~/` path, nor one that climbs
out with `..`). A click, or Enter, opens the editor at that line (the registry's `file:` target, `cpOpenFile`).
`CODE.link(root, ctx)` does it after every paint (the registry's `enhance` calls it). Whether the file is there is
asked once per path (`HEAD /api/fs/raw`, cached; a no is asked again after a minute, as the agent may have made the
file since) and never waited for: the code turns into a link when the answer comes. The browser logs the 404 of each
name that is not a file as a console error of its own.

The spec's examples name files of this repository (`web/app.js`, `go.mod`), relative to it as a real block would
be. So `CPC.gallery` draws them in a drawer whose pane works in a control-panel checkout; in J.A.R.V.I.S (no
repository) they are error cards with no request made, and in a drawer on another folder they are "no file at …"
error cards, which the browser also logs as a 404.

## Limits

- The editor reads and writes through the Files routes, so it reaches only what Files reaches: the home folder
  and `/tmp`.
- A file written twice within the same millisecond keeps one version number; the second write is noticed only
  with the next change.
- Edit arms the merge view for the next change on disk, whoever makes it, and only while its waiting bar shows:
  Cancel disarms it, and so does anything that replaces the bar (the conflict bar, when the change arrives while
  the editor has unsaved changes; the close question).
- The browser logs a 409 (a save refused because the file changed) and a 404 (a `cp:code` file that does not
  exist) as console errors of their own; the panel's code raises none.

## Rebuilding the bundle

```sh
cd scripts/vendor && npm ci && ./build.sh
```

`npm ci` installs the exact versions in the lock file, so the build reproduces `web/cm.min.js` byte for byte. The
script also copies pdf.js, SheetJS, JSZip and docx-preview into `web/`; they come out unchanged.
