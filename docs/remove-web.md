# Features and threads removed (web side)

The feature page and J.A.R.V.I.S threads are gone from the UI. What stays, and where:

- **Terminals** (`web/terms.js`). Each agent row keeps its own to-do list (its TodoWrite list): a button with how
  far it is and what it is on, which unfolds the list. The lists come from `GET /api/term/todos` every 15 s while
  the page is open (`todoLoad`). A 404 or any error means no to-dos: nothing shows and nothing is reported. A click
  on a session's header folds it (it used to open the feature page); dragging the header still reorders.
- **J.A.R.V.I.S** (`web/assistant.js`). One conversation, Main. The tabs are Messages · Files; Files lists the files
  Main wrote or linked in the last 30 days. "New conversation" still starts Main afresh.
- **The answer in progress.** The live turn draws through the same renderer as the history:
  `richMd(text, '', { partial: true })`, then `richEnhance` on it, so charts and other components draw while the
  answer streams. `partial` tells the renderer the text is unfinished, so a block still open at its end waits
  instead of failing.

What they kept in the browser is removed on load (`web/app.js`, after `store`): `localStorage` `tv.feature`,
`thSeen`, `thPlan`, `thCrewMin`, `navRecent`, `navThreads`; `sessionStorage` `aiThread`, `aiThreadSolo`.

Left on the server, for the owner to delete once the new panel is live (the panel neither reads nor deletes them):
`featsup.json` in the state folder (`~/.local/state/control-panel/`), and `threads.json` if one appears there; in
Hermes, optionally, the old `thread-*` sessions (the panel only hides them).
