// An artefact beside the chat: an agent's HTML page opened from JARVIS (Main) or a terminal's chat shows in a panel
// on the right, with the browser's annotate tools in its header: comment (a pin), highlight text, draw, arrow, box,
// text. The marks live in the page (review.js, injected by /api/fs/raw?review=1) and are kept in
// "<page>.comments.json"; they go to the chat it was opened from when you send them (asAsk), and the agent answers
// on the page by appending to a mark's "replies" in that file. The panel watches both files (their X-Mtime, every
// 1.5 s): it reloads the page the moment the agent rewrites it, at the same scroll, and merges the agent's replies
// in live. Saves are three-way merges (mergeMarks), never a blind overwrite of what the agent wrote meanwhile.
// It belongs to the chat it was opened from: switch to another chat and it closes.
// In a Claude pane's chat (btw.js on the page) a mark is a side thread instead (asBtw): each new mark, and the
// selection's Ask, starts a fork of that pane's Claude on it, whose answers come back in a popover at the pin, so a
// question or a small change never goes through the main chat. The mark keeps the thread's id ("thread"), its pin
// shows the thread's state, and resolving the thread resolves the mark. J.A.R.V.I.S (Main) keeps the chat route.
// AS.base: the marks as last loaded from or saved to disk, and AS.cmt that file's X-Mtime ('0': no file yet);
// AS.shown: the marks the page last showed us (or we last gave it); AS.q: loads and saves, one at a time.
// btw: AS.threads, the side threads on this page by id (BTW.list); AS.tstate, each threaded mark's pin state as last
// seen; AS.starting, the marks whose thread is being started.
const AS = { here: 0, path: '', title: '', ctx: null, marks: [], base: [], cmt: '0', shown: [], q: Promise.resolve(), watching: false, tool: '', mtime: '', y: 0, busy: false, timer: 0, pending: false, sending: false,
  threads: {}, tstate: {}, tsig: '', starting: new Set(), listing: false, tick: 0 };
const asRaw = (p, review) => '/api/fs/raw?path=' + encodeURIComponent(p) + (review ? '&review=1' : '');
const AS_TOOLS = [['pin', 'comment', 'Comment: click anywhere on the page'], ['hl', 'pen', 'Highlight: select text, say what to change'],
  ['pen', 'brush', 'Draw'], ['arrow', 'arrow-up-right', 'Arrow'], ['box', 'br-rect', 'Box'], ['text', 'text', 'Text on the page']];

// asKeepPress: a panel opening beside a chat narrows it, its messages rewrap taller and the scroll would leave the
// block the owner just pressed (a snap's "Open beside chat", a file card) off screen: once the layout settles, and
// again after the components above it have refitted (a card's zoom, a snap's frame height), it is brought back into
// view. Only a press of the last second counts: a page that opens by itself (an artefact's auto-open) moves nothing.
let asPress = { el: null, t: 0 };
if (typeof document === 'object') document.addEventListener('pointerdown', (e) => { asPress = { el: e.target, t: performance.now() }; }, true); // node --test loads this file too
function asKeepPress() {
  const el = performance.now() - asPress.t < 1000 && asPress.el?.closest?.('.drawer, main');
  if (!el) return;
  const at = asPress.el.closest('figure.cpc, .fcard') || asPress.el, back = () => at.isConnected && at.scrollIntoView({ block: 'nearest' });
  requestAnimationFrame(back);
  setTimeout(back, 400);
}

