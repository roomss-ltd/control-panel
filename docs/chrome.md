# The panel's chrome: sidebar mark, chats in the sidebar, flat headers

What the sidebar and the headers around every page look like, and where that lives.

## J.A.R.V.I.S's mark

The J.A.R.V.I.S row in the sidebar wears two moving eyes and nothing else: no ball or tile around them
(`web/eyetracker.js`, a port of Bencho's Eye tracker, MIT). The eyes are placed on an invisible sphere, so they still
turn toward the pointer while it is over the sidebar, blink, and glance about while a turn runs. The mark is 22 px,
and each eye about 3.3 x 5.6 px (`eyeScale` 1.7), some 14% smaller than the old mark's eyes on its ball (28 px at
`eyeScale` 1.55). At rest the eyes sit centred on the row; when J.A.R.V.I.S can't reach Hermes they glance at
the sidebar row with a count, so they sit off centre then.

The eyes say how J.A.R.V.I.S is (`jarvisMood`, read from the page's own state once a second):

| Mood | Eyes |
|---|---|
| calm | white, slanted |
| thinking (a turn is running) | white, round, pulsing |
| blocked (the last turn failed) | red, squinting |
| error (Hermes can't be reached) | red, square; they look at the sidebar row with a count |

With reduced motion the pulse is off. The sparkle icon shows only if the eyes cannot mount. No sidebar row has a
tile or a background in any state, hover included, in the expanded and the collapsed sidebar
(`web/parts/chrome.css`): the current page shows by its icon's lavender colour and soft glow, and in the expanded
sidebar by its bold label too; hover brightens the icon and grows it a little, and keyboard focus keeps its ring.
J.A.R.V.I.S's eyes take the same lavender when it is the current page, unless a red mood is showing. The footer's
"CP" avatar is not a nav icon and keeps its rounded corners.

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
most every 8 s). On Terminals it redraws with every live update, so a row's state matches the chat's header; on other
pages it refreshes when the page changes and every 10 s. The expanded sidebar shows all of them in a list that
scrolls on its own (`#nav-q-term`), so Browser, Files, the machine's rings and CI stay in view however many chats
there are; the collapsed sidebar's hover fan shows 12 and a "+N more" row that opens Terminals.

The old per-browser "recent terminals" list is gone. The page removes its two `localStorage` keys, `navRecent`
and `navThreads`, on load (`web/app.js`).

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

## A chat's model picker

The composer's model menu lists Opus 5.5, Fable 5.2, Sonnet 5.5 and Haiku 5.5 and sends Claude Code's own
`/model <id>`. Claude Code applies it to that chat and also saves it as the default model for new sessions (in
`~/.claude/settings.json`); the toast says so, as the effort toast does for `/effort`. The pill shows the new model as
soon as Claude Code answers "Set model to …", without waiting for the next reply (`currentModel` in `web/app.js`).
