'use strict';
// btw.js: side threads ("btw") on a Claude pane, the page side of btw.go. A comment on something the owner reviews
// (lines of code, a mark on a page, a quote) runs in a fork of the pane's Claude session; its replies come back here,
// in a popover beside what it is about, so a side conversation never touches the main chat. Publishes
// window.BTW = { open, start, list }:
//   BTW.open({id | thread, anchor, ctx, at, below, onChange})
//                                             the popover at a DOMRect: a thread's conversation, or (no id) a new
//                                             comment on anchor; Enter starts the thread. below: an element it never
//                                             covers when it goes above at. onChange(thread) runs each time the
//                                             popover learns the thread's state (a pin or a gutter marker follows it
//                                             without waiting for its own poll)
//   BTW.start(anchor, text, ctx) → thread     POST /api/btw
//   BTW.list(path) → [thread]                 GET /api/btw/list, newest first
// ctx is the chat's ({key, session, pane, send(text)}); without one, the open drawer's, frozen when the popover
// opens. The popover closes when that drawer closes, shows another pane, or the PIN screen comes up.
{
  let P = null; // the open popover: { el, id, thread, items, anchor, ctx, at, below, onChange, pending, timer, tick, sig, dkey }

  // got: the server's latest copy of p's thread; the opener hears of it (onChange) when its state moved
  function got(p, t) {
    const was = p.thread;
    p.thread = t;
    if (t && (!was || was.state !== t.state || was.turns !== t.turns)) try { p.onChange?.(t); } catch { /* the opener's problem */ }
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

  // canSend: Send to main chat goes to the thread's own pane only (a thread opened by id over another pane's chat must
  // not post there)
  const canSend = () => !!(P.thread && P.ctx.send && (!P.ctx.key || P.ctx.key === P.thread.key));

  // where: the anchor as one line: path:L3-8, or the path and the quote
  function where(a) {
    if (!a) return '';
    const p = typeof tilde === 'function' ? tilde(a.path) : a.path;
    if (a.kind === 'lines' && a.from) return `${p}:L${a.from}${a.to > a.from ? '-' + a.to : ''}`;
    if (a.quote) return `${p} “${a.quote.replace(/\s+/g, ' ').slice(0, 80)}${a.quote.length > 80 ? '…' : ''}”`;
    return p;
  }

  async function start(anchor, text, ctx) {
    ctx = { ...drawerCtx(), ...ctx };
    return (await post('/api/btw', { key: ctx.key, session: ctx.session, pane: ctx.pane, anchor, text })).thread;
  }

  async function list(path) {
    const r = await api('/api/btw/list?path=' + encodeURIComponent(path));
    if (r.status !== 200) throw new Error(r.error || `HTTP ${r.status}`);
    return r.threads || [];
  }

  // markdown through the component registry when it is on the page
  const mdHTML = (t) => (window.CPC?.md ? CPC.md(t, { chat: 'claude', ...P.ctx }, { files: false }) : md(t));

  // itemHTML draws one chat item; failed: the ids of tool calls whose result was an error (a refused edit changed nothing)
  function itemHTML(it, failed) {
    switch (it.k) {
      case 'user': return `<div class="msg-u"><div class="bubble">${esc(it.text)}</div></div>`;
      case 'text': return `<div class="btw-a md">${mdHTML(it.text)}</div>`;
      case 'tool':
        if (!it.diff) return `<div class="btw-tool">${ic('code')}<span>${esc(it.name)}</span><code>${esc(it.text || it.path || '')}</code></div>`;
        return failed.has(it.id)
          ? `<div class="btw-tool">${ic('pen')}<span>Edit refused</span><code>${esc(tilde(it.path))}</code></div>`
          : `<div class="btw-tool">${ic('pen')}<span>Edited</span><code>${esc(tilde(it.path))}</code><b class="add">+${it.add || 0}</b><b class="del">−${it.del || 0}</b></div>`;
    }
    return '';
  }

  const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  function statusHTML() {
    const t = P.thread;
    if (P.err) return `<span class="bad">${esc(P.err)}</span>`;
    if (!t) return P.busy ? shim('Starting the thread…') : 'A side thread with this chat’s Claude: it sees the whole session, the main chat stays as it is.';
    switch (t.state) {
      case 'running': return shim(`working… ${clock(Date.now() - t.updated)}`);
      case 'failed': return `<span class="bad">Failed: ${esc(t.error || 'unknown error')}</span><button class="btn btw-retry" type="button">Retry</button>`;
      case 'resolved': return 'Resolved · a reply reopens it';
    }
    return `Replied · ${t.turns} turn${t.turns === 1 ? '' : 's'}${t.cost ? ' · $' + t.cost.toFixed(t.cost < 0.1 ? 3 : 2) : ''}`;
  }

  function paintStatus() { if (P) P.el.querySelector('.btw-status').innerHTML = statusHTML(); }

  function paintConv() {
    const conv = P.el.querySelector('.btw-conv');
    const atEnd = conv.scrollHeight - conv.scrollTop - conv.clientHeight < 40;
    const failed = new Set(P.items.filter((it) => it.k === 'result' && it.err).map((it) => it.id));
    let html = P.items.map((it) => itemHTML(it, failed)).join('');
    if (P.pending && !P.items.some((it) => it.k === 'user' && it.text === P.pending.trim())) {
      html += `<div class="msg-u sending"><div class="bubble">${esc(P.pending)}</div></div>`;
    }
    conv.innerHTML = html || `<div class="btw-empty">${esc(P.id ? 'Waiting for the thread…' : 'Ask about this, or ask for a change.')}</div>`;
    window.CPC?.enhance?.(conv, { chat: 'claude', ...P.ctx });
    if (atEnd) conv.scrollTop = conv.scrollHeight;
  }

  function paint() {
    const live = !!P.thread;
    const box = P.el.querySelector('.btw-in'), draft = box?.value || '', typing = !!box && document.activeElement === box;
    P.el.innerHTML = `<div class="btw-head"><span class="btw-where" title="${esc(P.anchor?.path || '')}">${ic('comment')}<span>${esc(where(P.anchor))}</span></span>` +
      `<button class="btw-x" type="button" aria-label="Close">${ic('xmark')}</button></div>` +
      `<div class="btw-conv"></div><div class="btw-status"></div>` +
      `<textarea class="btw-in" rows="2" placeholder="${live ? 'Reply' : 'Comment'}… (Enter sends, Shift+Enter: new line)"></textarea>` +
      `<div class="btw-acts"><button class="btn btw-resolve" type="button"${live ? '' : ' disabled'}>Resolve</button>` +
      `<button class="btn btw-main" type="button"${canSend() ? '' : ' disabled'}>Send to main chat</button></div>`;
    const nb = P.el.querySelector('.btw-in'); // a repaint keeps what was being typed
    nb.value = draft;
    if (typing) nb.focus({ preventScroll: true });
    paintConv();
    paintStatus();
    place();
  }

  // place: under the anchor's rect, or above it when there is no room, always inside the viewport. Above means under
  // P.below too (an element it must leave clear, such as the code editor's bar with Accept and Reject); with no room
  // there either, it sits at the foot of the view. A hidden or removed element measures 0, so it limits nothing.
  function place() {
    const m = 8, w = P.el.offsetWidth, h = P.el.offsetHeight;
    const r = P.at || { left: (innerWidth - w) / 2, top: innerHeight / 3, bottom: innerHeight / 3 };
    const lo = (P.below?.getBoundingClientRect().bottom || 0) + m;
    let y = r.bottom + m;
    if (y + h > innerHeight - m) y = r.top - h - m >= lo ? r.top - h - m : innerHeight - h - m;
    P.el.style.left = `${Math.round(Math.min(Math.max(m, r.left), innerWidth - w - m))}px`;
    P.el.style.top = `${Math.round(Math.max(m, Math.min(y, innerHeight - h - m)))}px`; // an anchor below the view too
  }

  // poll reads the thread: every 1.5 s while a turn runs, every 10 s otherwise, only while the popover is open
  async function poll() {
    const p = P;
    if (!p?.id) return;
    clearTimeout(p.timer);
    if (!document.hidden) {
      try {
        const r = await api('/api/btw?id=' + encodeURIComponent(p.id));
        if (P !== p) return;
        if (r.status === 200) {
          const sig = JSON.stringify(r.items);
          const was = p.thread?.state;
          got(p, r.thread);
          p.anchor ||= r.thread.anchor; // opened by id: the header learns what the thread is about
          p.err = '';
          if (r.thread.state !== 'running') p.pending = '';
          if (sig !== p.sig || was !== r.thread.state) { p.items = r.items || []; p.sig = sig; paintConv(); place(); }
          if (!was) paint(); // a new thread: its buttons come alive
        } else p.err = r.error || `HTTP ${r.status}`;
      } catch { /* offline: the next tick tries again */ }
      paintStatus();
    }
    p.timer = setTimeout(poll, p.thread?.state === 'running' ? 1500 : 10000);
  }

  async function send(text) {
    const p = P;
    p.pending = text;
    p.err = '';
    p.busy = true;
    paintConv();
    paintStatus();
    try {
      if (p.id) got(p, (await post('/api/btw/reply', { id: p.id, text })).thread);
      else { got(p, await start(p.anchor, text, p.ctx)); p.id = p.thread.id; }
    } catch (e) {
      p.err = e.message;
      p.pending = '';
      p.el.querySelector('.btw-in').value ||= text; // not sent: the text goes back in the box
    }
    p.busy = false;
    if (P !== p) return;
    paint();
    poll();
  }

  async function act(path, body) {
    try { return (await post(path, body)).thread; } catch (e) { if (P) { P.err = e.message; paintStatus(); } }
  }

  // sendMain hands the thread to the main chat: the comment and the latest reply, as the owner's message. ctx.send
  // answering false (or a promise of false, or throwing) means it did not go, and the status says so.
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
    if (ok === false) paintStatus(); else p.el.querySelector('.btw-status').textContent = 'Sent to the main chat.';
  }

  function close() {
    if (!P) return;
    clearTimeout(P.timer);
    clearInterval(P.tick);
    P.el.remove();
    P = null;
  }

  function open({ id, thread, anchor, ctx, at, below, onChange } = {}) {
    close();
    const el = Object.assign(document.createElement('div'), { className: 'btw-pop' });
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Side thread');
    document.body.append(el);
    const dkey = typeof D === 'object' ? D.key : null;
    const base = !ctx?.key || ctx.key === dkey ? drawerCtx() : {}; // another pane's ctx never borrows the drawer's send
    P = { el, id: id || thread?.id || '', thread: thread || null, items: [], anchor: thread?.anchor || anchor || null,
      ctx: { ...base, ...ctx }, at, below, onChange, pending: '', err: '', sig: '', dkey };
    P.tick = setInterval(() => { if (gone()) close(); else if (P.thread?.state === 'running') paintStatus(); }, 1000);
    el.addEventListener('click', async (e) => {
      const b = e.target.closest('button');
      if (!b || !P) return;
      if (b.classList.contains('btw-x')) close();
      else if (b.classList.contains('btw-resolve')) { const t = await act('/api/btw/resolve', { id: P.id }); if (t && P) { got(P, t); close(); } }
      else if (b.classList.contains('btw-main')) sendMain();
      else if (b.classList.contains('btw-retry')) { const t = await act('/api/btw/reply', { id: P.id, retry: true }); if (t && P) { got(P, t); paintStatus(); poll(); } }
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
      if (e.target.matches('.btw-in') && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        const text = e.target.value.trim();
        if (!text || P.busy) return;
        e.target.value = '';
        send(text);
      }
    });
    el.addEventListener('input', (e) => { // the reply box grows with what is typed, up to its max-height
      if (!e.target.matches('.btw-in')) return;
      e.target.style.height = 'auto';
      e.target.style.height = `${e.target.scrollHeight}px`;
    });
    paint();
    if (P.id) poll();
    el.querySelector('.btw-in').focus({ preventScroll: true });
  }

  window.BTW = { open, start, list };
}
