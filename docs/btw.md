# Side threads (btw)

A side thread is a comment on something the owner is reviewing in a Claude pane's chat (lines of code, a mark on an
artefact, a quoted passage) that Claude answers on the side. The answer comes back into the comment's popover, and
the conversation can go on there, so a question or a small change during a review does not interrupt the main chat
or fill its history.

## How it works

- **Each thread is a fork of the pane's Claude session.** The first turn runs
  `<CP_CLAUDE_CMD> -p --resume <main> --fork-session --session-id <thread> [--model <model>] --output-format json`
  in the folder the main Claude started in, with the prompt on stdin. The thread starts with the main session's whole
  context and reuses its prompt cache. The main transcript is not touched. Later turns run `-p --resume <thread>`.
- **Same command, flags and model as the pane.** The panel adds nothing that changes the system prompt or the tool
  list, because that would break the prompt cache. `--model` is passed only once the pane has replied at least once
  (before that the panel does not know its model).
- **The first message** says what the thread is about and sets its rules:
  `[Side thread on <path> L<from>-<to> | "quote"] Answer or change only this. You may edit files. Don't commit or
  push. End with one line: what you decided or changed.`, then the owner's comment. The popover shows the comment
  without this preamble.
- **One turn at a time per thread.** Replies sent while a turn runs wait, and go together as the next turn. At most
  two turns run at once across all threads; a third waits for a free slot. A turn stops after 15 minutes. Resolving
  a thread while its turn runs lets the turn finish; a reply sent after that waits for it too, and reopens the
  thread.
- **The main session learns what its threads did** without seeing their messages. After every turn the panel
  rewrites the thread's section of a digest, `<state>/btw/<main session id>.md`: the comment, the last reply (up to
  600 characters), and the files the thread edited. On the main session's next prompt, Claude Code runs the
  `btw-hook` (below), which hands the digest to the model as hidden context and marks it delivered
  (`<main session id>.delivered.md`). The main chat does not show it.
- **State:** `<state>/btw.json` (mode 0600) keeps the threads. `<state>` is the folder of the audit log
  (`~/.local/state/control-panel` by default). Starting, replying and resolving are audited.
- **Token counts:** a fork's transcript begins with copies of the main session's entries. The token page skips the
  entries timestamped before the thread started, so they are not counted twice.

## Where threads start

Threads start from the two review surfaces beside a **Claude pane's** chat: only a Claude session can fork.

- **The artefact panel** (`web/artside.js`, `web/review.js`). Every new mark (pin, highlight, drawing, arrow, box or
  text) and the selection's **Ask** starts a thread anchored `{path, kind:"mark", markId, quote}`. Its first message
  is the comment, what the mark is on (in words found in the page's source), and the mark's id in
  `<page>.comments.json`, where its position and shape are. The thread's popover opens at the pin
  once the thread has started, unless the owner is typing (in the page's own pop, the chat or another popover): it
  never takes a draft away. A click on the pin opens it again: `review.js` posts
  `{type:'cp-comments', op:'open', id, rect}` from inside the page, and `artside.js` adds the frame's offset to the
  rect.
  - The mark keeps the thread's id in `thread`, saved with the other marks (the three-way merge of `mergeMarks`).
  - The pin shows the thread's state: amber and pulsing while a turn runs, green once Claude replied, red when a turn
    failed. Resolving the thread resolves the mark (it greys out); a reply on a resolved thread reopens it.
  - **Send to main chat** sends the mark to the pane's chat as the panel's Send does (the change it asks for and
    where it is on the page), then the thread's comment and last reply, and marks it done. The popover says whether
    it went. The message asks the main session to answer in the chat, not in `comments.json`: a threaded pin opens
    its thread, which never shows the mark's own replies.
  - A threaded mark never goes to the chat on its own: the header's **Send** sends only marks without a thread, and
    not a mark whose thread is still starting. A mark whose thread can't start (409: the pane's Claude has no session
    yet) goes to the chat instead, as before.
- **The code editor** (`web/parts/code.js`, `CODE.ask`). **Ask**, **Edit** and **Comment** on a selection start a
  thread anchored `{path, kind:"lines", from, to}`. The anchor has no quote: the thread is told the lines, and
  `btw.go` refuses a quote over 4,000 bytes, which a selection of about 60 lines passes.
  - Ask sends the selected lines in a fence, then the question, as the chat's Ask does: the thread reads the file on
    disk, and the editor may hold unsaved changes. Lines too long to quote within a 64 KB message are named instead.
  - Edit sends "Edit only lines a-b of the file: ... Change nothing else." and arms the editor's merge view, so the
    thread's change shows there to accept or reject. Its popover opens above the lines, clear of the diff, and
    under the editor's bar with Accept and Reject; with no room there (a phone, lines near the top) it sits at the
    foot of the screen.
  - Comment opens the popover to write the first message in.
  - Only the first turn of an Edit thread arms the merge view. A file change from an Ask or Comment thread, or from
    a later turn of an Edit thread, reloads in the editor like any other change on disk: in place when there are no
    unsaved edits, with the conflict bar when there are.
  - A dot in its own column left of the line numbers marks each of this pane's threads at its first line (the newest
    one per line), coloured as the pins are; a click opens its popover under those lines.
- **J.A.R.V.I.S** (Main) is unchanged. Comments on an artefact go to Main through `aiSend` and the agent answers in
  `comments.json`. In the code editor, Ask and Edit go to the chat as messages, and there is no Comment.

