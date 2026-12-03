# Files from a chat

An agent's chat can hand over any kind of file: a report as a PDF, a spreadsheet, a slide deck, a recording, a
video, a picture, a page of Markdown, code. This page says how the panel shows them and which files a chat may
read.

## Where they show

- **File cards.** A turn that writes a document, or a message that names one that changed in the last six hours,
  ends with a card per file (`fileCards` in `web/app.js`, `mentionedFiles` in `transcript.go`). Cards cover HTML,
  Markdown, PDF, images, SVG, CSV and TSV, Excel and OpenDocument sheets, Word, OpenDocument text and RTF,
  PowerPoint and OpenDocument slides, audio (mp3, wav, m4a, ogg, flac) and video (mp4, webm, mov). A file the
  turn's components already show (a `cp:file` card, a `cp:artifact` page: `CPC.paths`) gets no second card. The path
  of an edited file in the chat's work trace opens the same way, and so does a markdown link to a file in a Claude
  message, `[report.pdf](out/report.pdf)` or `[app.js:42](web/app.js#L42)` (absolute, `~/` or relative to the
  repository; `#L<line>` opens the editor on that line), whatever its age.
- **The side panel.** A card opens the file as a tab in the side panel beside the chat (`window.cpOpenFile`,
  `web/parts/viewer.js`, which hands it to `web/parts/sidetabs.js`; [FEATURES.md](FEATURES.md#the-side-panel-beside-a-chat)).
  A file tab uses the same viewers as the Files page (`fmView1` in `web/files.js`): pdf.js, docx-preview, SheetJS,
  the PowerPoint renderer, images (HEIC too), audio and video players, Markdown with a live split, CSV as a table.
  Its bar has the viewer's own switch, Save while there are unsaved edits, Copy path, Download and Open in Files.
  Text and code open as a code tab in the code editor (`CODE.open`, `web/parts/code.js`) when it is loaded,
  otherwise as a file tab with the Files editor (CodeMirror, with syntax colours and Save).
- **Unsaved edits are never lost.** Tabs stay alive while hidden, so switching tabs or chats, or leaving the chat,
  keeps a tab's edits as they were. Closing a tab with unsaved edits asks first (the code editor asks in its own
  bar: Save and close, Discard, Cancel), and so does Open in Files. A reload of the page brings the tabs back but
  not their unsaved edits.
- **HTML pages** open as an artefact tab in the same panel (`artSide`), where you can mark them up. A page shown
  (beside the chat, in Files, or in a browser tab) brings in the pictures, audio, video, fonts and stylesheets it
  names by a path in its own folder or below, `<img src="chart.png">`, as data: URLs (`fsInlineAssets` in `fs.go`,
  up to 2 MB each), since from `/api/fs/raw` a relative URL leads nowhere. A page directly in a Files root (home,
  `/tmp`) gets only the files named right beside it, never a subfolder's. Other files, and anything above the
  page's folder, stay out: a page cannot read secrets that way. A page read or downloaded comes as it is.
- **A split-view tile** has no side panel: a file opens in the tile's own preview pane, with the same viewers, and
  an HTML page stays there too (sandboxed), so the page's comment relay keeps working. Esc, the close button and
  opening another file there ask over unsaved edits; any other way out keeps them (a Files viewer moves to the Files
  page as a pinned tab, "Unsaved edits to … kept in Files"; the code editor stays open over the chat).
- **No chat open** (a `file:` link from J.A.R.V.I.S, say): the file opens as a tab on the Files page.
- **`cp:file`** (`web/components/file.json`, `web/parts/comp-file.js`): a component the agent sends on purpose, one
  card per file with its type, size, age and an optional note; pictures show a thumbnail, and audio and video play
  inline. Open goes to the side panel above; Download saves the file. Its size and age come from a `HEAD` of
  `/api/fs/raw`, so a card for a file that does not exist shows "not found" and the browser's console logs that
  request's 404 (a known limit: the console line is the browser's, not an error in the page).

## Which files a chat may read: a policy change

Chat cards and the viewer read files through the **Files roots**, your home folder and `/tmp`, with
`/api/fs/raw` (`fsResolve` in `fs.go`): the same rule as the Files page, which already lets you open, edit and
download anything there.

Before this, a chat's cards read only **that session's own files** (the old `/api/pane/file` route, now removed,
which used `sessionFile` in `artifacts.go`): files the session wrote, edited or named in its messages. That rule
was narrower than it looked, because the Files page could already read the same paths, and it kept the viewer from
opening files the agent pointed at but did not write. Nothing outside home and `/tmp` is readable, and every request still needs your
panel session.

The single-file viewer route `/api/pane/file` is gone. Only `/api/pane/files` (the Documents list) and
`/api/pane/file/comments` remain: the Documents list still lists the session's own files, and the comment relay of
an HTML page shown in a split-view tile still keeps its comments through `/api/pane/file/comments`.

Downloads are served with `Content-Disposition: attachment` (`/api/fs/raw?…&dl=1`).
