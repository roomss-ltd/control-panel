# The panel's chrome: sidebar mark, chats in the sidebar, flat headers

What the sidebar and the headers around every page look like, and where that lives.

## J.A.R.V.I.S's mark

The J.A.R.V.I.S row in the sidebar wears two moving eyes and nothing else: no ball or tile around them
(`web/eyetracker.js`, a port of Bencho's Eye tracker, MIT). The eyes are placed on an invisible sphere, so they still
turn toward the pointer while it is over the sidebar, blink, and glance about while a turn runs. The mark is 22 px.

The eyes say how J.A.R.V.I.S is (`jarvisMood`, read from the page's own state once a second):

| Mood | Eyes |
|---|---|
| calm | white, slanted |
| thinking (a turn is running) | white, round, pulsing |
| needs (waiting on the owner) | amber, tall; they look at the sidebar row with a count |
| blocked (the last turn failed) | red, squinting |
| error (Hermes can't be reached) | red, square |

Nothing sets `needs` today: J.A.R.V.I.S threads were its only source and are gone. The look is kept for the next
thing that waits on the owner.

With reduced motion the pulse is off. The sparkle icon shows only if the eyes cannot mount. Every other sidebar row
keeps its tile, lit on the current page; J.A.R.V.I.S's tile is taken off in `web/parts/chrome.css`.

## Every chat in the sidebar

Under Terminals, the sidebar lists every agent pane (Claude or Codex) in every zellij session (`navQuick`, `nqTerms`
in `web/app.js`):

- in the Terminals page's urgency order (blocked, input, … done, stopped), the latest first within each state;
- each row wears the same state orb as the Terminals page (`termState`), shows the agent's title (or the pane's
  label) with the session under it, and has the state and the lines changed in its tooltip;
- a click opens the chat; Shift+click puts it side by side with what is open.

The list comes from the Terminals page's own data (`allPanes`: live on Terminals, otherwise `GET /api/term/list` at
most every 8 s) and refreshes when the page changes and every 10 s. The expanded sidebar shows all of them and
scrolls; the collapsed sidebar's hover fan shows 12 and a "+N more" row that opens Terminals.

The old per-browser "recent terminals" list is gone. Browsers that used it keep two dead `localStorage` keys,
`navRecent` and `navThreads`; nothing reads them.

## Headers

Each page's title bar (`header.top`) and each chat's header (`.dr-head`) is a flat strip of the page: sticky, on
the page's background, edge to edge, with a hairline under it (on Terminals the tab row under the title draws that
line). The side-by-side view's bar (`.spl-bar`) is flat the same way. The rules are in `web/parts/chrome.css`; things
that stick under the title bar (J.A.R.V.I.S's day chips, the control room's tabs, the bell's list) are placed for its
height there.

## New session: "Claude Multi"

In the New session dialog, the Start option that runs `CP_CLAUDE_CMD` reads "Claude Multi". Its value (`claude`), the
saved preference and the command are unchanged; on a box where `CP_CLAUDE_CMD` is a team launcher that is what it
starts.