## The hook (one-time owner step)

Add the hook to `~/.claude/settings.json`, under `hooks.UserPromptSubmit`, next to any hook already there. Replace
`<panel binary>` with the path of the panel's binary:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command", "command": "<panel binary> btw-hook" } ] }
    ]
  }
}
```

`control-panel btw-hook [-dir <folder>]` reads the hook's JSON (`session_id`) from stdin. The default folder is
`$HOME/.local/state/control-panel/btw`; pass `-dir` when the panel runs with another `-audit-file`. If a digest is
pending for that session, the hook prints
`{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"<digest>"}}`.
It always exits 0 and quickly, whatever it is given (bad JSON, a missing folder, no stdin), so it can never block a
prompt. The thread's own turns set `CP_BTW_THREAD`, and the hook ignores them, so a thread never takes the main
session's digest.

The panel never edits the settings file itself.

## Routes (owner session)

| Route | Body or query | Answer |
|---|---|---|
| `POST /api/btw` | `{key, session, pane, anchor:{path, kind:"mark"\|"lines"\|"quote", markId?, from?, to?, quote?}, text, clientId}` | `{thread}`; 409 when the pane has no Claude session |
| `POST /api/btw/reply` | `{id, text, clientId}`, or `{id, retry:true}` after a failed turn | `{thread}`; waits in the queue while a turn runs |
| `GET /api/btw?id=` | | `{thread, items}`: the thread's chat items from its first message on |
| `GET /api/btw/list?path=` or `?key=` | | `{threads}`, newest first |
| `POST /api/btw/resolve` | `{id}` | `{thread}` |

A thread is `{id, parent, key, cwd, model, anchor, created, updated, state, turns, cost, last, error}`. The times are
unix milliseconds, and `state` is `running`, `idle`, `failed` or `resolved`. A `clientId` (`[A-Za-z0-9_-]{1,64}`)
makes a retried POST happen once.

## The popover (`web/parts/btw.js`)

`BTW.open({id | thread, anchor, ctx, at, below, onChange})` opens the popover at a `DOMRect`, kept inside the
viewport: under it, else above it but never over `below` (an element to leave clear, such as the code editor's bar),
else at the foot of the view. It shows the
anchor, the conversation, the status ("working… 0:12", or the error with **Retry**), a reply box (Enter sends,
Shift+Enter adds a new line), **Resolve**, **Send to main chat** (the comment and the last reply, sent through
`ctx.send`) and a close button. Without an id it is a new comment on `anchor`, and Enter starts the thread. It polls
the thread every 1.5 s while a turn runs and every 10 s otherwise, only while it is open.
Without a `ctx`, it uses the open drawer's chat (built on `CPC.claudeCtx()` when the registry is on the page), fixed
when the popover opens. The popover closes when that drawer closes or switches to another pane, and when the PIN
screen comes up. **Send to main chat** only posts to the thread's own pane.
`onChange(thread)` runs each time the popover learns a new state of its thread (started, replied, resolved), so the
pin or gutter marker it was opened from follows at once.
`BTW.start(anchor, text, ctx)` and `BTW.list(path)` are the same calls without the popover.

## Limits

- **A thread sees the main session as it was at the fork.** What the main session does afterwards does not reach
  the thread.
- **The digest arrives on the main session's next prompt**, not while it is working.
- **`/clear` gives the main session a new id.** Digests pending for the old id are not delivered to the new one.
- **A thread and the main session can write the same file** and overwrite each other's work. Nothing locks files.
- **With a plain `claude` as `CP_CLAUDE_CMD`** (no skip-permissions flag), `-p` turns cannot ask for permission, so a
  thread can answer but cannot edit files.
- **A restart of the panel marks a running turn failed.** The next reply resumes the thread. Retry resends the
  failed prompt; after a restart that prompt is gone, so Retry asks the thread to carry on from where it stopped
  (when its fork was never written, Retry answers 409: write a reply instead).
- **A turn can outlive the panel.** It runs in its own process group, so a panel stopped on its own (`nohup`, a plain
  `kill`) leaves it running. On Linux the panel kills it at the next start, before it marks the thread failed: a
  turn's processes carry `CP_BTW_THREAD=<thread id>` in their environment. Elsewhere it is not killed, and a reply
  could resume the session while the old turn still writes its transcript.
- **A digest can be delivered twice.** If the hook claims the digest while the panel is rewriting it, the claimed
  sections are written back and come again on the next prompt. Nothing is lost.
- **On a phone an Edit's diff can sit under its popover.** The screen is too short for both the popover and the
  lines with their diff, so the popover sits at the foot of the screen, clear of Accept and Reject; close it to see
  the whole diff.
- **A gutter marker stays on the line its thread started on.** Lines added or removed above it move the code, not
  the marker.
- **A threaded mark is resolved, not deleted.** Its pin opens the thread's popover, which has no Delete; Resolve
  greys it out. A mark deleted another way (by hand in `comments.json`) leaves its thread in `btw.json` and the digest.
- **The page can start threads.** The artefact's own scripts run in the same frame as `review.js`, so they can post
  the same `save` message with marks of their own, and in a Claude pane each one starts a thread (which may edit
  files with the pane's flags). Before side threads, such marks went to the main chat. Open only pages from agents
  you trust in the artefact panel.
- **J.A.R.V.I.S is not covered.** Hermes has no verified fork mechanism, so comments in J.A.R.V.I.S still go to its
  Main conversation.
