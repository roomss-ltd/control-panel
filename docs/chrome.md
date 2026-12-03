# The panel's chrome: sidebar mark, chats in the sidebar, flat headers

What the sidebar and the headers around every page look like, and where that lives.

## J.A.R.V.I.S's mark

The J.A.R.V.I.S row in the sidebar wears two moving eyes and nothing else: no ball or tile around them
(`web/eyetracker.js`, a port of Bencho's Eye tracker, MIT). The eyes are placed on an invisible sphere, so they still
turn toward the pointer while it is over the sidebar, blink, and glance about while a turn runs. The mark is 22 px,
and each eye about 3.3 x 5.6 px (`eyeScale` 1.7), some 14% smaller than the old mark's eyes on its ball (28 px at
`eyeScale` 1.55). At rest the eyes sit centred on the row; when J.A.R.V.I.S needs the owner or can't reach Hermes
they glance at the sidebar row with a count, so they sit off centre then.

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

With reduced motion the pulse is off. The sparkle icon shows only if the eyes cannot mount. No sidebar mark has a
tile (`web/parts/chrome.css`): the current page shows by its icon's colour, and in the expanded sidebar by its row's
background and bold label too. The collapsed sidebar drops that row background, which there would be a box around
the bare icon or the eyes.

## Every chat in the sidebar

Under Terminals, the sidebar lists every agent pane (Claude or Codex) in every zellij session (`navQuick`, `nqTerms`
in `web/app.js`):

- in the Terminals page's urgency order (blocked, input, … done, stopped), the latest first within each state;
- each row wears the same state orb as the Terminals page (`termState`) and shows the chat's name with the session
  under it. The name is the tab's, as the chat's header, the Terminals page and search call it, so the lit row reads
  the same as the open chat. The agent's own title, when it differs, the state and the lines changed are in its
  tooltip;
- a click opens the chat; Shift+click puts it side by side with what is open.

The list comes from the Terminals page's own data (`allPanes`: live on Terminals, otherwise `GET /api/term/list` at
most every 8 s) and refreshes when the page changes and every 10 s. The expanded sidebar shows all of them and
scrolls; the collapsed sidebar's hover fan shows 12 and a "+N more" row that opens Terminals.

The old per-browser "recent terminals" list is gone. Browsers that used it keep two dead `localStorage` keys,
`navRecent` and `navThreads`; nothing reads them.

## Headers

Each page's title bar (`header.top`) and each chat's header (`.dr-head`, at every width, the phone included) is a
flat strip of the page: sticky, on the page's background, edge to edge, with a hairline under it (on Terminals the tab row under the title draws that
line). The side-by-side view's bar (`.spl-bar`) is flat the same way. The rules are in `web/parts/chrome.css`; things
that stick under the title bar (J.A.R.V.I.S's day chips, the control room's tabs, the bell's list) are placed for its
height there.

## New session: "Claude Multi"

In the New session dialog, the Start option that runs `CP_CLAUDE_CMD` reads "Claude Multi". Its value (`claude`), the
saved preference and the command are unchanged; on a box where `CP_CLAUDE_CMD` is a team launcher that is what it
starts.

## Follow-ups for remove-web or integrate

These sit outside chrome's hook points (DESIGN.md §3.2), so chrome left them as they are:

- `web/index.html`: `#nav-q-term` still has `aria-label="Recent terminals"`. It now lists every chat: rename it to
  "Chats".
- `web/app.css`: the section comment over the sidebar's quick access ("your latest threads under JARVIS, the
  terminals you last …") describes the old lists. Update it to "every chat under Terminals".
- `web/app.css`: `.nav-qi .nq-ln` is dead. The sidebar rows no longer show line counts (those are in the tooltip).
  The bare `.nq-ln b` / `.nq-ln s` line after it is overridden everywhere `.nq-ln` is still drawn (`.trow` in
  `terms.js` has its own colours), so it can go with it. Keep the `.trow .nq-ln` rules.
- `web/app.css`: `.nav-qi[data-nq-th] em` is dead. The thread rows are gone.
- `web/parts/chrome.css`: `body.nav-mini .nav-btn[data-view="ai"].fanned .nav-mk` can no longer match, because the
  J.A.R.V.I.S fan is gone. It is harmless and the brief asked for it. Delete it if nothing gives that row a fan again.
