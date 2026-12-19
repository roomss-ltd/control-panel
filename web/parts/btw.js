'use strict';
// btw.js: side threads ("btw") on a Claude pane, the page side of btw.go. A comment on something the owner reviews
// (lines of code, a mark on a page, a quote) runs in a fork of the pane's Claude session; its replies come back here,
// in a popover beside what it is about, so a side conversation never touches the main chat. The popover reads as a
// Figma comment thread: the anchor and Resolve / ⋯ / close on top, then the entries (avatar, name, time, words; no
// bubbles; Claude's reply drawn as the main chat draws a turn, thinking and tool calls folded under it), the turn
// under way live as it streams (what it is doing, a timer, the text so far), and a Reply box at the foot with the
// model picker and Stop. On a phone it is a bottom sheet. Publishes window.BTW = { open, close, place, relabel, keep,
// start, list, count, unread, me, ago }:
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
// The pure helpers (btwEntries, btwEntryHTML, btwDoing, btwStreamed, btwAgo, btwInitials, btwCount, btwClamp) are
// exported for node --test.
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

  // btwEntries turns a thread's chat items into its entries: each owner message is one; everything Claude did between
  // two of them is one reply ({items, model, t0, t}: its transcript items, what it ran on, when the message it answers
  // came and when it was last written to), its closing Outcome line hidden. pending: the owner's message sent but not
  // in the transcript yet.
  function btwEntries(items, pending, now) {
    const out = [];
    let cl = null, model = '';
    for (const it of items || []) {
      if (it.k === 'user') { cl = null; out.push({ who: 'owner', t: it.t || 0, text: it.text || '' }); continue; }
      if (it.k === 'model') { model = it.text || model; if (cl) cl.model = model; continue; } // its first request names it
      if (it.k === 'queue') continue;
      if (!cl) out.push((cl = { who: 'claude', t0: out.at(-1)?.t || it.t || 0, t: it.t || 0, model, items: [] }));
      cl.items.push(it);
      cl.t = it.t || cl.t;
    }
    for (const e of out) {
      const i = e.items ? e.items.findLastIndex((x) => x.k === 'text') : -1;
      if (i >= 0) e.items[i] = { ...e.items[i], text: btwOutcome(e.items[i].text) };
    }
    const p = String(pending || '').trim();
    if (p && !out.some((e) => e.who === 'owner' && e.text.trim() === p)) out.push({ who: 'owner', t: now, text: p, sending: true });
    return out;
  }

  // btwDur: how long a reply took ("42s", "3m 5s"), as the main chat writes a time
  const btwDur = (s) => (typeof fmtDur === 'function' ? fmtDur(s) : `${Math.round(s)}s`);

  // btwEntryHTML draws one entry: avatar, name, time, then the words: the owner's as typed; Claude's reply as work(e)
  // draws it (the page: the main chat's renderer), else its texts as markdown (mdf). Claude's name carries the model
  // it ran on (name(id): its name) and, once done, how long it took.
  function btwEntryHTML(e, { me = 'Y', now = 0, mdf = (t) => esc(t), work = null, name = (m) => m } = {}) {
    const head = (who, meta = '') => `<div class="btw-eh"><b>${who}</b>${meta ? `<span class="btw-m">${esc(meta)}</span>` : ''}<time>${btwAgo(e.t, now)}</time></div>`;
    if (e.who === 'owner') {
      return `<div class="btw-e owner${e.sending ? ' sending' : ''}"><span class="btw-av">${esc(me)}</span><div class="btw-eb">${head('You')}` +
        `<div class="btw-et">${esc(e.text)}</div></div></div>`;
    }
    const meta = [e.model && name(e.model), !e.live && e.t > e.t0 && btwDur(e.t - e.t0)].filter(Boolean).join(' · ');
    const body = work ? work(e) : e.items.filter((it) => it.k === 'text').map((it) => `<div class="btw-et md">${mdf(it.text)}</div>`).join('');
    return `<div class="btw-e claude${e.live ? ' btw-on' : ''}"><span class="btw-av btw-cl">${CLAUDE}</span><div class="btw-eb">${head('Claude', meta)}${body}</div></div>`;
  }

  // btwDoing says what the turn under way is doing, from its live row (btw.go's btwLive) and its reply's items so far:
  // the block being written (thinking, a command, an edit, the reply), else the tool that runs, else verb (waiting on
  // the model)
  function btwDoing(live, items, verb) {
    if (!live) return 'Starting';
    const n = (x) => Number(x).toLocaleString('en-US');
    if (live.doing === 'think') return live.size ? `Thinking · ${n(live.size)} tokens` : 'Thinking';
    if (live.doing === 'text') return 'Writing the reply';
    if (live.doing === 'tool') {
      const t = String(live.tool || '');
      const what = /^(Bash|BashOutput|Monitor)$/.test(t) ? 'Writing a command' : /^(Edit|MultiEdit|NotebookEdit)$/.test(t) ? 'Writing an edit'
        : t === 'Write' ? 'Writing a file' : `Calling ${t.replace(/^mcp__[^_]+__/, '') || 'a tool'}`;
      return what + (live.size ? ` · ${n(live.size)} characters` : '');
    }
    const done = new Set((items || []).filter((it) => it.k === 'result').map((it) => it.id));
    const tool = (items || []).findLast((it) => it.k === 'tool');
    return tool && !done.has(tool.id) ? `Running ${tool.name}` : verb;
  }

  // btwStreamed: the text the turn is writing (its live row's), without its closing Outcome line, until the transcript
  // has it among items ('' then)
  function btwStreamed(live, items) {
    const s = btwOutcome(String(live?.text || '').trim()), head = s.slice(0, 200);
    return s && !(items || []).some((it) => it.k === 'text' && String(it.text).slice(0, 200) === head) ? s : '';
  }

  // btwClamp: a popover's top-left corner (x, y) for its size (w, h), kept m px inside a vw x vh view; its header is
  // never above the view's top, so it can always be grabbed again
  const btwClamp = (x, y, w, h, vw, vh, m = 8) => [Math.round(Math.min(Math.max(m, x), vw - w - m)), Math.round(Math.max(m, Math.min(y, vh - h - m)))];
  // btwFit: the size [w, h] the owner dragged a popover to (s = {w, h}), at least 288 x 192 px and no bigger than the
  // view to the right of and below (left, top), less m px; null for none (or a bad stored value): the default size
  const btwFit = (s, left, top, vw, vh, m = 8) => (Number.isFinite(s?.w) && Number.isFinite(s?.h)
    ? [Math.round(Math.max(288, Math.min(s.w, vw - left - m))), Math.round(Math.max(192, Math.min(s.h, vh - top - m)))] : null);

  if (typeof module === 'object' && module.exports) module.exports = { btwEntries, btwEntryHTML, btwDoing, btwStreamed, btwAgo, btwInitials, btwCount, btwOutcome, btwClamp, btwFit };

  if (typeof window === 'object') {
    let P = null; // the open popover: { el, id, thread, items, v, live, liveSig, entries, anchor, context, ctx, at, below, beside, onChange, start, onClose, pending, err, note, dkey, busy, loaded, timer, tick }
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

    // the model and effort the owner picked for threads, from the main chat's lists (app.js MODELS and EFFORTS; btw.go
    // refuses any other), kept in this browser. Until they pick: Sonnet 5.5, at Claude Code's default effort. A side
    // thread is a scoped question or change; on the pane's own Fable a comment took 180 s (docs/btw.md).
    const PICK = 'btwModel', DEF = 'claude-sonnet-5-5';
    let picked = null; // this page's pick, when localStorage can't keep it
    function pick() {
      let p = picked;
      if (!p) try { p = JSON.parse(localStorage.getItem(PICK) || 'null'); } catch { /* a bad value: the default */ }
      const ok = (list, v) => typeof list === 'object' && list.some((x) => (Array.isArray(x) ? x[0] : x) === v);
      return { model: ok(typeof MODELS === 'object' ? MODELS : null, p?.model) ? p.model : DEF,
        effort: ok(typeof EFFORTS === 'object' ? EFFORTS : null, p?.effort) ? p.effort : '' };
    }
    function setPick(p) {
      picked = p;
      try { localStorage.setItem(PICK, JSON.stringify(p)); } catch { /* private mode: this page keeps it */ }
    }
    const mname = (id) => (typeof modelName === 'function' ? modelName(id) : id);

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
      return (await post('/api/btw', { key: ctx.key, session: ctx.session, pane: ctx.pane, anchor, text, ...pick(), ...(context ? { context } : {}) })).thread;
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
      else if (t?.state === 'failed') html = `<span class="bad">${t.error === 'stopped by the owner' ? 'You stopped Claude. Retry carries on from where it was.' : `Claude couldn’t reply: ${esc(t.error || 'unknown error')}`}</span><button class="btn btw-retry" type="button">Retry</button>`;
      else if (P.note) html = `<span>${esc(P.note)}</span>`;
      else if (t?.state === 'resolved') html = `<span>${icn('check-circle')}Resolved. A reply reopens it.</span>`;
      if (s.dataset.h !== html) { s.innerHTML = html; s.dataset.h = html; } // a poll never swaps Retry from under the pointer
      s.hidden = !html;
    }

    // work draws a reply as the main chat draws a turn (app.js chatHTML: thinking, tool calls with what they touched,
    // folded under one line once it is done, the text and the files it changed); the reply under way also gets the text
    // it is writing and the live row: what it is doing and for how long (chatHTML's own live row is hidden, btw.css)
    function work(e) {
      const its = e.items;
      const h = its.length && typeof chatHTML === 'function'
        ? chatHTML({ state: e.live ? 'working' : 'idle' }, { key: 'btw:' + P.id, items: its, before: 0, seen: 0 }).split(CHUNK).join('')
        : its.filter((it) => it.k === 'text').map((it) => `<div class="btw-et md">${mdHTML(it.text)}</div>`).join('');
      if (!e.live) return h;
      const s = btwStreamed(P.live, its), since = (P.live?.since || P.thread?.updated || Date.now()) / 1000;
      const seed = typeof seedOf === 'function' ? seedOf(P.id + since) : 0, verb = typeof VERBS === 'object' ? VERBS[seed % VERBS.length] : 'Working';
      return h + (s ? `<div class="msg-a btw-stream"><div class="md">${mdHTML(s)}</div></div>` : '') +
        `<div class="live btw-live" role="status">${typeof ORBS === 'object' ? ORBS[(seed >>> 8) % ORBS.length] : ''}` +
        `<span class="t-shimmer" data-text="${esc(btwDoing(P.live, its, verb))}…">${esc(btwDoing(P.live, its, verb))}…</span>` +
        `<span class="live-t" data-since="${since}">${clock(since)}</span></div>`;
    }
    const clock = (since) => (typeof elapsed === 'function' ? elapsed(since) : '');

    // the entries, each in its own element: one whose HTML is what it was is kept as it is (a reply streaming in
    // redraws itself only; open folds, a selection and the replies above it stay)
    function paintConv() {
      const conv = P.el.querySelector('.btw-conv');
      const atEnd = conv.scrollHeight - conv.scrollTop - conv.clientHeight < 40;
      const now = Date.now() / 1000;
      const es = btwEntries(P.items, P.pending, now);
      if (running()) { // the reply under way, from before its first word
        if (es.at(-1)?.who === 'claude') es.at(-1).live = true;
        else es.push({ who: 'claude', t: now, t0: now, model: P.live?.model || P.thread?.model || pick().model, items: [], live: true });
      }
      P.entries = es;
      let parts = es.map((e, i) => `<div class="btw-x" data-e="${i}">${btwEntryHTML(e, { me: me || 'Y', now, mdf: mdHTML, work, name: mname })}</div>`);
      if (!parts.length && P.id && !P.loaded) parts = ['<div class="btw-wait">Loading the thread…</div>'];
      const old = [...conv.children];
      parts.forEach((h, i) => {
        if (old[i]?.btwHTML === h) return;
        const t = document.createElement('template');
        t.innerHTML = h;
        const n = t.content.firstElementChild;
        n.btwHTML = h;
        if (old[i]) old[i].replaceWith(n); else conv.append(n);
        window.CPC?.enhance?.(n, { chat: 'claude', ...P.ctx });
      });
      for (const n of old.slice(parts.length)) n.remove();
      conv.hidden = !parts.length;
      if (atEnd) conv.scrollTop = conv.scrollHeight;
      paintSend();
    }

    // the send arrow: live when there is something to send and Claude is not replying (the box stays typable); while
    // a turn runs it is Stop, as the main chat's is
    function paintSend() {
      const box = P.el.querySelector('.btw-in'), b = P.el.querySelector('.btw-send');
      if (!box || !b) return;
      const stop = !!P.id && !P.busy && P.thread?.state === 'running';
      if (b.dataset.stop !== String(stop)) {
        b.dataset.stop = String(stop);
        b.innerHTML = icn(stop ? 'stop-f' : 'arrow-up');
        b.classList.toggle('stop', stop);
        b.title = stop ? 'Stop Claude' : 'Send (Enter)';
        b.setAttribute('aria-label', stop ? 'Stop' : 'Send');
      }
      b.disabled = !stop && (running() || !box.value.trim());
      P.el.querySelector('.btw-comp').classList.toggle('wait', running());
    }

    // the model pill: the picked model's name and its effort as the main chat's five bars
    function pillHTML() {
      const s = pick(), lvl = (typeof EFFORTS === 'object' ? EFFORTS : []).indexOf(s.effort || 'high');
      return `<span class="btw-mpt">${esc(mname(s.model))}</span><span class="pbars" aria-hidden="true">${[0, 1, 2, 3, 4].map((i) => `<i${i <= lvl ? ' class="on"' : ''}></i>`).join('')}</span>`;
    }
    // the model menu: the main chat's (its four models, then the effort slider), for this thread's next turns
    function models(open) {
      const box = P?.el.querySelector('.btw-models'), btn = P?.el.querySelector('.btw-mp');
      if (!box) return;
      box.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
      if (!open) return;
      const s = pick();
      box.innerHTML = `<div class="mp-list">${(typeof MODELS === 'object' ? MODELS : []).map(([id, name, d]) =>
        `<button type="button" class="mp-o${s.model === id ? ' on' : ''}" data-btwmodel="${esc(id)}" title="${esc(d)}"><span>${esc(name)}</span>${s.model === id ? icn('check') : ''}</button>`).join('')}</div>` +
        '<div class="mp-eff"><div class="mp-eh"><span class="mp-l">Effort</span><span class="mp-v"></span></div><div class="eff"></div></div>' +
        '<div class="mp-n">For this thread’s next reply</div>';
      if (typeof effSlider !== 'function') return;
      effSlider(box.querySelector('.eff'), {
        efforts: EFFORTS,
        show: (lv) => { box.querySelector('.mp-v').textContent = EFF_NAMES[lv] || lv; },
        commit: (lv) => { setPick({ ...pick(), effort: lv }); btn.innerHTML = pillHTML(); },
      }).set(s.effort || 'high', mname(s.model));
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
        `<button class="mpill btw-mp" type="button" title="Model and effort for this thread" aria-haspopup="true" aria-expanded="false">${pillHTML()}</button>` +
        `<button class="btw-send" type="button" title="Send (Enter)" aria-label="Send">${icn('arrow-up')}</button></div>` +
        '<div class="cmds models btw-models" hidden></div></div><div class="btw-size" title="Drag to resize" aria-hidden="true"></div>';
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
    // sized: every popover opens at the size the owner last dragged one to (the corner, .btw-size), kept in the view;
    // the stylesheet's size before that, and always on a phone (a bottom sheet)
    const SIZE = 'btwSize';
    function sized(el) {
      let s = null;
      try { s = JSON.parse(localStorage.getItem(SIZE) || 'null'); } catch { /* a bad value: the default size */ }
      const f = !phone() && btwFit(s, 8, 8, innerWidth, innerHeight);
      Object.assign(el.style, f ? { width: `${f[0]}px`, height: `${f[1]}px`, maxWidth: 'none', maxHeight: 'none' } : { width: '', height: '', maxWidth: '', maxHeight: '' });
    }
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
    // A drag on its corner (.btw-size) resizes it the same way, and the size is kept for the next popovers too.
    document.addEventListener('pointerdown', (e) => {
      const el = e.target.closest?.('.btw-pop');
      if (el && e.target.closest('.btw-size') && !e.button && !phone()) {
        e.preventDefault();
        const r = el.getBoundingClientRect(), x0 = e.clientX, y0 = e.clientY;
        let f = null;
        el.setPointerCapture?.(e.pointerId);
        document.body.classList.add('btw-sizing');
        el.dataset.moved = '1'; // it stays where it is while it grows
        const move = (ev) => {
          f = btwFit({ w: r.width + ev.clientX - x0, h: r.height + ev.clientY - y0 }, r.left, r.top, innerWidth, innerHeight);
          Object.assign(el.style, { width: `${f[0]}px`, height: `${f[1]}px`, maxWidth: 'none', maxHeight: 'none' });
        };
        const up = () => {
          for (const [t, fn] of [['pointermove', move], ['pointerup', up], ['pointercancel', up]]) el.removeEventListener(t, fn);
          document.body.classList.remove('btw-sizing');
          if (f) try { localStorage.setItem(SIZE, JSON.stringify({ w: f[0], h: f[1] })); } catch { /* private mode: this popover keeps it */ }
          el.querySelector('.btw-in')?.focus({ preventScroll: true });
        };
        for (const [t, fn] of [['pointermove', move], ['pointerup', up], ['pointercancel', up]]) el.addEventListener(t, fn);
        return;
      }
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
    addEventListener('resize', () => document.querySelectorAll('.btw-pop').forEach((el) => { sized(el); keep(el); }));

    // poll reads the thread: every 0.7 s while a turn runs (its live row, and its reply as the transcript grows), every
    // 10 s otherwise, only while the popover is open. It sends the transcript's version it has (v): the items come
    // again only when the fork changed.
    async function poll() {
      const p = P;
      if (!p?.id) return;
      clearTimeout(p.timer);
      if (!document.hidden) {
        try {
          const r = await api(`/api/btw?id=${encodeURIComponent(p.id)}${p.v ? '&v=' + encodeURIComponent(p.v) : ''}`);
          if (P !== p) return;
          if (r.status === 200) {
            const was = p.thread?.state, first = !p.loaded, live = JSON.stringify(r.live || null);
            got(p, r.thread);
            p.anchor ||= r.thread.anchor; // opened by id: the header learns what the thread is about
            p.err = '';
            p.loaded = true;
            if (r.thread.state !== 'running') p.pending = '';
            const grew = !!r.items || live !== p.liveSig;
            if (r.items) { p.items = r.items; p.v = r.v; }
            p.live = r.live || null;
            p.liveSig = live;
            if (first || was !== r.thread.state) paint(); // its header and buttons follow the state
            else if (grew) { paintConv(); place(); }
          } else if (r.status === 404) { p.err = 'This thread was deleted.'; p.loaded = true; paintConv(); } else p.err = r.error || `HTTP ${r.status}`;
        } catch { /* offline: the next tick tries again */ }
        paintStatus();
      }
      p.timer = setTimeout(poll, p.thread?.state === 'running' ? 700 : 10000);
    }

    async function send(text) {
      const p = P;
      p.pending = text;
      p.err = p.note = '';
      p.busy = true;
      paintConv();
      paintStatus();
      try {
        if (p.id) got(p, (await post('/api/btw/reply', { id: p.id, text, ...pick() })).thread);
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

    // halt stops the turn under way (Stop): it ends failed, with Retry
    async function halt() {
      const p = P;
      if (p?.id && (await act('/api/btw/stop', { id: p.id })) && P === p) poll();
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
      sized(el);
      const dkey = typeof D === 'object' ? D.key : null;
      const base = !ctx?.key || ctx.key === dkey ? drawerCtx() : {}; // another pane's ctx never borrows the drawer's send
      P = { el, id: id || thread?.id || '', thread: thread || null, items: [], anchor: anchor || thread?.anchor || null, context: context || '',
        ctx: { ...base, ...ctx }, at, below, beside, onChange, start, onClose, pending: String(pending || ''), err: '', note: '', v: '', live: null, liveSig: 'null', entries: [], dkey, loaded: false };
      let n = 0;
      P.tick = setInterval(() => { // the live row's timer runs; the times move on
        if (gone()) return close();
        for (const t of el.querySelectorAll('.live-t[data-since]')) t.textContent = clock(+t.dataset.since);
        if (++n % 150 === 0) paintConv();
      }, 200);
      el.addEventListener('click', async (e) => {
        const b = e.target.closest('button');
        if (!P) return;
        if (!b || !b.closest('.btw-menu, .btw-more')) menu(false);
        if (!e.target.closest('.btw-models, .btw-mp')) models(false);
        const of = e.target.closest('[data-openfile]'); // the reply's work, as in the main chat: a file opens in its viewer
        if (of && typeof openFile === 'function') { e.preventDefault(); return openFile(of.dataset.openfile); }
        if (!b) return;
        const its = P.entries?.[+b.closest('.btw-x')?.dataset.e]?.items || [];
        if (b.dataset.copyi !== undefined) return copy(its[+b.dataset.copyi]?.text || '', b);
        if (b.dataset.copyid) return copy(its.find((it) => it.k === 'result' && it.id === b.dataset.copyid)?.text || '', b);
        if (b.classList.contains('cb-copy')) return copy(b.closest('.cb')?.querySelector('code')?.textContent || '', b);
        if (b.dataset.quotei !== undefined) { // into the Reply box, as a quote
          const box = P.el.querySelector('.btw-in');
          box.value = String(its[+b.dataset.quotei]?.text || '').split('\n').map((l) => '> ' + l).join('\n') + '\n\n' + box.value;
          grow(box); paintSend(); box.focus();
          return;
        }
        if (b.dataset.btwmodel) {
          setPick({ ...pick(), model: b.dataset.btwmodel });
          P.el.querySelector('.btw-mp').innerHTML = pillHTML();
          return models(true);
        }
        if (b.classList.contains('btw-mp')) return models(P.el.querySelector('.btw-models').hidden);
        if (b.classList.contains('btw-x')) close();
        else if (b.classList.contains('btw-more')) menu(P.el.querySelector('.btw-menu').hidden);
        else if (b.dataset.m) onMenu(b.dataset.m, b);
        else if (b.classList.contains('btw-resolve')) { const t = await act('/api/btw/resolve', { id: P.id }); if (t && P) { got(P, t); close(); } }
        else if (b.classList.contains('btw-retry')) { const t = await act('/api/btw/reply', { id: P.id, retry: true, ...pick() }); if (t && P) { got(P, t); paint(); poll(); } }
        else if (b.classList.contains('btw-send')) { if (b.classList.contains('stop')) halt(); else submit(P.el.querySelector('.btw-in')); }
      });
      // a fold opened in a reply stays open as the reply is drawn again (the main chat keeps them in D.openTools too)
      el.addEventListener('toggle', (e) => { const id = e.target.dataset?.id; if (id && typeof D === 'object') e.target.open ? D.openTools.add(id) : D.openTools.delete(id); }, true);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (!P.el.querySelector('.btw-menu').hidden) { menu(false); P.el.querySelector('.btw-more').focus(); }
          else if (!P.el.querySelector('.btw-models').hidden) { models(false); P.el.querySelector('.btw-mp').focus(); } else close();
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
