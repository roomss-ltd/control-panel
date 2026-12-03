# The code editor and `cp:code`

A code file an agent hands over opens in an editor beside its chat: the owner reads it with colours, line numbers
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

## `CODE.open(host, path, {line, ctx, readOnly, onClose})`

Returns `{close(), dirty(), reveal(line)}`. `path` may be absolute, `~/…`, or relative to `ctx.cwd` (the pane's
repository). The editor fills `host`, which should give it a height. The editor has its own header with a close
button that empties `host`; a host with a header of its own (the files task's viewer) passes `onClose` to take that
down too.

- **Reading.** Through `GET /api/fs/raw`, keeping its `X-Mtime` as the version. A file over 4 MB opens read-only on
  its first 4 MB. A binary file shows a message instead.
- **Header.** The path relative to the repository, a dot while there are unsaved changes, Save (⌘S), Open in
  Files (at the cursor's line), Copy path, and close. Closing with unsaved changes asks: Save and close, Discard
  or Cancel. Open in Files saves unsaved changes first (Files reads the disk), and stays put if the save is
  refused; then it closes the editor and opens the Files page.
- **Saving.** `PUT /api/fs/file?path=&mtime=` with the version it read. If the file changed on disk since, the
  server answers 409 and the conflict bar offers Show diff (the disk's version against the owner's, in the merge
  view), Reload (take the disk's) and Overwrite (`force=1`).
- **Live reload.** While the editor is on screen it asks `HEAD /api/fs/raw` for the version every 1.5 s. A clean
  editor takes a new version in place as one minimal change, so the cursor, the selection and the scroll stay
  where the file did not change. An editor with unsaved changes never reloads silently: it shows the conflict bar
  and keeps the owner's text.
- **Reviewing an edit.** After the owner sends an Edit, the editor waits for the file to change. The change then
  shows as a unified merge view (`@codemirror/merge`): red is what the file was, green what it is now. Accept
  keeps it; Reject writes the old text back with the version check. Saving while the edit is under review ends
  the review: the saved text is the owner's answer, and Reject would undo their own lines too.
- **Display.** Tabs and indentation as in the file (Enter and Tab indent the way the file does: tabs, or its
  2, 4 or 8 spaces; this is `CM.editor`'s opt-in `detectIndent`, so the Files editor indents as before), no soft
  wrap, line numbers, folding, search (⌘F), bracket matching, and the minimap: the file
  in miniature down the right edge, hidden when the editor is narrower than 520 px.
- **Languages.** Those the Files editor had, plus C and C++ (`c h cpp cc hpp`), Java, PHP, Kotlin (`kt kts`),
  Scala, C# (`cs`) and Swift.

## The selection toolbar and `CODE.ask`

Selecting text shows a small toolbar at the selection, naming the lines (`L41–44`):

- **Ask** opens a question box. Enter sends the chat a message with the lines in a fence labelled with their place,
  then the question:

  ````
  ```go internal/billing/invoice.go:L41-44
  …the lines…
  ```
  Why round only once?
  ````

  A span of more than 400 lines is named instead of quoted.
- **Edit** opens an instruction box. Enter sends `Edit only lines 41-44 of internal/billing/invoice.go: <the
  instruction>. Change nothing else.` and the editor waits for the change (see Reviewing an edit). Edit is off
  while the editor has unsaved changes, because the agent edits the file on disk.
- **Comment** opens a btw thread on those lines (`BTW.open({anchor: {path, kind: 'lines', from, to, quote}, ctx,
  at})`). It shows only when the btw part is on the page.

Ask and Edit show only when the editor has a chat to send to (`ctx.send`). Every action goes through one function,
`CODE.ask(kind, anchor, text, ctx, at)`, with `kind` `ask`, `edit` or `comment`, `anchor` `{path, from, to, quote}`
(whole lines) and `at` the selection's `DOMRect`. `at` is an addition to DESIGN.md §2.11's four arguments: it is
where `BTW.open` puts the comment's popover, so a replacement should keep passing it on. The btw-wire task replaces
only this function to turn Ask and Edit into btw threads; the editor still arms the merge view for an Edit,
whoever carries it out.

## `cp:code`

````
```cp:code
{"path": "internal/billing/invoice.go", "lines": "40-72", "note": "The rounding now happens once, after tax."}
```
````

- `path` (required): absolute, `~/…`, or relative to the repository the agent works in.
- `lines`: `"40-72"` or `"40"`; by default the first 60 lines; never more than 400.
- `note`: a sentence shown above the code.
- `open`: also open the file in the editor beside the chat, once per block.

The card reads the file from disk, shows the span with the chat's code colours and the file's own line numbers,
and reads it again when the file changes while the card is on screen (every 2 s, only while visible). **Open in
editor** opens the file at the span's first line beside the chat (`cpOpenFile`, from the files task), or in an
overlay when that is not on the page. A file that cannot be read becomes the registry's error card.

The spec's examples name files in an agent's repository (`internal/billing/invoice.go`), as a real block would, so
`CPC.gallery` shows them as "no file at …" error cards wherever those files don't exist: that is by design, not a
broken example. A broken example fails validation instead (a schema error, not a missing file).

## Limits

- The editor reads and writes through the Files routes, so it reaches only what Files reaches: the home folder
  and `/tmp`.
- A file written twice within the same millisecond keeps one version number; the second write is noticed only
  with the next change.
- Edit arms the merge view for the next change on disk, whoever makes it. Cancel in the waiting bar disarms it.
- The browser logs a 409 (a save refused because the file changed) and a 404 (a `cp:code` file that does not
  exist) as console errors of their own; the panel's code raises none.

## Rebuilding the bundle

```sh
cd scripts/vendor && npm ci && ./build.sh
```

`npm ci` installs the exact versions in the lock file, so the build reproduces `web/cm.min.js` byte for byte. The
script also copies pdf.js, SheetJS, JSZip and docx-preview into `web/`; they come out unchanged.