// ctx: {kind: 'pane', key, session, pane} | {kind: 'main'}
function artSide(path, title, ctx) {
  if (window.SIDETABS?.art(path, title, ctx)) return; // a pane chat's page opens as a tab beside it (web/parts/sidetabs.js)
  asKeepPress();
  let el = $('#art-side');
  if (!el) {
    document.body.insertAdjacentHTML('beforeend', `<aside id="art-side" class="art-side" aria-label="Artefact"><div class="as-grip" role="separator" aria-orientation="vertical" aria-label="Drag to resize; double-click to reset" title="Drag to resize · double-click to reset"></div><button type="button" class="as-strip" data-as="show" title="Show the artefact" aria-label="Show the artefact">${ic('angle-left')}<span></span></button><header class="as-h"></header><div class="as-tools" role="toolbar" aria-label="Annotate"></div><div class="as-list" hidden></div><div class="as-body"></div></aside>`);
    el = $('#art-side');
    el.addEventListener('click', asClick);
    asGrip($('.as-grip', el));
  }
  asSize(store.get('artW', ''), '');
  Object.assign(AS, { path, title: title || path.split('/').pop(), ctx, marks: [], base: [], cmt: '0', shown: [], q: Promise.resolve(), watching: false, tool: '', y: 0, busy: false, pending: false, mtime: '',
    threads: {}, tstate: {}, tsig: '', starting: new Set(), listing: false, tick: 0 });
  el.hidden = false;
  document.body.classList.add('art-open');
  asHead();
  $('.as-list', el).hidden = true;
  $('.as-ask', el)?.remove(); // the last page's question
  $('.as-body', el).innerHTML = `<iframe class="as-f" allow="clipboard-write" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" src="${esc(asRaw(path, true))}" title="${esc(AS.title)}"></iframe>`;
  clearInterval(AS.timer); clearInterval(AS.here);
  AS.timer = setInterval(asWatch, 1500);
  AS.here = setInterval(asHere, 250);
  asWatch();
}
function artSideClose() {
  clearInterval(AS.timer); clearInterval(AS.here);
  document.body.classList.remove('art-max', 'art-min');
  AS.path = '';
  const el = $('#art-side');
  if (el) { el.hidden = true; $('.as-body', el).innerHTML = ''; }
  document.body.classList.remove('art-open');
}
const asTo = () => AS.ctx?.kind === 'pane' ? (findPane(AS.ctx.session, AS.ctx.pane)?.tb?.name || AS.ctx.key) : 'Main JARVIS';
// marks are side threads: a pane's chat whose pane runs Claude (only Claude sessions fork), with btw.js on the page
const asBtw = () => AS.ctx?.kind === 'pane' && !!window.BTW && findPane(AS.ctx.session, AS.ctx.pane)?.p.kind === 'claude';
// the marks still to send: open, and not a side thread's (that went to its thread; its popover's "Send to main chat"
// sends it on), nor one whose thread is starting (it goes to the chat only if that fails)
const asOpen = () => AS.marks.filter((m) => !m.done && !m.thread && !AS.starting.has(m.id));
function asHead() {
  const el = $('#art-side'), n = asOpen().length, max = document.body.classList.contains('art-max'), open = AS.marks.filter((m) => !m.done).length;
  $('.as-strip span', el).textContent = AS.title;
  $('.as-h', el).innerHTML = `${ic('pen-tool')}<div class="as-t"><b title="${esc(AS.path)}">${esc(AS.title)}</b><span>${asBtw() ? 'Each comment is a side thread with ' + esc(asTo()) : 'Comments go to ' + esc(asTo()) + ' when you send them'}</span></div>` +
    `<span class="as-new"${AS.pending ? '' : ' hidden'}><button type="button" class="btn sm" data-as="reload">${ic('refresh')}New version</button></span>` +
    `<button type="button" class="icon-btn ghost sm" data-as="min" title="Hide: the chat takes the screen" aria-label="Hide the artefact">${ic('angle-right')}</button>` +
    `<button type="button" class="icon-btn ghost sm" data-as="max" title="${max ? 'Back beside the chat' : 'Full screen'}" aria-label="${max ? 'Back beside the chat' : 'Full screen'}">${ic(max ? 'minimize' : 'maximize')}</button>` +
    `<a class="icon-btn ghost sm" href="${esc(asRaw(AS.path))}" target="_blank" rel="noopener" title="Open in a tab" aria-label="Open in a tab">${ic('arrow-up-right')}</a>` +
    `<button type="button" class="icon-btn ghost sm" data-as="close" title="Close" aria-label="Close">${IC.x}</button>`;
  $('.as-tools', el).innerHTML = AS_TOOLS.map(([k, i, l]) => `<button type="button" data-tool="${k}" title="${l}" aria-label="${l}" aria-pressed="${AS.tool === k}">${ic(i)}</button>`).join('') +
    `<span class="as-sep"></span><button type="button" class="as-cnt" data-as="list" aria-pressed="${!$('.as-list', el).hidden}" title="Your marks">${open} open</button>` +
    (n && !AS.sending ? `<span class="spacer"></span><button type="button" class="as-send" data-as="send">${ic('direct-send')}<span>Send ${n}</span></button>` : '');
}
function asList() {
  const box = $('#art-side .as-list');
  box.innerHTML = AS.marks.length ? AS.marks.map((m, i) => `<button type="button" class="as-it${m.done ? ' done' : ''}" data-mark="${esc(m.id)}"><span class="n">${i + 1}</span><span class="as-b"><span>${esc(m.text || '(a drawing)')}</span><small>${esc(m.quote ? '“' + m.quote + '”' : m.target || '')}</small></span></button>`).join('')
    : '<div class="empty">Pick a tool above and mark the page.</div>';
}
async function asClick(e) {
  const t = e.target.closest('[data-tool]');
  if (t) { AS.tool = AS.tool === t.dataset.tool ? '' : t.dataset.tool; asPost({ op: 'tool', tool: AS.tool }); return asHead(); }
  const mk = e.target.closest('[data-mark]');
  if (mk) { $('#art-side .as-list').hidden = true; asHead(); return asPost({ op: 'show', id: mk.dataset.mark }); }
  const a = e.target.closest('[data-as]')?.dataset.as;
  if (a === 'close') return artSideClose();
  if (a === 'max' || a === 'min' || a === 'show') { asSize('', a === 'show' ? '' : document.body.classList.contains('art-' + a) ? '' : a); return asHead(); }
  if (a === 'reload') return asReload();
  if (a === 'list') { const l = $('#art-side .as-list'); l.hidden = !l.hidden; asList(); return asHead(); }
  if (a === 'send') return asAsk(asSendAsk);
}
// its width: dragged (kept for next time), full screen (the artefact over everything) or tucked to a strip (the chat
// takes the screen); dragging past the edges does the same
function asSize(w, mode) {
  const b = document.body;
  b.classList.toggle('art-max', mode === 'max');
  b.classList.toggle('art-min', mode === 'min');
  if (w) document.documentElement.style.setProperty('--art-w', w);
  else if (w === null) document.documentElement.style.removeProperty('--art-w');
}
// The drag handle between the chat and the artefact panel: drag to resize, double-click for the default width.
function asGrip(g) {
  g.addEventListener('dblclick', () => { store.set('artW', ''); asSize(null, ''); asHead(); });
  g.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    document.body.classList.add('art-drag'); // the iframe would eat the moves
    const move = (ev) => {
      const w = innerWidth - ev.clientX;
      if (w > innerWidth - 120) return asSize('', 'max');
      if (w < 200) return asSize('', 'min');
      asSize(Math.round(w) + 'px', '');
    };
    const up = () => {
      g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up);
      document.body.classList.remove('art-drag');
      const v = document.documentElement.style.getPropertyValue('--art-w');
      if (v && !document.body.classList.contains('art-min') && !document.body.classList.contains('art-max')) store.set('artW', v);
      asHead();
    };
    g.addEventListener('pointermove', move); g.addEventListener('pointerup', up); g.addEventListener('pointercancel', up);
  });
}
// it belongs to the chat it was opened from: leave that chat (another terminal, Main, page) and it closes
function asHere() {
  const c = AS.ctx;
  if (!c || !AS.path) return;
  if (!(c.kind === 'pane' ? D.key === c.key : S.view === 'ai' && !D.key)) artSideClose();
}
const asFrame = () => $('#art-side .as-f');
const asPost = (o) => asFrame()?.contentWindow?.postMessage({ type: 'cp-comments', ...o }, '*');
const asCopy = (marks) => JSON.parse(JSON.stringify(marks));
// the page shows these marks now (replies that came in, a merge after a save)
const asShow = (extra) => { AS.shown = asCopy(AS.marks); asPost({ op: 'loaded', ok: true, comments: AS.marks, ...extra }); };
const asReplyHow = () => `Answer each comment on the page: append {"by":"agent","text":"…","at":"<ISO time>"} to that mark's "replies" in ${AS.path}.comments.json (keep every other field).`;

