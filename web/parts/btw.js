'use strict';
// btw.js: side threads ("btw") on a Claude pane, the page side of btw.go. A comment on something the owner reviews
// (lines of code, a mark on a page, a quote) runs in a fork of the pane's Claude session; its replies come back here,
// in a popover beside what it is about, so a side conversation never touches the main chat. The popover reads as a
// Figma comment thread: the anchor and Resolve / ⋯ / close on top, then the entries (avatar, name, time, words; no
// bubbles), "Claude is replying" while a turn runs, and a Reply box at the foot. On a phone it is a bottom
// sheet. Publishes window.BTW = { open, close, place, relabel, keep, start, list, count, unread, me, ago }:
//   BTW.open({id | thread, anchor, context, ctx, at, below, beside, onChange, start, text, pending, onClose})
//                                             the popover at a DOMRect: a thread's conversation, or (no id) a new
//                                             comment on anchor, which Enter starts with context (for the model only);
//                                             start(words) → thread, when given, starts it instead (the opener makes
//                                             its mark first), and text is put in the box to begin with.
//                                             at may be a function, at(thread) → DOMRect, read each time the popover
//                                             is placed, so it follows what it is about (BTW.place() re-places it).
//                                             anchor, given with a thread, is the opener's newer word for what it is
//                                             about. pending: the owner's words that just started the thread, shown
//                                             at once until the fork's transcript has them.
//                                             below: an element it never covers when it goes above at.
//                                             beside: with no room under at, try beside it before above it (code:
//                                             what is above the lines is code too)
//                                             onChange(thread) runs each time the popover learns the thread's state
//                                             (started, replied, resolved, read; state 'deleted' once it is deleted),
//                                             so a pin or a gutter marker follows without waiting for its own poll;
//                                             onClose() once it closes, however it does
//   BTW.start(anchor, text, ctx, context) → thread   POST /api/btw
//   BTW.list(path) → [thread]                 GET /api/btw/list, newest first
//   BTW.count(thread) → n                     the entries it shows: the owner's messages and Claude's replies
//   BTW.unread(thread) → bool                 Claude replied since this browser last showed the thread
//   BTW.me() → initials                       the owner's avatar (a promise; /api/me, asked once)
//   BTW.close(), BTW.place()                  close the popover; place it again (its at() moved: a scroll, an edit)
//   BTW.relabel(anchor)                       a new comment's anchor changed while it is written: its header follows
//   BTW.keep(el)                              a popover (this one, or artside.js's) the owner dragged: kept in view
//                                             where they put it; false when it was never moved (or on a phone)
//   BTW.ago(t, now)                           a time as an entry shows it (btwAgo)
// ctx is the chat's ({key, session, pane, send(text)}); without one, the open drawer's, frozen when the popover
// opens. The popover closes when that drawer closes, shows another pane, or the PIN screen comes up.
// A link to a thread (⋯ → Copy link) is the panel's address with #btw=<id>: it opens the thread's chat and popover.
// Any popover drawn as this one (.btw-pop, artside.js's too) moves by dragging its header row, not its buttons, and
// then stays where the owner put it until it closes (keep); on a phone it is a sheet and stays one.
// The pure helpers (btwEntries, btwEntryHTML, btwAgo, btwInitials, btwCount, btwClamp) are exported for node --test.
{
  const icn = (n) => (typeof ic === 'function' ? ic(n) : '');
  const tl = (p) => (typeof tilde === 'function' ? tilde(p) : p);
  // the Claude mark: eleven rays, alternately long and short, on Claude's orange (btw.css)
  const CLAUDE = '<svg viewBox="0 0 24 24" aria-hidden="true"><g stroke="currentColor" stroke-width="2.2" stroke-linecap="round">' +
    Array.from({ length: 11 }, (_, i) => {
      const a = (i * 2 * Math.PI) / 11 - Math.PI / 2, r = i % 2 ? 5.4 : 7.6;
      return `<line x1="12" y1="12" x2="${(12 + r * Math.cos(a)).toFixed(2)}" y2="${(12 + r * Math.sin(a)).toFixed(2)}"/>`;
    }).join('') + '</g></svg>';

  // btwAgo: a time (unix seconds) as Figma writes it beside a name: now, 4m, 3h, 2d, 5w
  const btwAgo = (t, now) => {
    const s = Math.max(0, now - t);
    if (!t || s < 60) return 'now';
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    return s < 7 * 86400 ? `${Math.floor(s / 86400)}d` : `${Math.floor(s / (7 * 86400))}w`;
  };

  // btwInitials: the owner's avatar from their sign-in address (owner.name@… → ON), Y when there is none
  const btwInitials = (email) => {
    const w = String(email || '').split('@')[0].split(/[._+-]+/).filter((x) => /^[a-z]/i.test(x));
    return (w.length > 1 ? w[0][0] + w[w.length - 1][0] : w[0]?.slice(0, 1) || 'Y').toUpperCase();
  };

  // btwCount: the entries a thread shows (the owner's messages and Claude's replies), for its pin. Threads from before
  // `said` was kept count one message per turn, and the one running.
  const btwCount = (t) => (t ? (t.said || t.turns + (t.state === 'running' || t.state === 'failed' ? 1 : 0)) + (t.turns || 0) : 0);

  // btwOutcome drops the "Outcome: …" line a turn ends on (btw.go asks for it, for the main session's digest): the
  // reply above it already says it. A reply that is only that line keeps its words.
  const btwOutcome = (text) => {
    const m = /(^|\n)[ \t>*_#-]*outcome[*_]*:[*_]*[ \t]*([^\n]*?)[*_ \t]*\s*$/i.exec(text);
    if (!m) return text;
    const rest = text.slice(0, m.index).trimEnd();
    return rest || m[2];
  };

  // btwEntries turns a thread's chat items into its entries: each owner message is one; everything Claude wrote between
  // two of them is one reply (its texts, and the edits it made, one row per file with their lines summed; a refused
  // edit is its own row). Tool calls that change nothing (reads, searches, commands) are the thread's plumbing and are
  // left out. pending: the owner's message sent but not in the transcript yet.
  function btwEntries(items, pending, now) {
    const out = [], refused = new Set((items || []).filter((it) => it.k === 'result' && it.err).map((it) => it.id));
    let cl = null;
    for (const it of items || []) {
      if (it.k === 'user') { cl = null; out.push({ who: 'owner', t: it.t || 0, text: it.text || '' }); continue; }
      const part = it.k === 'text' && it.text ? { k: 'text', text: it.text }
        : it.k === 'tool' && it.diff ? { k: 'edit', path: it.path || '', add: it.add || 0, del: it.del || 0, refused: refused.has(it.id) } : null;
      if (!part) continue;
      if (!cl) out.push((cl = { who: 'claude', t: it.t || 0, parts: [] }));
      const same = part.k === 'edit' && !part.refused && cl.parts.find((p) => p.k === 'edit' && !p.refused && p.path === part.path);
      if (same) { same.add += part.add; same.del += part.del; same.n = (same.n || 1) + 1; } else cl.parts.push(part);
      cl.t = it.t || cl.t; // a reply's time is when it was last written to
    }
    for (const e of out) {
      const last = e.parts?.findLast((p) => p.k === 'text');
      if (last) last.text = btwOutcome(last.text);
    }
    const p = String(pending || '').trim();
    if (p && !out.some((e) => e.who === 'owner' && e.text.trim() === p)) out.push({ who: 'owner', t: now, text: p, sending: true });
    return out;
  }

  // btwEntryHTML draws one entry: avatar, name, time, then the words (the owner's as typed, Claude's as markdown, mdf;
  // the files a reply edited under its words, like attachments)
  function btwEntryHTML(e, { me = 'Y', now = 0, mdf = (t) => esc(t) } = {}) {
    const head = (name) => `<div class="btw-eh"><b>${name}</b><time>${btwAgo(e.t, now)}</time></div>`;
    if (e.who === 'owner') {
      return `<div class="btw-e owner${e.sending ? ' sending' : ''}"><span class="btw-av">${esc(me)}</span><div class="btw-eb">${head('You')}` +
        `<div class="btw-et">${esc(e.text)}</div></div></div>`;
    }
    const body = [...e.parts.filter((p) => p.k === 'text'), ...e.parts.filter((p) => p.k !== 'text')].map((p) => {
      if (p.k === 'text') return `<div class="btw-et md">${mdf(p.text)}</div>`;
      const name = esc(String(p.path).split('/').pop() || p.path);
      return p.refused ? `<div class="btw-ed bad" title="${esc(p.path)}">${icn('pen')}<span>Edit refused</span><code>${name}</code></div>`
        : `<div class="btw-ed" title="${esc(p.path)}">${icn('pen')}<span>Edited</span><code>${name}</code><b class="add">+${p.add}</b><b class="del">−${p.del}</b>${p.n > 1 ? `<i>· ${p.n} edits</i>` : ''}</div>`;
    }).join('');
    return `<div class="btw-e claude"><span class="btw-av btw-cl">${CLAUDE}</span><div class="btw-eb">${head('Claude')}${body}</div></div>`;
  }

  // btwClamp: a popover's top-left corner (x, y) for its size (w, h), kept m px inside a vw x vh view; its header is
  // never above the view's top, so it can always be grabbed again
  const btwClamp = (x, y, w, h, vw, vh, m = 8) => [Math.round(Math.min(Math.max(m, x), vw - w - m)), Math.round(Math.max(m, Math.min(y, vh - h - m)))];

  if (typeof module === 'object' && module.exports) module.exports = { btwEntries, btwEntryHTML, btwAgo, btwInitials, btwCount, btwOutcome, btwClamp };

  if (typeof window === 'object') {
    let P = null; // the open popover: { el, id, thread, items, anchor, context, ctx, at, below, beside, onChange, start, onClose, pending, err, note, sig, dkey, busy, loaded, timer, tick }
    let me = '', meP = null; // the owner's initials, from /api/me (asked once; again after a failure)
    const whoami = () => (meP ||= api('/api/me').then((r) => (me = btwInitials(r.email))).catch(() => { meP = null; return me || 'Y'; }));

    // the threads this browser has shown, with how many replies each had then: what is unread
    const SEEN = 'btwSeen';
    const seenMap = () => { try { return JSON.parse(localStorage.getItem(SEEN) || '{}') || {}; } catch { return {}; } };
    const unread = (t) => !!t && t.turns > 0 && t.state !== 'running' && t.state !== 'resolved' && (seenMap()[t.id] || 0) < t.turns;
    // seen: the open popover shows t's replies; true when that changed what is unread
    function seen(t) {
      const m = seenMap();
      if (!t || t.state === 'running' || (m[t.id] || 0) >= t.turns) return false;
      m[t.id] = t.turns;
      const ks = Object.keys(m);
      for (const k of ks.slice(0, Math.max(0, ks.length - 300))) delete m[k]; // ponytail: the last 300 threads
      try { localStorage.setItem(SEEN, JSON.stringify(m)); } catch { /* private mode: every reply stays new */ }
      return true;
    }

    // got: the server's latest copy of p's thread; the opener hears of it (onChange) when its state moved or it was read
    function got(p, t) {
      const was = p.thread;
      p.thread = t;
      const read = seen(t);
      if (t && (read || !was || was.state !== t.state || was.turns !== t.turns)) try { p.onChange?.(t); } catch { /* the opener's problem */ }
    }

    // a client id per POST (btw.go's btwIDRe): a retried request is then done once
    const cid = () => Math.random().toString(36).slice(2, 12) + Date.now().toString(36);

    // post sends body with a client id and retries once if the network dropped it; an HTTP error throws its message
    async function post(path, body) {
      body = { clientId: cid(), ...body };
      const once = async () => {
        const r = await api(path, body);
        if (r.status !== 200) throw new Error(r.error || `HTTP ${r.status}`);
        return r;
      };
      try { return await once(); } catch (e) { if (e instanceof TypeError) return once(); throw e; }
    }

    // the drawer's chat, when the caller gave no ctx: the registry's ctx when it is on the page (open, focus, cwd and
    // side, for components in a reply), with the pane frozen now, so a send never lands in a pane opened later
    function drawerCtx() {
      if (typeof D !== 'object' || !D.key) return {};
      const { key, session, pane } = D;
      return { chat: 'claude', ...window.CPC?.claudeCtx?.(), key, session, pane,
        send: (t) => { queueSend(key, session, pane, t, []); renderBody(true); } };
    }

    // gone: the drawer the popover opened over has closed or shows another pane, or the PIN screen is up
    const gone = () => !!document.getElementById('app')?.hidden || (typeof D === 'object' && D.key !== P.dkey);

    // canSend: Send to main chat goes to the thread's own pane only (a thread opened by id over another pane's chat
    // must not post there)
    const canSend = () => !!(P.thread && P.ctx.send && (!P.ctx.key || P.ctx.key === P.thread.key));

    // where: the anchor as one line: what the page called it (a mark's element and words), else path:L3-8 or the quote
    function where(a) {
      if (!a) return '';
      if (a.label) return a.label;
      const p = tl(a.path);
      if (a.kind === 'lines' && a.from) return `${p}:L${a.from}${a.to > a.from ? '-' + a.to : ''}`;
      if (a.quote) return `${p} “${a.quote.replace(/\s+/g, ' ').slice(0, 80)}${a.quote.length > 80 ? '…' : ''}”`;
      return p;
    }

    async function start(anchor, text, ctx, context) {
      ctx = { ...drawerCtx(), ...ctx };
      return (await post('/api/btw', { key: ctx.key, session: ctx.session, pane: ctx.pane, anchor, text, ...(context ? { context } : {}) })).thread;
    }

    async function list(path) {
      const r = await api('/api/btw/list?path=' + encodeURIComponent(path));
      if (r.status !== 200) throw new Error(r.error || `HTTP ${r.status}`);
      return r.threads || [];
    }

    // markdown through the component registry when it is on the page
    const mdHTML = (t) => (window.CPC?.md ? CPC.md(t, { chat: 'claude', ...P.ctx }, { files: false }) : md(t));
    const running = () => !!(P.busy || P.thread?.state === 'running');

    // the status under the entries: a failed turn (with Retry), an error, a note ("Link copied"); hidden when empty
    function paintStatus() {
      if (!P) return;
      const t = P.thread, s = P.el.querySelector('.btw-status');
      let html = '';
      if (P.err) html = `<span class="bad">${esc(P.err)}</span>`;
      else if (t?.state === 'failed') html = `<span class="bad">Claude couldn’t reply: ${esc(t.error || 'unknown error')}</span><button class="btn btw-retry" type="button">Retry</button>`;
      else if (P.note) html = `<span>${esc(P.note)}</span>`;
      else if (t?.state === 'resolved') html = `<span>${icn('check-circle')}Resolved. A reply reopens it.</span>`;
      s.innerHTML = html;
      s.hidden = !html;
    }

    function paintConv() {
      const conv = P.el.querySelector('.btw-conv');
      const atEnd = conv.scrollHeight - conv.scrollTop - conv.clientHeight < 40;
      const now = Date.now() / 1000;
      let html = btwEntries(P.items, P.pending, now).map((e) => btwEntryHTML(e, { me: me || 'Y', now, mdf: mdHTML })).join('');
      if (running()) html += `<div class="btw-typing" role="status"><span class="btw-av btw-cl">${CLAUDE}</span><span>Claude is replying…</span><span class="ld-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>`;
      else if (P.id && !P.loaded) html = '<div class="btw-wait">Loading the thread…</div>';
      conv.innerHTML = html;
      conv.hidden = !html;
      window.CPC?.enhance?.(conv, { chat: 'claude', ...P.ctx });
      if (atEnd) conv.scrollTop = conv.scrollHeight;
      paintSend();
    }

    // the send arrow: live when there is something to send and Claude is not replying (the box stays typable)
    function paintSend() {
      const box = P.el.querySelector('.btw-in'), b = P.el.querySelector('.btw-send');
      if (!box || !b) return;
      b.disabled = running() || !box.value.trim();
      P.el.querySelector('.btw-comp').classList.toggle('wait', running());
    }

    function paint() {
      const t = P.thread, live = !!t, done = t?.state === 'resolved';
      const box = P.el.querySelector('.btw-in'), draft = box?.value || '', typing = !!box && document.activeElement === box;
      const path = P.anchor?.path || '';
      P.el.innerHTML = `<div class="btw-grip" aria-hidden="true"></div><div class="btw-head"><span class="btw-where" title="${esc(tl(path))}">${esc(where(P.anchor))}</span>` +
        `<button class="btw-ib btw-resolve${done ? ' on' : ''}" type="button" title="${done ? 'Resolved: a reply reopens it' : 'Resolve'}" aria-label="Resolve" aria-pressed="${done}"${live && !done ? '' : ' disabled'}>${icn(done ? 'check-circle-f' : 'check-circle')}</button>` +
        `<button class="btw-ib btw-more" type="button" title="More" aria-label="More actions" aria-haspopup="menu" aria-expanded="false"${live ? '' : ' disabled'}>${icn('more-h')}</button>` +
        `<button class="btw-ib btw-x" type="button" title="Close (Esc)" aria-label="Close">${icn('xmark')}</button>` +
        `<div class="btw-menu" role="menu" hidden>` +
        `<button type="button" role="menuitem" data-m="main"${canSend() ? '' : ' disabled'}>${icn('direct-send')}<span>Send outcome to main chat</span></button>` +
        `<button type="button" role="menuitem" data-m="link">${icn('link')}<span>Copy link</span></button><hr>` +
        `<button type="button" role="menuitem" data-m="del" class="bad">${icn('trash2')}<span>Delete thread</span></button></div></div>` +
        `<div class="btw-conv"></div><div class="btw-status" hidden></div>` +
        `<div class="btw-comp"><span class="btw-av">${esc(me || 'Y')}</span><div class="btw-field">` +
        `<textarea class="btw-in" rows="1" aria-label="${live ? 'Reply' : 'Comment'}" placeholder="${live ? 'Reply' : 'Add a comment'}"></textarea>` +
        `<button class="btw-send" type="button" title="Send (Enter)" aria-label="Send">${icn('arrow-up')}</button></div></div>`;
      const nb = P.el.querySelector('.btw-in'); // a repaint keeps what was being typed
      nb.value = draft;
      grow(nb);
      if (typing) nb.focus({ preventScroll: true });
      paintConv();
      paintStatus();
      place();
    }

    // the reply box grows with what is typed, up to its max-height
    function grow(box) {
      box.style.height = 'auto';
      box.style.height = `${box.scrollHeight}px`;
    }

    const phone = () => matchMedia('(max-width: 640px)').matches;
    // place: under the anchor's rect, or above it when there is no room, or beside it (right of it, else left; before
    // above when P.beside), always inside the viewport, and only with no room anywhere at the foot of the view. Above
    // and beside mean under P.below too (an element it must leave clear, such as the code editor's bar with Accept and
    // Reject). A hidden or removed element measures 0, so it limits nothing. P.at may be a function (at(thread)): read
    // each time, so the popover follows what it is about. On a phone it is a bottom sheet (btw.css), placed by its
    // stylesheet.
    function place() {
      if (!P) return;
      if (phone()) { P.el.style.left = P.el.style.top = ''; return; }
      if (keep(P.el)) return;
      const m = 8, w = P.el.offsetWidth, h = P.el.offsetHeight;
      const r = (typeof P.at === 'function' ? P.at(P.thread) : P.at) || { left: (innerWidth - w) / 2, right: (innerWidth + w) / 2, top: innerHeight / 3, bottom: innerHeight / 3 };
      const lo = (P.below?.getBoundingClientRect().bottom || 0) + m, right = r.right + m + w <= innerWidth - m;
      const at = {
        below: () => r.bottom + m + h <= innerHeight - m && [r.left, r.bottom + m],
        above: () => r.top - h - m >= lo && [r.left, r.top - h - m],
        beside: () => (right || r.left - m - w >= m) && [right ? r.right + m : r.left - m - w, Math.max(lo, r.top)],
      };
      const [x, y] = (P.beside ? ['below', 'beside', 'above'] : ['below', 'above', 'beside']).map((k) => at[k]()).find(Boolean) || [r.left, innerHeight - h - m];
      moveTo(P.el, x, y); // an anchor below the view too
    }
    const moveTo = (el, x, y) => {
      const [l, t] = btwClamp(x, y, el.offsetWidth, el.offsetHeight, innerWidth, innerHeight);
      el.style.left = `${l}px`;
      el.style.top = `${t}px`;
    };
    // keep: a popover the owner dragged stays where they put it, in view however it grows or the window shrinks
    function keep(el) {
      if (!el?.dataset || el.dataset.moved !== '1' || phone()) return false;
      moveTo(el, parseFloat(el.style.left) || 0, parseFloat(el.style.top) || 0);
      return true;
    }
    // a drag on a popover's header row (not its buttons) moves it, mouse, pen or finger. The pointer is captured by the
    // popover, which stays while its insides are drawn again (a reply coming in); a frame under the pointer (the
    // artefact) would still eat the moves, so frames ignore the pointer while it lasts (body.btw-drag, btw.css). Its
    // box keeps (or takes back) the focus, so the owner types on where they were.
    document.addEventListener('pointerdown', (e) => {
      const el = e.target.closest?.('.btw-pop');
      if (!el || !e.target.closest('.btw-head') || e.target.closest('button, .btw-menu') || e.button || phone()) return;
      e.preventDefault(); // no text selection, and the focus stays where it is
      const r = el.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
      el.setPointerCapture?.(e.pointerId);
      document.body.classList.add('btw-drag');
      const move = (ev) => { el.dataset.moved = '1'; moveTo(el, ev.clientX - dx, ev.clientY - dy); };
      const up = () => {
        for (const [t, f] of [['pointermove', move], ['pointerup', up], ['pointercancel', up]]) el.removeEventListener(t, f);
        document.body.classList.remove('btw-drag');
        el.querySelector('.btw-in')?.focus({ preventScroll: true });
      };
      for (const [t, f] of [['pointermove', move], ['pointerup', up], ['pointercancel', up]]) el.addEventListener(t, f);
    });
    addEventListener('resize', () => document.querySelectorAll('.btw-pop').forEach(keep));

    // poll reads the thread: every 1.5 s while a turn runs (its reply comes in as the transcript grows), every 10 s
    // otherwise, only while the popover is open
    async function poll() {
      const p = P;
      if (!p?.id) return;
      clearTimeout(p.timer);
      if (!document.hidden) {
        try {
          const r = await api('/api/btw?id=' + encodeURIComponent(p.id));
          if (P !== p) return;
          if (r.status === 200) {
            const sig = JSON.stringify(r.items), was = p.thread?.state, first = !p.loaded;
            got(p, r.thread);
            p.anchor ||= r.thread.anchor; // opened by id: the header learns what the thread is about
            p.err = '';
            p.loaded = true;
            if (r.thread.state !== 'running') p.pending = '';
            const grew = sig !== p.sig;
            if (grew) { p.items = r.items || []; p.sig = sig; }
            if (first || was !== r.thread.state) paint(); // its header and buttons follow the state
            else if (grew) { paintConv(); place(); }
          } else if (r.status === 404) { p.err = 'This thread was deleted.'; p.loaded = true; paintConv(); } else p.err = r.error || `HTTP ${r.status}`;
        } catch { /* offline: the next tick tries again */ }
        paintStatus();
      }
      p.timer = setTimeout(poll, p.thread?.state === 'running' ? 1500 : 10000);
    }

    async function send(text) {
      const p = P;
      p.pending = text;
      p.err = p.note = '';
      p.busy = true;
      paintConv();
      paintStatus();
      try {
        if (p.id) got(p, (await post('/api/btw/reply', { id: p.id, text })).thread);
        else { got(p, await (p.start ? p.start(text) : start(p.anchor, text, p.ctx, p.context))); p.id = p.thread.id; p.loaded = true; }
      } catch (e) {
        p.err = e.message;
        p.pending = '';
        const box = p.el.querySelector('.btw-in');
        box.value ||= text; // not sent: the text goes back in the box
      }
      p.busy = false;
      if (P !== p) return;
      paint();
      poll();
    }

    async function act(path, body) {
      try { return (await post(path, body)).thread || true; } catch (e) { if (P) { P.err = e.message; paintStatus(); } }
    }

    // sendMain hands the thread's outcome to the main chat: the comment and the latest reply, as the owner's message.
    // ctx.send answering false (or a promise of false, or throwing) means it did not go, and the status says so.
    async function sendMain() {
      if (gone()) return close();
      if (!canSend()) return;
      const p = P, first = p.items.find((it) => it.k === 'user')?.text || '';
      const last = p.thread?.last || [...p.items].reverse().find((it) => it.k === 'text')?.text || '';
      const text = `From a side thread on ${where(p.anchor)}:\n\n> ${first.replace(/\n/g, '\n> ')}\n\n${last}`;
      let ok;
      try { ok = await p.ctx.send(text); } catch { ok = false; }
      if (P !== p) return;
      p.err = ok === false ? 'Not sent to the main chat: try again' : '';
      p.note = ok === false ? '' : 'Sent to the main chat.';
      paintStatus();
    }

    async function copyLink() {
      const url = `${location.origin}${location.pathname}#btw=${P.id}`;
      const p = P;
      try { await navigator.clipboard.writeText(url); p.note = 'Link copied.'; } catch { p.note = url; } // no clipboard: the link to copy by hand
      if (P === p) paintStatus();
    }

    // menu: the ⋯ menu open or shut
    function menu(open) {
      const m = P?.el.querySelector('.btw-menu'), b = P?.el.querySelector('.btw-more');
      if (!m) return;
      m.hidden = !open;
      b.setAttribute('aria-expanded', String(open));
      const del = m.querySelector('[data-m="del"] span');
      if (del) { del.textContent = 'Delete thread'; delete del.parentElement.dataset.armed; }
      if (open) m.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
    }

    async function onMenu(k, b) {
      if (k === 'main') { menu(false); return sendMain(); }
      if (k === 'link') { menu(false); return copyLink(); }
      if (!b.dataset.armed) { b.dataset.armed = '1'; b.querySelector('span').textContent = 'Delete it? Click again'; return; }
      const p = P, ok = await act('/api/btw/delete', { id: p.id });
      if (!ok || P !== p) return;
      try { p.onChange?.({ ...p.thread, state: 'deleted' }); } catch { /* the opener's problem */ }
      close();
    }

    function close() {
      if (!P) return;
      const p = P;
      clearTimeout(p.timer);
      clearInterval(p.tick);
      p.el.remove();
      P = null;
      try { p.onClose?.(); } catch { /* the opener's problem */ }
    }

    function open({ id, thread, anchor, context, ctx, at, below, beside, onChange, start, text, pending, onClose } = {}) {
      close();
      const el = Object.assign(document.createElement('div'), { className: 'btw-pop' });
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', 'Comment thread');
      document.body.append(el);
      const dkey = typeof D === 'object' ? D.key : null;
      const base = !ctx?.key || ctx.key === dkey ? drawerCtx() : {}; // another pane's ctx never borrows the drawer's send
      P = { el, id: id || thread?.id || '', thread: thread || null, items: [], anchor: anchor || thread?.anchor || null, context: context || '',
        ctx: { ...base, ...ctx }, at, below, beside, onChange, start, onClose, pending: String(pending || ''), err: '', note: '', sig: '', dkey, loaded: false };
      let n = 0;
      P.tick = setInterval(() => { if (gone()) close(); else if (++n % 30 === 0) paintConv(); }, 1000); // the times move on
      el.addEventListener('click', async (e) => {
        const b = e.target.closest('button');
        if (!P) return;
        if (!b || !b.closest('.btw-menu, .btw-more')) menu(false);
        if (!b) return;
        if (b.classList.contains('btw-x')) close();
        else if (b.classList.contains('btw-more')) menu(P.el.querySelector('.btw-menu').hidden);
        else if (b.dataset.m) onMenu(b.dataset.m, b);
        else if (b.classList.contains('btw-resolve')) { const t = await act('/api/btw/resolve', { id: P.id }); if (t && P) { got(P, t); close(); } }
        else if (b.classList.contains('btw-retry')) { const t = await act('/api/btw/reply', { id: P.id, retry: true }); if (t && P) { got(P, t); paintConv(); paintStatus(); poll(); } }
        else if (b.classList.contains('btw-send')) submit(P.el.querySelector('.btw-in'));
      });
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (!P.el.querySelector('.btw-menu').hidden) { menu(false); P.el.querySelector('.btw-more').focus(); } else close();
          return;
        }
        if (e.target.matches('.btw-in') && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          submit(e.target);
        }
      });
      el.addEventListener('input', (e) => { if (e.target.matches('.btw-in')) { grow(e.target); paintSend(); place(); } });
      if (!me) whoami().then(() => { if (P?.el === el) paint(); });
      paint();
      if (P.thread) got(P, P.thread); // shown: its replies are read
      if (P.id) poll();
      const box = el.querySelector('.btw-in');
      if (text && !P.id) { box.value = text; grow(box); paintSend(); box.select(); }
      box.focus({ preventScroll: true });
    }

    // relabel: a new comment's anchor changed while its words are written (artside.js adds a drawing to it)
    function relabel(anchor) {
      if (!P || P.id) return;
      P.anchor = anchor;
      paint();
    }

    // submit sends the box's words: not while Claude replies (they stay in the box until the reply is in)
    function submit(box) {
      const text = box.value.trim();
      if (!text || running()) return;
      box.value = '';
      grow(box);
      send(text);
    }

    // a copied link (#btw=<id>): the thread's chat, then its popover there
    async function follow() {
      const m = /^#btw=([0-9a-f-]{36})$/.exec(location.hash);
      if (!m) return;
      history.replaceState(history.state, '', location.pathname + location.search);
      const r = await api('/api/btw?id=' + m[1]).catch(() => null);
      if (r?.status !== 200) return toast('That comment thread is gone', true);
      jumpGo({ key: r.thread.key });
      for (let i = 0; i < 40 && D.key !== r.thread.key; i++) await new Promise((ok) => setTimeout(ok, 250));
      open({ thread: r.thread });
    }
    addEventListener('hashchange', follow);
    if (location.hash.startsWith('#btw=')) {
      const ready = setInterval(() => { if (document.getElementById('app')?.hidden === false) { clearInterval(ready); follow(); } }, 500);
    }

    window.BTW = { open, close, place, relabel, keep, start, list, count: btwCount, unread, me: whoami, ago: btwAgo };
  }
}