// what the agent gets: the file to change in place, and each open mark with where it is. The items are numbered in
// the message, from 1 (a mark's place among all the page's marks would leave gaps the agent reads as lost items);
// the mark's id is what finds it in the marks file.
const asWhat = (m) => ({ pin: 'Comment', hl: 'Highlighted text', pen: 'Drawing', arrow: 'Arrow', box: 'Box', text: 'Text added' }[m.kind] || 'Comment');
function asText(open) {
  const lines = open.map((m, i) => {
    const what = asWhat(m);
    const ask = m.ask ? ' (a question: answer it on the page, the file needs no change for it)' : '';
    return `${i + 1}. ${m.text || '(no words: see the mark)'}${ask}\n   ${what} (mark ${m.id}): ${m.target || ''}${m.quote ? `\n   the text: "${m.quote}"` : ''}`;
  });
  // a side thread's mark (its popover's "Send to main chat") is answered in the chat: its pin opens the thread, which
  // never shows replies written to the mark
  const how = open.some((m) => !m.thread) ? asReplyHow() : 'Answer here in the chat, not in the marks file: the page shows this mark\'s side thread, not replies written to the mark.';
  return `[Changes to the artefact "${AS.title}"]\nFile: ${AS.path}\nMake these changes in that file, in place: it's open beside my chat and reloads the moment it changes.\n\n${lines.join('\n')}\n\n${how}\n(Every mark, with its position on the page: ${AS.path}.comments.json)`;
}
// what the agent gets when you answer it on a pin: the mark it is about, and your reply
function asReplyText(m, text) {
  return `[Reply on the artefact "${AS.title}"]\nFile: ${AS.path}\nOn mark ${m.id} ("${m.text || 'a drawing'}", ${m.target || 'on the page'}): ${text}\n\n${asReplyHow()}`;
}
// hands text to the chat the artefact was opened from; true when it went
async function asDeliver(text) {
  const c = AS.ctx;
  if (c?.kind === 'pane') { queueSend(c.key, c.session, c.pane, text, []); return true; }
  return c?.kind === 'main' && typeof aiSend === 'function' && !!(await aiSend(text).catch(() => false));
}
// only: the marks to send, by id (the ones asAsk showed, a thread's "Send to main chat"), extra after them; one that
// couldn't be sent stays open and Send asks again. true: they went.
async function asSend(only, extra) {
  if (AS.sending) { toast('Still sending the last marks: try again in a moment', true); return false; }
  const open = AS.marks.filter((m) => only.includes(m.id));
  if (!open.length || !AS.ctx) return false;
  AS.sending = true;
  const text = asText(open) + (extra ? '\n\n' + extra : ''), to = asTo();
  let ok = false;
  try { ok = await asDeliver(text); } finally { AS.sending = false; }
  if (!ok) { asHead(); toast(`Couldn't reach ${to}: press Send to try again`, true); return false; }
  const sent = new Set(open.map((m) => m.id));
  for (const m of AS.marks) if (sent.has(m.id)) m.done = true; // sent: they grey out; the agent's new version comes in on its own
  await asSave();
  asShow();
  asHead();
  toast(`Sent to ${to}`);
  return true;
}
// your reply on a pin, once you send it (the mark itself went when you sent it)
async function asReply(id, text) {
  const m = AS.marks.find((x) => x.id === id);
  if (!m || !text) return;
  if (!(await asDeliver(asReplyText(m, text)))) return toast(`Couldn't reach ${asTo()}: your reply is saved on the page`, true);
  toast(`Sent to ${asTo()}`);
}
// What reaches the chat is the owner's to say, in the panel's own UI: the page and the marks file are the agent's,
// and only ask. A bar over the page shows exactly the text that would go; make() is {q, text, go} (null: nothing to
// send), made again at the click, which sends only if the text is still the one shown (otherwise it shows the new
// one). Send waits a moment after the bar appears, so a click meant for the page can't land on it, and it never
// takes the focus: the page can ask while you type in the chat, where a space would press it.
function asAsk(make) {
  const box = $('#art-side'), a = make();
  let bar = $('.as-ask', box);
  if (bar?.cpText === a?.text) return; // the same question: it stays, its wait too
  bar?.remove();
  if (!a) return;
  bar = document.createElement('div');
  bar.className = 'pv-ask as-ask';
  bar.setAttribute('role', 'alertdialog');
  bar.cpText = a.text;
  bar.innerHTML = `${ic('chat-round-dots')}<div class="pv-ask-t"><b>${esc(a.q)}</b><span>${esc(a.text)}</span></div>` +
    '<button type="button" class="btn sm" data-ask="no">Cancel</button><button type="button" class="btn sm primary" data-ask="yes" disabled>Send</button>';
  setTimeout(() => { $('[data-ask="yes"]', bar).disabled = false; }, 700);
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-ask]');
    if (!b || b.disabled) return;
    if (b.dataset.ask !== 'yes') return bar.remove();
    const now = make();
    if (now?.text !== a.text) return asAsk(make);
    bar.remove();
    now.go();
  });
  $('.as-tools', box).after(bar);
}
const asN = (n, one) => `${n} ${one}${n > 1 ? 's' : ''}`;
const asSendAsk = () => {
  const open = asOpen();
  return open.length ? { q: `Send ${asN(open.length, 'comment')} to ${asTo()}?`, text: asText(open), go: () => asSend(open.map((m) => m.id)) } : null;
};
const asReplyAsk = (id, t) => {
  const m = AS.marks.find((x) => x.id === id);
  return m && t ? { q: `Send your reply to ${asTo()}?`, text: asReplyText(m, t), go: () => asReply(id, t) } : null;
};
// side threads: what the fork gets as the owner's words (asBtwFirst); the marks are starting from the click on, so
// the header's Send no longer counts them
const asThreadsAsk = (html) => {
  const fresh = asOpen();
  return fresh.length ? { q: `Start ${asN(fresh.length, 'side thread')} with ${asTo()}?`, text: fresh.map((m, i) => `${i + 1}. ${asBtwFirst(m, '', '').text}`).join('\n'),
    go: () => { for (const x of fresh) AS.starting.add(x.id); asHead(); return asThreads(fresh, html); } } : null;
};

// ---- side threads (btw.js), in a Claude pane's chat ----
// the thread's path: ~/ spelt out, so a page opened either way finds its threads (BTW.list matches the path exactly)
const asFull = (p) => (window.cpHome && /^~(\/|$)/.test(p) ? window.cpHome + p.slice(1) : p);
// asBtwFirst(m, html, path) is mark m's thread's first message, in two parts. text: the owner's own words, all the
// thread ever shows of it. context: what the fork needs to answer without the main chat, which only the model reads
// (btw.go puts it before the words): the page, what the mark is on and that element's HTML (html, from review.js),
// the marked text, the mark's id in the marks file (a drawing's shape and place are only there), and to answer in
// the thread, changing the page only when asked. label: the mark in the popover's header, its element and words. Pure.
function asBtwFirst(m, html, path) {
  const el = String(m.target || 'the page'), q = String(m.quote || '').replace(/\s+/g, ' ').trim();
  const context = [
    `The owner is reviewing the page ${path} in the artefact panel beside the chat, and left this comment on it.`,
    `${asWhat(m)} on: ${el}`,
    q ? `The text they marked: "${q}"` : '',
    html ? `That element's HTML:\n\`\`\`html\n${html}\n\`\`\`` : '',
    `The mark, with its position and shape: id ${m.id} in ${path}.comments.json`,
    m.ask ? 'It is a question: answer it here; the page needs no change for it.' : 'Answer here, in this thread. Change the page only if the comment asks for a change.',
  ].filter(Boolean).join('\n');
  return { text: m.text || '(no words: see the mark)', context, label: (q ? `${el.split(' ')[0]} “${q}”` : el).slice(0, 90) };
}
// the popover's chat: this pane's, its "Send to main chat" sending the mark as Send does, the thread's answer after it
// (a promise of whether it went, which the popover shows)
const asBtwCtx = (id) => ({ key: AS.ctx?.key, session: AS.ctx?.session, pane: AS.ctx?.pane, send: (t) => asSend([id], t) });

// someone is writing in a box: the page's own pop (AS.busy), the chat, another thread's popover. A new thread's popover
// would close the first and take the focus from the others, so then it waits for a click on its pin.
const asTyping = () => AS.busy || typingIn(document.activeElement);
// fresh: new marks (already in AS.starting, so no Send takes them meanwhile); html: their elements' HTML by mark id,
// from the page. Each starts its side thread, then the thread's popover opens at its pin (the answer comes in there).
// A mark whose thread can't start (say the pane's Claude has no session yet) goes to the chat instead, as before.
async function asThreads(fresh, html) {
  const path = AS.path;
  for (const m of fresh) {
    const h = html?.[m.id], first = asBtwFirst(m, typeof h === 'string' ? h.slice(0, 4000) : '', asFull(path));
    const anchor = { path: asFull(path), kind: 'mark', markId: m.id, ...(m.quote ? { quote: m.quote } : {}), label: first.label };
    const t = await BTW.start(anchor, first.text, asBtwCtx(m.id), first.context).catch((e) => { toast(`No side thread (${e.message}): send it to the chat instead`); return null; });
    AS.starting.delete(m.id);
    if (path !== AS.path) return;
    if (!t) { asHead(); asAsk(asSendAsk); continue; } // the page may have changed its words since: asked again
    AS.threads[t.id] = t;
    const mk = AS.marks.find((x) => x.id === m.id);
    if (!mk) continue; // deleted while it started: the thread runs on, on no mark
    mk.thread = t.id; // saved with the marks (merge-safe), so the pin finds its thread again
    await asSave();
    asShow();
    asPins();
    asHead();
    if (!asTyping()) asPost({ op: 'show', id: m.id }); // review.js answers with 'open' and the pin's rect
  }
}
// a threaded pin was clicked (review.js 'open', with the pin's rect in the page's viewport): its popover there
function asOpenThread(id, r) {
  const m = AS.marks.find((x) => x.id === id), f = asFrame();
  if (!m?.thread || !f || !window.BTW) return;
  const o = f.getBoundingClientRect(), n = (v) => (Number.isFinite(+v) ? +v : 0);
  BTW.open({ id: m.thread, thread: AS.threads[m.thread], ctx: asBtwCtx(m.id), onChange: asThreadSeen,
    at: new DOMRect(o.left + n(r?.x), o.top + n(r?.y), n(r?.width), n(r?.height)) });
}
// the popover learnt a thread's state: its pin follows at once. A deleted thread takes its mark with it.
function asThreadSeen(t) {
  if (!AS.path || t?.anchor?.path !== asFull(AS.path)) return;
  if (t.state !== 'deleted') AS.threads[t.id] = t;
  else {
    delete AS.threads[t.id];
    AS.marks = AS.marks.filter((m) => m.thread !== t.id);
    asSave();
    asShow();
    asHead();
  }
  asPins();
}
// the threads on this page: with the page's watch, every 6 s, and every 1.5 s while one of them runs
async function asThreadPoll() {
  const path = AS.path, running = Object.values(AS.threads).some((t) => t.state === 'running');
  if (AS.listing || !window.BTW || !(asBtw() || AS.marks.some((m) => m.thread)) || (!running && AS.tick++ % 4)) return;
  AS.listing = true;
  const list = await BTW.list(asFull(path)).catch(() => null);
  AS.listing = false;
  if (!list || path !== AS.path) return;
  for (const t of list) AS.threads[t.id] = t;
  asPins();
}
// the pins show their threads' states, how many entries each has, and which have replies not read yet; a thread
// resolved since we last looked resolves its mark, one reopened by a reply reopens it. force: the page reloaded and
// needs the states again.
function asPins(force) {
  const { states, done } = asThreadMarks(AS.marks, AS.threads, AS.tstate);
  AS.tstate = states;
  if (Object.keys(done).length) {
    for (const m of AS.marks) if (m.id in done) m.done = done[m.id];
    asSave();
    asShow();
    asHead();
  }
  const counts = {}, unread = {};
  for (const m of AS.marks) {
    const t = window.BTW?.count && m.thread && AS.threads[m.thread];
    if (t) { counts[m.id] = BTW.count(t); if (BTW.unread(t)) unread[m.id] = true; }
  }
  const sig = JSON.stringify([states, counts, unread]);
  if (force || sig !== AS.tsig) { AS.tsig = sig; asPost({ op: 'threads', states, counts, unread }); }
}

// ---- the marks file: loads and saves one at a time (AS.q), each a three-way merge against AS.base ----
const asQ = (fn) => (AS.q = AS.q.then(fn).catch(() => {}));
// Is there a marks file? Asked of its folder's listing, not by fetching it: the browser logs a 404 as an error, and a
// page without marks yet is normal. null: the folder can't be read (a relative path has none the panel can read).
async function asListed(file) {
  const i = file.lastIndexOf('/');
  if (!/^~?\//.test(file)) return null;
  const r = await fetch('/api/fs/list?path=' + encodeURIComponent(file.slice(0, i) || '/'), { credentials: 'same-origin', cache: 'no-store' }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  return j ? j.entries.some((e) => e.name === file.slice(i + 1) && !e.dir) : null;
}
// GET the marks file and merge what is there into ours. false: it can't be read.
async function asPull() {
  const path = AS.path, file = path + '.comments.json';
  const there = AS.cmt !== '0' || (await asListed(file));
  const r = there ? await fetch(asRaw(file), { credentials: 'same-origin', cache: 'no-store' }).catch(() => null) : null;
  if (path !== AS.path || there === null || (there && (!r || (!r.ok && r.status !== 404)))) return false;
  const j = r?.ok ? await r.json().catch(() => null) : { comments: [] };
  if (!j || path !== AS.path) return false;
  const disk = Array.isArray(j.comments) ? j.comments : [];
  AS.marks = mergeMarks(AS.base, AS.marks, disk).slice(0, 500);
  AS.base = asCopy(disk);
  AS.cmt = r?.ok ? r.headers.get('X-Mtime') || '0' : '0';
  return true;
}
// write the marks against the version we last saw (mtime=), never force. The file's version is asked first (a HEAD;
// the folder's listing while there is no file) and a newer one merged in, so the PUT meets a 409, which the browser
// logs as an error, only when the agent writes in that same instant; then its copy is merged in and it tries once more.
function asSave() {
  return asQ(async () => {
    const path = AS.path, before = JSON.stringify(AS.marks);
    const mt = AS.cmt === '0' ? '' : await fetch(asRaw(path + '.comments.json'), { method: 'HEAD', credentials: 'same-origin', cache: 'no-store' }).then((r) => (r.ok ? r.headers.get('X-Mtime') || '' : '')).catch(() => '');
    if (mt !== AS.cmt) await asPull();
    for (let i = 0; i < 2 && path === AS.path; i++) {
      const body = JSON.stringify({ page: path, saved_at: new Date().toISOString(), comments: AS.marks }, null, 2);
      if (body.length > 2 << 20) return toast('Marks go up to 2 MB', true);
      const r = await fetch(`/api/fs/file?path=${encodeURIComponent(path + '.comments.json')}&mtime=${encodeURIComponent(AS.cmt || '0')}&nolink=1`, { method: 'PUT', credentials: 'same-origin', body }).catch(() => null);
      if (path !== AS.path) return;
      if (r?.status === 200) {
        AS.cmt = String((await r.json().catch(() => ({}))).mtime || '0');
        AS.base = JSON.parse(body).comments; // what is on disk now, whatever changed in AS.marks meanwhile
        if (JSON.stringify(AS.marks) !== before) asShow(); // merged with the agent's copy: the page shows both
        return;
      }
      if (r?.status !== 409 || !(await asPull())) break;
    }
    if (path === AS.path) toast("Couldn't save your marks", true);
  });
}
// the page (re)loaded: it gets the marks on disk merged with any of ours not saved yet, and the tool in hand
function asLoad() {
  return asQ(async () => {
    await asPull();
    asShow({ y: AS.y });
    asPost({ op: 'tool', tool: AS.tool });
    asPins(true);
    asHead();
  });
}
// the agent answered (or rewrote the marks): merge it in and show it, without reloading the page. Only a file that
// exists is watched: marks come from your saves, which make it (and a HEAD of a missing file is logged as an error).
function asWatchMarks() {
  if (AS.cmt === '0' || AS.watching) return; // one check queued at a time, however slow the last one is
  AS.watching = true;
  return asQ(async () => {
    const path = AS.path;
    const r = await fetch(asRaw(path + '.comments.json'), { method: 'HEAD', credentials: 'same-origin', cache: 'no-store' }).catch(() => null);
    const mt = r?.ok ? r.headers.get('X-Mtime') || '0' : r?.status === 404 ? '0' : '';
    if (path !== AS.path || !mt || mt === AS.cmt || !(await asPull())) return;
    asShow();
    asHead();
    if (!$('#art-side .as-list').hidden) asList();
  }).finally(() => { AS.watching = false; });
}

// the agent rewrote the page: reload it where you were (unless you're mid-comment: then a button says so)
async function asWatch() {
  if (!AS.path || document.hidden) return;
  asWatchMarks();
  asThreadPoll();
  const path = AS.path;
  const r = await fetch(asRaw(path), { method: 'HEAD', credentials: 'same-origin' }).catch(() => null);
  const mt = r?.ok ? r.headers.get('X-Mtime') : '';
  if (path !== AS.path || !mt) return;
  if (!AS.mtime) { AS.mtime = mt; return; }
  if (mt === AS.mtime) return;
  AS.mtime = mt;
  if (AS.busy) { AS.pending = true; return asHead(); }
  asReload();
}
function asReload() {
  AS.pending = false;
  const f = asFrame();
  if (f) f.src = asRaw(AS.path, true) + '&v=' + AS.mtime; // review.js asks for its marks again (op 'load')
  asHead();
}
// The page's marks against ours: the page's edits win, and anything that reached us meanwhile (an agent reply merged
// in while the page was saving) stays, because AS.shown is what the page had when it made its edits.
function asFromPage(comments) {
  const page = Array.isArray(comments) ? comments.slice(0, 500) : [];
  AS.marks = mergeMarks(AS.shown, page, AS.marks).slice(0, 500);
  const behind = JSON.stringify(AS.marks) !== JSON.stringify(page);
  AS.shown = asCopy(page); // copies: asSend marks AS.marks done in place, which must not rewrite history
  if (behind) asShow();
}

// mergeMarks(base, local, disk) is a three-way merge of comment marks (review.js's), keyed by id. For a mark on both
// sides, each field comes from the side that changed it since base (local when both did) and the replies are the
// union of both, keyed by (by, at, text) and sorted by time. A mark on one side only was added there (not in base:
// kept) or deleted on the other (in base: dropped, unless this side changed it since, then kept). Pure: the
// arguments are not changed.
function mergeMarks(base, local, disk) {
  const arr = (x) => (Array.isArray(x) ? x.filter((m) => m && typeof m === 'object') : []);
  const key = (m) => (typeof m.id === 'string' && m.id ? m.id : JSON.stringify(m));
  const byKey = (list) => new Map(arr(list).map((m) => [key(m), m]));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const B = byKey(base), L = byKey(local), R = byKey(disk);
  const replies = (a, b) => {
    const u = new Map(arr([...arr(a), ...arr(b)]).map((r) => [JSON.stringify([r.by, r.at, r.text]), r]));
    return [...u.values()].sort((x, y) => (Date.parse(x.at) || 0) - (Date.parse(y.at) || 0));
  };
  const both = (b, l, r) => {
    const out = {};
    for (const f of new Set([...Object.keys(l), ...Object.keys(r)])) {
      if (f === 'replies') continue;
      const v = !same(l[f], b?.[f]) || same(r[f], b?.[f]) ? l[f] : r[f];
      if (v !== undefined) out[f] = v;
    }
    if (l.replies !== undefined || r.replies !== undefined) out.replies = replies(l.replies, r.replies);
    return out;
  };
  const out = [];
  for (const [k, m] of [...L, ...[...R].filter(([k]) => !L.has(k))]) {
    const b = B.get(k), l = L.get(k), r = R.get(k);
    if (l && r) out.push(both(b, l, r));
    else if (!b || !same(b, m)) out.push(m); // added on its side, or changed there since the other side deleted it
  }
  return out;
}

// asThreadMarks(marks, threads, seen) is what side threads say about their marks: states, each threaded mark's pin
// state by mark id (running, replied, failed or resolved; threads by id), and done, the marks whose done flag follows
// their thread: true for a thread resolved since seen (the states as last looked at), false for one that a reply
// reopened. Pure.
function asThreadMarks(marks, threads, seen) {
  const states = {}, done = {};
  for (const m of Array.isArray(marks) ? marks : []) {
    const t = m?.thread && threads?.[m.thread];
    if (!t) continue;
    const s = t.state === 'idle' ? 'replied' : t.state, was = seen?.[m.id]; // idle: a turn answered
    states[m.id] = s;
    if (s === was) continue;
    if (s === 'resolved' && !m.done) done[m.id] = true;
    else if (was === 'resolved' && m.done) done[m.id] = false;
  }
  return { states, done };
}

if (typeof module === 'object') module.exports = { mergeMarks, asThreadMarks, asBtwFirst, asText, AS };
else {
  addEventListener('message', async (e) => {
    const f = asFrame(), m = e.data;
    if (!f || e.source !== f.contentWindow || !m || m.type !== 'cp-comments' || !AS.path) return;
    if (m.op === 'load') return asLoad();
    if (m.op === 'save') {
      asFromPage(m.comments);
      asHead();
      if (!$('#art-side .as-list').hidden) asList();
      await asSave();
      // the page is an agent's HTML: its scripts share review.js's window and can post this save, any marks in it, at
      // any moment (a click or key anywhere in the panel activates the page's window too), so it only asks
      if (typeof m.reply === 'string') { const id = m.reply, t = String(m.text || '').trim(); return asAsk(() => asReplyAsk(id, t)); }
      const html = m.html;
      return asAsk(asBtw() ? () => asThreadsAsk(html) : asSendAsk);
    }
    if (m.op === 'open') return asOpenThread(m.id, m.rect);
    if (m.op === 'busy') { AS.busy = !!m.busy; if (!AS.busy && AS.pending) asReload(); return; }
    if (m.op === 'scrolled') AS.y = +m.y || 0;
  });
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && AS.path && AS.tool && !e.target.closest?.('input, textarea')) { AS.tool = ''; asPost({ op: 'tool', tool: '' }); asHead(); } });
}
