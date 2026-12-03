'use strict';

// ---------- assistant ----------
// The owner's Hermes agent (projects/vm-agent). One chat for every channel, in time order, like a thread of
// events: each message says who sent it, through which channel (Telegram, Panel) and when. A JARVIS turn shows
// its work as a trace (thinking, what it says while working, each tool call with its input and result) above
// the answer, which can carry tables, diagrams, charts and files (ai-rich.js). What you type here goes out
// through the Panel. Connections (the plug in the composer): the channels' state, the Google sign-in file and
// Hermes' own dashboard (/hermes/). The send box's glow drifts faster while JARVIS works.

const AI_CH = { panel: 'Panel', telegram: 'Telegram', agent: 'Agent' }; // agent: a Claude agent's `jarvis` messages
const AI = {
  conn: false, tab: 'msgs', files: [], queue: [], models: [], items: [], more: false, live: null, state: null, es: null, google: null, loadingMore: false, stale: false,
  v: 0, drawn: '', open: new Set(), // items version, what the history shows, which trace steps are expanded
};
S.data.ai = {}; // the view draws its own content: render() only needs it present
VIEWS.ai = () => '<div id="ai" class="ai" data-own></div>';

const aiTime = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function aiDay(t) { // "Today", "Yesterday", "Wed 29 Apr"
  const d = new Date(t * 1000);
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 864e5);
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}
// who · channel · time, the sender's side first
const aiMeta = (who, ch, t) => `<div class="ai-meta"><b>${esc(who)}</b>${ch ? `<span class="ai-ch ch-${esc(ch)}">${esc(AI_CH[ch] || ch)}</span>` : ''}<span>${t}</span></div>`;
const aiAct = (attr, k, icon, label) => `<button type="button" class="abtn" data-${attr}="${esc(k)}" title="${label}" aria-label="${label}">${ic(icon)}</button>`;

// the send box is uimaxx's Neon Prompt Bar (uimaxx.ing/r/neon-prompt-bar.json): its drifting glow (in place of the
// old aurora canvas), the aurora ring, a plus, a chip, and the orb with Phosphor's navigation arrow (light) to send
const NPB_GLOW = '<div class="npb-glow" aria-hidden="true"><i></i><i></i><i></i><i></i></div>';
const NPB_SEND = '<svg class="i npb-arrow" viewBox="0 0 256 256" aria-hidden="true"><path fill="currentColor" d="M236.65,108.1,60.72,42.83l-.13,0A14,14,0,0,0,42.78,60.59s0,.09,0,.13L108.1,236.65A13.77,13.77,0,0,0,121.28,246h.26a13.8,13.8,0,0,0,13.14-9.88l0-.15,22.14-79.1L236,134.73l.15,0a14,14,0,0,0,.53-26.58Zm-4,15.1-82.26,23a6,6,0,0,0-4.16,4.16l-23,82.26a1.85,1.85,0,0,1-1.86,1.36,1.82,1.82,0,0,1-1.92-1.35.61.61,0,0,0,0-.12L54.11,56.62a2,2,0,0,1,2.51-2.51l175.91,65.26.12,0a2,2,0,0,1,0,3.79Z"/></svg>';

// ---- shell: the channel header (Messages, Files), history, the turn in progress, composer (built once per visit) ----
function aiMount(view) {
  const root = $('#ai', view);
  // Messages · Files: in the top bar, on the title's line
  if (!$('#ai-tabs')) { $('#title').insertAdjacentHTML('afterend', '<nav id="ai-tabs" class="views ai-tabs" role="tablist" aria-label="Show"></nav>'); $('#ai-tabs').addEventListener('click', aiClick); }
  $('.top').classList.add('ai-top');
  if (!root || root.dataset.on) return;
  root.dataset.on = '1';
  root.innerHTML = '<div id="ai-body" class="ai-body"><div id="ai-hist" class="ai-hist"></div><div id="ai-now" class="ai-hist"></div><div id="ai-conns" hidden></div><div id="ai-all" class="aic-body" hidden></div></div>' +
    '<div id="ai-foot" class="ai-foot">' + NPB_GLOW +
    `<form id="ai-form" class="composer" autocomplete="off"><button type="button" id="ai-down" class="tobottom" aria-label="Jump to the latest" title="Jump to the latest">${ic('arrow-down')}</button>` +
    `<div id="ai-files" class="files" hidden></div>` +
    `<textarea id="ai-text" rows="1" placeholder="Message JARVIS" aria-label="Message JARVIS"></textarea>` +
    `<div class="ctools"><button type="button" class="cbtn npb-add" data-aiattach aria-label="Attach files" title="Attach files or photos (or drop, or paste)">${ic('plus')}</button>` +
    `<button type="button" class="npb-chip" data-aiconn aria-pressed="false" aria-label="Settings" title="Settings: model, channels, memory, skills, tools, jobs, logs">${ic('tuning')}Settings</button>` +
    `<button type="button" id="ai-clear" class="cbtn cclear" data-aiclear aria-label="Clear" title="Clear what you've written" hidden>${ic('xmark')}</button>` +
    `<button type="submit" id="ai-send" class="cbtn send" aria-label="Send" disabled>${NPB_SEND}</button></div></form></div>`;
  root.addEventListener('click', aiClick);
  root.addEventListener('toggle', aiToggle, true);
  const ta = $('#ai-text', root);
  try { ta.value = sessionStorage.getItem('aiDraft') || ''; } catch { /* no storage */ }
  ta.addEventListener('input', () => { aiGrow(ta); aiSendState(); try { sessionStorage.setItem('aiDraft', ta.value); } catch { /* no storage */ } });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Escape' && AI_RE.ai) { e.preventDefault(); e.stopPropagation(); aiReplyTo(''); } });
  ta.addEventListener('keydown', (e) => { // Enter sends on a keyboard; on a phone it's a new line (the button sends)
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) { e.preventDefault(); aiSubmit(); }
  });
  $('#ai-form', root).addEventListener('submit', (e) => { e.preventDefault(); aiSubmit(); });
  ta.addEventListener('paste', (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); aiAddFiles(fs); } });
  root.insertAdjacentHTML('beforeend', '<input id="ai-file" type="file" multiple hidden>');
  $('#ai-file', root).addEventListener('change', (e) => { aiAddFiles([...e.target.files]); e.target.value = ''; });
  aiFilesRender();
  aiGrow(ta);
  AI.items = [];
  AI.more = false;
  AI.drawn = '';
  AI.tab = 'msgs';
  root.classList.toggle('ai-room', AI.conn);
  aiConnect();
  DIG.at = 0; digLoad(); // the readable versions of the agents' messages
  aiRender(true);
}
const aiToggle = (e) => { const k = e.target.dataset?.k; if (k) { if (e.target.open) AI.open.add(k); else AI.open.delete(k); } };

// leaving the view: no streams, no aurora, the title back
function aiLeave() {
  aiStop();
  aurora(null);
  $('#ai-tabs')?.remove();
  $('.top').classList.remove('ai-top');
}

function aiGrow(ta) { ta.style.height = 'auto'; ta.style.height = Math.min(200, ta.scrollHeight) + 'px'; }

// the composer's plug: Connections in place of the chat, and back
function aiConnToggle(on = !AI.conn) {
  if (on === AI.conn) return;
  AI.conn = on;
  if (on) AI.tab = 'msgs';
  $('#ai')?.classList.toggle('ai-room', on);
  if (on) { aicLoad(); if (AIC.tab === 'tools') aicLoad('mcp'); }
  aicFollow();
  aiRender(true);
}

function aiConnect() {
  aiStop();
  if (document.hidden || S.view !== 'ai') return;
  const es = new EventSource('/api/ai/stream');
  es.onmessage = (e) => aiMessage(JSON.parse(e.data));
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) { AI.es = null; setTimeout(() => { if (S.view === 'ai' && !AI.es) aiConnect(); }, 3000); } };
  AI.es = es;
}
function aiStop() { if (AI.es) { AI.es.close(); AI.es = null; } }

function aiMessage(m) {
  const first = m.kind === 'init' && !AI.items.length; // the history arriving on entry jumps; a reconnect's (back on the tab after a while) keeps your place
  if (m.kind === 'init') { AI.items = m.items || []; AI.more = !!m.more; AI.v++; }
  else if (m.items?.length) { const have = new Set(AI.items.map((i) => i.k)); AI.items.push(...m.items.filter((i) => !have.has(i.k))); AI.v++; }
  if ('live' in m) AI.live = m.live;
  if ('state' in m) AI.state = m.state;
  if ('queue' in m) AI.queue = m.queue || [];
  aiRender(first);
}

// the tabs, in the top bar: Messages · Files
function aiChanRender() {
  const el = $('#ai-tabs');
  if (!el) return;
  const k = JSON.stringify([AI.tab, AI.conn]);
  if (el.dataset.k === k) return;
  el.dataset.k = k;
  const tab = (id, label) => `<button type="button" data-aitab="${id}" role="tab" aria-selected="${AI.tab === id && !AI.conn}">${label}</button>`;
  el.innerHTML = tab('msgs', 'Messages') + tab('files', 'Files');
}
function aiTab(id) {
  AI.tab = id;
  aiConnToggle(false);
  $('#ai')?.classList.toggle('ai-room', id !== 'msgs');
  aiRender(true);
}

// who sent a message the owner didn't type here (the panel and vm-agent mark it): [who, kind or '', the text without the mark]
function aiFrom(text) {
  const marks = [[/^\[From the owner, in the panel\]\n?/, '', ''], [/^\[From the Claude agent in ([^,\]]+)[^\]]*\]\n?/, 'Claude', 'agent']];
  for (const [re, who, kind] of marks) { const m = re.exec(text); if (m) return [m[1] ? `${who} · ${m[1]}` : who, kind, text.slice(m[0].length)]; }
  return ['', '', text];
}

// ---- files: every file the conversation produced (links in answers, files its tools wrote), newest first, with when ----
function aiConvFiles(c) {
  const seen = new Map();
  const add = (p, t, how) => { p = p.replace(/^~(?=\/)/, window.cpHome || '~'); if (!seen.has(p) || seen.get(p).t < t) seen.set(p, { path: p, t, how }); };
  for (const it of c.items) {
    if (it.role === 'tool' && /^(write_file|patch)$/.test(it.name) && /^[~/]\S+$/.test(it.text || '')) add(it.text, it.t, it.name === 'patch' ? 'Edited' : 'Written');
    if (it.role === 'assistant') for (const m of (it.text || '').matchAll(RICH_LOCAL)) add(m[3] || m[4], it.t, 'Shared');
  }
  return [...seen.values()].sort((a, b) => b.t - a.t);
}
const aiFileRow = (p, t, meta) => { const u = '/api/ai/file?path=' + encodeURIComponent(p); const name = p.split('/').pop();
  return `<a class="th-file" href="${esc(u)}" target="_blank" rel="noopener">${fxBadge(name)}<span class="th-file-m"><b>${esc(name)}</b><small>${esc(tilde(p).replace(/[^/]*$/, ''))}</small></span>` +
    `<span class="th-file-w">${esc(meta)}<small>${aiDay(t)} · ${aiTime(t)}</small></span></a>`; };
// the Files tab: the last month's files; a search on top
const AI_FILES_DAYS = 30;
function aiFilesTabHTML() {
  const since = Date.now() / 1000 - AI_FILES_DAYS * 86400, q = (AI.fq || '').trim().toLowerCase();
  const fs = aiConvFiles(AI).filter((f) => f.t >= since && (!q || f.path.toLowerCase().includes(q))); // one row a path, newest first
  if (!fs.length) return `<div class="empty">${q ? `No file matches “${esc(AI.fq.trim())}” in the last month` : 'No files in the last month'}</div>`;
  return `<div class="aic-cat ai-fg">${ic('sparkle')}From JARVIS · ${fs.length}</div><div class="card flush th-files">${fs.map((f) => aiFileRow(f.path, f.t, f.how)).join('')}</div>`;
}

// ---- starting over, and the model. When a conversation keeps failing (a refusal sticks to its history), a new one
// goes to JARVIS without that history; the chat keeps it, above a divider (aisession.go). /new and /model work too ----
async function aiNewChat() {
  const r = await api('/api/ai/session', {}).catch(() => ({ status: 0 }));
  if (r.status !== 200) return toast(r.error || "Couldn't start a new conversation", true);
  aiConnToggle(false);
  if (AI.tab !== 'msgs') aiTab('msgs');
  toast('New conversation: JARVIS starts fresh, keeping its memory');
}
async function aiSetModel(m) {
  const r = await api('/api/ai/model', { model: m }).catch(() => ({ status: 0 }));
  if (r.status !== 200) return toast(r.error || "Couldn't switch the model", true);
  toast(m ? `The panel chat now uses ${m}` : 'The panel chat uses Hermes’ default model');
}
const aiStuckHTML = () => `<div class="ai-btns"><div class="ai-btns-r"><button type="button" class="ai-btn primary" data-ainew>${ic('arrow-rotate')}New conversation</button>` +
  `<button type="button" class="ai-btn" data-aiopen="control:overview">${ic('tuning')}Change model</button></div></div>`;

// ---- files and photos for JARVIS: attach, drop anywhere on the page, or paste. A photo is scaled down here (the model reads
// up to ~1568 px; Hermes takes 10 MB a request) and uploaded at once; sending hands the panel their paths, and
// it gives them to JARVIS as images (assistant.go aiAttach) ----
const AI_IMG_PX = 1568;
async function aiPrepImage(file) {
  const plain = /^image\/(png|jpeg|gif|webp)$/.test(file.type) && file.size <= 1.5e6;
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { if (plain) return file; throw new Error(`${file.name || 'That image'}: can't read it`); }
  const k = Math.min(1, AI_IMG_PX / Math.max(bmp.width, bmp.height));
  if (plain && k === 1) { bmp.close(); return file; }
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.86));
  if (!blob) throw new Error("Couldn't prepare that image");
  return new File([blob], (file.name || 'photo').replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
}
// Any other file (a spreadsheet, a PDF, a zip…) goes as it is, and JARVIS opens it from its path; so does a photo
// this browser can't read (it can't be scaled down for the model to see)
function aiAddFiles(list) {
  // no box on screen (the Files tab): the chat's is the one they go in, so show it rather than fill a hidden one
  if (!$('#ai-foot')?.offsetParent) aiTab('msgs');
  for (const file of list) {
    const img = /^image\//.test(file.type) && file.type !== 'image/svg+xml';
    if (AI.files.length >= 10) { toast('Up to 10 files a message', true); break; }
    if (img && AI.files.filter((f) => !f.doc).length >= 6) { toast('Up to 6 photos a message', true); continue; }
    if (file.size > 25 << 20) { toast(`${file.name}: files up to 25 MB`, true); continue; }
    const f = img ? { url: URL.createObjectURL(file), path: '' } : { doc: true, name: file.name || 'file', size: file.size, url: '', path: '' };
    const asFile = () => { aiRmURL(f); Object.assign(f, { doc: true, name: file.name || 'image', size: file.size }); return file; };
    f.up = (img ? aiPrepImage(file).catch(asFile) : Promise.resolve(file)).then(uploadFile)
      .then((p) => { f.path = p; aiFilesRender(); }, (e) => { toast(e.message, true); aiRmFile(f); });
    AI.files.push(f);
  }
  aiFilesRender();
}
const aiRmURL = (f) => { if (f.url) URL.revokeObjectURL(f.url); f.url = ''; };
function aiRmFile(f) { aiRmURL(f); AI.files = AI.files.filter((x) => x !== f); aiFilesRender(); }
function aiFilesRender() {
  const box = $('#ai-files');
  if (!box) return;
  box.hidden = !AI.files.length;
  const rm = (i) => `<button type="button" data-airmfile="${i}" aria-label="Remove">${ic('xmark')}</button>`;
  box.innerHTML = AI.files.map((f, i) => (f.doc
    ? `<div class="fchip doc${f.path ? '' : ' up'}">${fxBadge(f.name)}<span>${esc(f.name)}</span><small>${fmtB(f.size)}</small>${rm(i)}</div>`
    : `<div class="fchip${f.path ? '' : ' up'}"><img src="${esc(f.url)}" alt="">${rm(i)}</div>`)).join('');
  aiSendState();
}
let aiDragN = 0;
const aiDragOK = (e) => S.view === 'ai' && !!$('#ai-foot') && !e.target.closest?.('#drawer') && [...(e.dataTransfer?.types || [])].includes('Files');
const aiDropHint = (on) => $('#ai-foot')?.classList.toggle('dropping', on);
document.addEventListener('dragenter', (e) => { if (aiDragOK(e) && aiDragN++ === 0) aiDropHint(true); });
document.addEventListener('dragleave', (e) => { if (aiDragOK(e) && --aiDragN <= 0) { aiDragN = 0; aiDropHint(false); } });
document.addEventListener('dragover', (e) => { if (aiDragOK(e)) e.preventDefault(); });
document.addEventListener('drop', (e) => { if (!aiDragOK(e)) return; aiDragN = 0; aiDropHint(false); e.preventDefault(); aiAddFiles([...e.dataTransfer.files]); });
// "[Attached image: <path>]" and "[Attached file: <path>]" lines (assistant.go aiAttach) show as the photos and
// the files above your message
function aiAttached(text) {
  const imgs = [], docs = [];
  const rest = text.replace(/\n*\[Attached (image|file): (\/[^\]\n]+)\]/g, (_, k, p) => { (k === 'image' ? imgs : docs).push(p); return ''; });
  return [rest.trim(), imgs, docs];
}

// ---- drawing ----
function aiRender(jump) {
  const body = $('#ai-body');
  if (!body) return;
  $('#ai-foot')?.classList.toggle('busy', !!AI.live); // the bar's glow drifts faster while JARVIS works
  $('[data-aiconn]')?.setAttribute('aria-pressed', String(AI.conn));
  aiChanRender();
  cancelAnimationFrame(RAIL.raf); RAIL.raf = requestAnimationFrame(aiRail);
  if (held() && !jump && AI.drawn) { AI.stale = true; return; } // flushStale (app.js) draws it when the finger or scroll stops
  AI.stale = false;
  const nearEnd = innerHeight + scrollY >= document.documentElement.scrollHeight - 160;
  const hist = $('#ai-hist'), nowEl = $('#ai-now'), conns = $('#ai-conns'), all = $('#ai-all');
  const away = AI.conn || AI.tab !== 'msgs'; // settings or the files, in place of the chat
  hist.hidden = nowEl.hidden = away;
  conns.hidden = !AI.conn;
  all.hidden = AI.conn || AI.tab === 'msgs';
  keepScroll([window], () => {
    if (AI.conn) { // the control room (ai-control.js) redraws when its data changes, so its fields keep focus
      const ck = AIC.v + ':' + AIC.tab + ':' + (AIC.tab === 'overview' ? JSON.stringify([AI.state, AI.google, AI.tg, AI.models]) : '');
      const typing = conns.contains(document.activeElement) && document.activeElement.matches('input, textarea, select');
      if (conns.dataset.k !== ck && !typing) { conns.innerHTML = aicHTML(); aicAfter(conns); conns.dataset.k = ck; }
      return;
    }
    if (AI.tab === 'files') { // its search stays put (and keeps focus) while the list under it redraws
      if (!$('#ai-fq')) {
        all.innerHTML = `<label class="aic-q ai-fq">${ic('search')}<input id="ai-fq" type="search" placeholder="Search files from the last month" autocomplete="off" spellcheck="false" aria-label="Search files"></label><div id="ai-flist"></div>`;
        all.dataset.k = 'files';
        const q = $('#ai-fq');
        q.value = AI.fq || '';
        q.addEventListener('input', () => { AI.fq = q.value; aiRender(); });
      }
      const list = $('#ai-flist'), k = JSON.stringify([AI.v, AI.fq, aiDay(Date.now() / 1000)]);
      if (list.dataset.k !== k) { list.innerHTML = aiFilesTabHTML(); list.dataset.k = k; }
      return;
    }
    const key = `${AI.v}:${AI.more}:${AI.loadingMore}:${!!AI.state}:${AI.state?.err || ''}:${!!AI.live}:${Math.floor(now() / 60)}`;
    if (key !== AI.drawn) { // the history only redraws when it changed: its diagrams and charts stay put
      artKeep(hist, () => { hist.innerHTML = aiHistHTML(AI); });
      richEnhance(hist);
      AI.drawn = key;
    }
    nowEl.innerHTML = aiNowHTML(AI);
    richEnhance(nowEl); // the answer's charts and diagrams draw while it streams
  });
  if (away) { if (jump) scrollTo(0, 0); } else if (jump || nearEnd) scrollTo(0, document.documentElement.scrollHeight);
  aiSendState();
  aiDown();
}

// More than a screen above the latest: the jump-down button by the composer shows (as in the terminal chats)
function aiDown() {
  $('#ai-down')?.classList.toggle('on', !AI.conn && AI.tab === 'msgs' && document.documentElement.scrollHeight - scrollY - innerHeight > innerHeight);
}
addEventListener('scroll', () => { if (S.view === 'ai') { aiDown(); aiRailAt(); } }, { passive: true });

// ---- the rail: the chat's history as ticks down the right edge (yours long, JARVIS's short, a blue one where you
// are). Hover: the day and what the chat was about there; click: go there.
// Laid out from the drawn chat (a ResizeObserver redraws it as the chat grows); a computer's, not a phone's.
const RAIL = { ticks: [], ro: null, raf: 0, chap: {}, chapAt: 0 }; // chap: the server's one line per stretch (chapters.go)
// The chat's time rail: a tick per stretch of the conversation, with the server's one-line chapters, to jump around a long chat.
function aiRail() {
  const hist = $('#ai-hist'), ai = $('#ai');
  if (!hist || !ai) return;
  let r = $('#ai-rail');
  if (!r) {
    ai.insertAdjacentHTML('beforeend', '<nav id="ai-rail" class="ai-rail" aria-label="Where you are in the chat"><div class="rail-ts"></div><i class="rail-at"></i><div class="rail-tip" hidden></div></nav>');
    r = $('#ai-rail');
    r.addEventListener('pointermove', (e) => aiRailTip(e.clientY));
    r.addEventListener('pointerleave', () => aiRailTip(null));
    r.addEventListener('click', (e) => { const t = aiRailNear(e.clientY); if (t) scrollTo({ top: Math.max(0, t.y - innerHeight / 3), behavior: 'smooth' }); });
    RAIL.ro = new ResizeObserver(() => { cancelAnimationFrame(RAIL.raf); RAIL.raf = requestAnimationFrame(aiRail); });
    RAIL.ro.observe(hist);
    addEventListener('resize', () => { cancelAnimationFrame(RAIL.raf); RAIL.raf = requestAnimationFrame(aiRail); });
  }
  r.hidden = AI.tab !== 'msgs' || !!AI.conn;
  if (r.hidden) return;
  if (Date.now() - RAIL.chapAt > 60e3) { // what each stretch was about, refreshed a minute at a time
    RAIL.chapAt = Date.now();
    fetch('/api/ai/chapters').then((x) => (x.ok ? x.json() : null)).then((m) => { if (m) { RAIL.chap = m; aiRail(); } }).catch(() => {});
  }
  const H = document.documentElement.scrollHeight, h = r.clientHeight;
  let about = '';
  const ticks = [];
  for (const el of $$('#ai-hist .msg-u, #ai-hist .ai-a')) {
    if (!el.offsetParent) continue; // hidden
    const kind = el.classList.contains('msg-u') && !el.classList.contains('from-o') ? 'you' : 'ai';
    const said = kind === 'you' ? RAIL.chap[el.dataset.k] || (el.querySelector('.bubble')?.textContent || '').trim().split('\n')[0] : '';
    if (said) about = said;
    const day = el.closest('.ai-dayg')?.querySelector('.ai-day')?.textContent || '';
    const tip = about || 'JARVIS';
    const y = el.getBoundingClientRect().top + scrollY;
    const at = Math.round((y / H) * h);
    const last = ticks[ticks.length - 1];
    if (last && at - last.at < 4) { if (kind === 'you' && last.kind === 'ai') Object.assign(last, { kind, tip, day, y }); continue; } // too close: yours wins
    ticks.push({ at, kind, tip, day, y });
  }
  RAIL.ticks = ticks;
  r.querySelector('.rail-ts').innerHTML = ticks.map((t) => `<b class="t-${t.kind}" style="top:${t.at}px"></b>`).join('');
  aiRailAt();
}
function aiRailAt() {
  const r = $('#ai-rail');
  if (!r || r.hidden) return;
  r.querySelector('.rail-at').style.top = Math.round(((scrollY + innerHeight / 2) / document.documentElement.scrollHeight) * r.clientHeight) + 'px';
}
function aiRailNear(cy) {
  const r = $('#ai-rail');
  const y = cy - r.getBoundingClientRect().top;
  let best = null;
  for (const t of RAIL.ticks) if (!best || Math.abs(t.at - y) < Math.abs(best.at - y)) best = t;
  return best && Math.abs(best.at - y) < 24 ? best : null;
}
function aiRailTip(cy) {
  const r = $('#ai-rail'), tip = r?.querySelector('.rail-tip');
  if (!tip) return;
  const t = cy == null ? null : aiRailNear(cy);
  r.querySelectorAll('.rail-ts b.on').forEach((b) => b.classList.remove('on'));
  tip.hidden = !t;
  if (!t) return;
  r.querySelector(`.rail-ts b[style="top:${t.at}px"]`)?.classList.add('on');
  tip.className = 'rail-tip k-' + t.kind;
  tip.style.top = t.at + 'px';
  tip.innerHTML = `<small>${esc(t.day)}</small>${esc(t.tip.length > 110 ? t.tip.slice(0, 110) + '…' : t.tip)}`;
}

// the agents' messages to each other, rewritten for you to read (GET /api/ai/digests, digest.go): fetched with the
// chat, every minute while it's open; when new ones arrive, both chats redraw
const DIG = { m: {}, k: '', at: 0 };
async function digLoad() {
  if (Date.now() - DIG.at < 60e3) return;
  DIG.at = Date.now();
  const m = await fetch('/api/ai/digests').then((x) => (x.ok ? x.json() : null)).catch(() => null);
  const k = m && Object.keys(m).length + ':' + Object.keys(m).slice(-1)[0];
  if (!m || k === DIG.k) return;
  DIG.m = m; DIG.k = k; AI.v++; AI.drawn = '';
  aiRender();
}
setInterval(() => { if (S.view === 'ai' && !document.hidden) digLoad(); }, 15e3);

// ---- replying to one message (as on Telegram or WhatsApp): Reply on any message sets it on the box, a strip above
// the text says which; sent, the message carries Hermes' own reply pointer ("[Replying to your previous message: "…"]"
// for JARVIS's own, "[Replying to: "…"]" for anyone else's), the same thing a Telegram reply puts in front of JARVIS,
// so it reads it as an answer to THAT message ----
const AI_RE = { ai: null };
// Starts a reply to a message: quotes it into the box ('' clears it).
function aiReplyTo(k) {
  const it = k && AI.items.find((x) => x.k === k);
  if (it) {
    const own = it.role === 'assistant';
    const [from, , unmarked] = aiFrom(it.text || '');
    const text = own ? it.text || '' : aiAttached(aiQuote(unmarked)[1])[0];
    AI_RE.ai = { k, own, who: own ? 'JARVIS' : from || 'yourself', text };
  } else AI_RE.ai = null;
  const form = $('#ai-form'), ta = $('#ai-text');
  if (!form || !ta) return;
  let strip = form.querySelector('.npb-rep');
  const r = AI_RE.ai;
  if (!r) { strip?.remove(); return; }
  if (!strip) { strip = document.createElement('div'); strip.className = 'npb-rep'; ta.before(strip); strip.animate([{ opacity: 0, transform: 'translateY(0.375rem)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.22, 1, .36, 1)' }); }
  const plain = r.text.replace(/```[\s\S]*?```/g, ' [block] ').replace(/[*_`#>|]+/g, '').replace(/\s+/g, ' ').trim();
  strip.innerHTML = `<span class="npb-rep-ic">${ic('undo')}</span><button type="button" class="npb-rep-t" data-aiq title="Go to that message"><b>Replying to ${esc(r.who)}</b><span>${esc(plain.slice(0, 160) || 'that message')}</span></button>` +
    `<button type="button" class="npb-rep-x" data-airex aria-label="Don't reply to it" title="Don't reply to it (Esc)">${ic('xmark')}</button>`;
  strip.querySelector('[data-aiq]').dataset.k = r.k;
  ta.focus({ preventScroll: true });
}
function aiReplyWrap(box, text) {
  const r = AI_RE[box];
  if (!r) return text;
  const q = r.text.length > 4000 ? r.text.slice(0, 4000) + '…' : r.text;
  return `[Replying to${r.own ? ' your previous message' : ''}: "${q.replace(/"\]/g, '" ]')}"]\n\n${text}`;
}
// a reply's quote (or the strip): to the message it answers, which lights up for a moment
function aiReplyJump(el) {
  const its = AI.items, root = $('#ai-hist');
  let k = el.dataset.k;
  if (!k) {
    const q = el.textContent.replace(/…$/, '').trim().slice(0, 80);
    k = q && its.find((x) => x.role !== 'user' ? (x.text || '').includes(q) : aiFrom(x.text || '')[2].includes(q) && !aiQuote(aiFrom(x.text || '')[2])[0].includes(q))?.k;
  }
  const at = k && root?.querySelector(`[data-k="${CSS.escape(k)}"], [data-aicopy="${CSS.escape(k)}"]`);
  const msg = at?.closest('.msg-u') || (at?.closest('.ai-acts')?.previousElementSibling?.matches('.ai-ans') ? at.closest('.ai-acts').previousElementSibling : at?.closest('.ai-a'));
  if (!msg) return toast("That message is further back than the chat has loaded");
  msg.scrollIntoView({ block: 'center', behavior: 'smooth' });
  msg.animate([{ background: 'rgba(154, 123, 255, .16)' }, { background: 'transparent' }], { duration: 1400, easing: 'ease-out' });
}

// "[Replying to: "…"] text" (a Telegram reply) shows the quote above the message
function aiQuote(text) {
  const m = /^\[Replying to(?: your previous message)?: "([\s\S]*?)"\]\s*/.exec(text) || /^\[Replying to: (your previous message)\]\s*/.exec(text);
  return m ? [m[1], text.slice(m[0].length)] : ['', text];
}

// a message that isn't JARVIS's: yours (a bubble on the right), or a Claude agent's (on the left, like a reply).
// o.tools: its actions on hover (reply, copy)
function aiUserHTML(it, sending, extra = '', o = {}) {
  const [from, kind0, unmarked] = aiFrom(it.text || '');
  const [q, rest] = aiQuote(unmarked);
  const [text, imgs, docs] = aiAttached(rest);
  const kind = kind0 === 'agent' || it.ch === 'agent' ? 'claude' : 'you';
  const name = kind === 'claude' ? from || 'Claude' : 'You';
  const tools = o.tools && it.k && !String(it.k).startsWith('failed:') ? `<div class="ai-acts">${aiAct('aire', it.k, 'undo', 'Reply to this')}${aiAct('aicopy', it.k, 'copy', 'Copy')}</div>` : '';
  return `<div class="msg-u ai-u${sending ? ' sending' : ''}${kind === 'you' ? '' : ' from-o'}"${it.k ? ` data-k="${esc(it.k)}"` : ''}>${aiMeta(name, it.ch, aiTime(it.t))}` +
    `${q ? `<button type="button" class="ai-q" data-aiq title="Go to the message this answers">${esc(q.length > 280 ? q.slice(0, 280) + '…' : q)}</button>` : ''}` +
    (imgs.length ? `<div class="uimgs">${imgs.map((p) => { const u = '/api/ai/file?path=' + encodeURIComponent(p); return `<a href="${esc(u)}" target="_blank" rel="noopener"><img src="${esc(u)}" alt="Sent photo" loading="lazy"></a>`; }).join('')}</div>` : '') +
    (docs.length ? `<div class="udocs">${docs.map((p) => `<a class="udoc" href="${esc('/api/ai/file?path=' + encodeURIComponent(p))}" download>` +
      `${fxBadge(p)}<span>${esc(uploadLabel(p.split('/').pop()))}</span>${ic('download2')}</a>`).join('')}</div>` : '') +
    (text ? (kind === 'you' ? `<div class="bubble">${mdInline(text)}</div>` // an agent's: real markdown, all of it
      : DIG.m[it.k] ? `<div class="bubble md dig">${md(DIG.m[it.k])}<details class="dig-orig"><summary>Original message</summary><div class="md">${md(text)}</div></details></div>` // made readable (digest.go)
      : `<div class="bubble md">${md(text)}</div>`) : '') + tools + extra + '</div>';
}

// Hermes waking itself (a subagent or background process finished, …): a folded card, not your message
const AI_EV = { async_delegation_complete: ['Subagent results', 'people'], process_complete: ['Background process finished', 'terminal-square'],
  model_switch: ['Model switched', 'cpu'], skill_invocation: ['Skill', 'wand-sparkle'], auto_continue: ['Continuing', 'bolt'] };
function aiEventHTML(it) {
  const [label, icon] = AI_EV[it.name] || ['Notification', 'bell'];
  const text = it.text || '';
  const tasks = [...text.matchAll(/^--- (\S) TASK \d+\/\d+: (.*?) {2}\(status=/gm)]; // a fan-out's tasks: "✓ goal · ✗ goal"
  const preview = tasks.length ? tasks.map((m) => m[1] + ' ' + m[2]).join(' · ') : text.split('\n')[0].replace(/^\[|\]$/g, '');
  return `<details class="ai-ev" data-k="${esc(it.k)}"${aiOpen(it.k)}><summary><span class="tr-ic">${ic(icon)}</span><b>${label}</b>` +
    `<span class="ai-ev-p">${esc(preview)}</span><span class="ai-ch ch-${esc(it.ch)}">${esc(AI_CH[it.ch] || it.ch)}</span><span class="ai-ev-t">${aiTime(it.t)}</span>` +
    `</summary><pre class="ai-ev-b">${esc(text)}</pre></details>`;
}

// ---- the trace: a turn's thinking, narration and tool calls on one rail ----
// "mcp__vm__fleet_status" → ["fleet_status", "vm"]; built-in tools keep their name
const aiTool = (name) => { const m = /^mcp__(.+?)__(.+)$/.exec(name || ''); return m ? [m[2], m[1]] : [name || 'tool', '']; };
const AI_TOOL_IC = [[/^vm$/, 'server'], [/terminal|shell|process|exec|code/, 'terminal-square'], [/file|read|write|patch|edit/, 'document-code'],
  [/web|browser|fetch|url|search/, 'global'], [/memory|session/, 'layers'], [/deleg|agent/, 'people'], [/cron|schedule/, 'clock-circle'],
  [/skill/, 'wand-sparkle'], [/image|vision/, 'image3'], [/google|gmail|calendar|mail/, 'chat-round-dots']];
const aiToolIc = (name, src) => (AI_TOOL_IC.find(([re]) => re.test(src || name)) || [0, 'bolt'])[1];
const aiSecs = (s) => (s < 1 ? Math.max(0.1, s).toFixed(1) + 's' : s < 60 ? s.toFixed(s < 10 ? 1 : 0) + 's' : fmtDur(s));
const aiOpen = (k) => (AI.open.has(k) ? ' open' : '');

// a tool's JSON, indented and coloured. The panel cuts results at 1,500 characters, so it is often unfinished:
// laid out by walking it (string-aware), not by JSON.parse. '' when it isn't JSON.
function aiJSON(t) {
  const s = (t || '').trim();
  if (!/^[[{]/.test(s)) return '';
  try { JSON.parse(s); } catch { if (!/^[[{]\s*["[{\]}]/.test(s) || !s.endsWith('…')) return ''; }
  let o = '', d = 0, i = 0;
  const nl = () => '\n' + '  '.repeat(Math.max(d, 0));
  while (i < s.length) {
    const c = s[i];
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      const key = /^\s*:/.test(s.slice(j + 1, j + 9));
      o += `<span class="j-${key ? 'k' : 's'}">${esc(s.slice(i, j + 1))}</span>`;
      i = j + 1;
      continue;
    }
    if (c === '{' || c === '[') {
      const ws = s.slice(i + 1).match(/^\s*/)[0].length;
      if (s[i + 1 + ws] === (c === '{' ? '}' : ']')) { o += c + s[i + 1 + ws]; i += ws + 2; continue; }
      d++; o += c + nl();
    } else if (c === '}' || c === ']') { d--; o += nl() + c; }
    else if (c === ',') o += ',' + nl();
    else if (c === ':') o += ': ';
    else if (!/\s/.test(c)) {
      const w = s.slice(i).match(/^[^\s,:{}[\]"]+/)[0];
      o += `<span class="j-${/^(true|false|null)$/.test(w) ? 'b' : 'n'}">${esc(w)}</span>`;
      i += w.length;
      continue;
    }
    i++;
  }
  return o;
}

function aiStepHTML(s) {
  if (s.k === 'note') return `<div class="tr-s tr-note"><i class="tr-n"></i><div class="tr-t">${mdInline(s.text || '')}</div></div>`;
  if (s.k === 'think') {
    const first = (s.text || '').trim().split('\n')[0];
    return `<details class="tr-s tr-think" data-k="${esc(s.key)}"${aiOpen(s.key)}><summary><i class="tr-n"></i><span class="tr-l">Thinking</span>` +
      `<span class="tr-p">${esc(first)}</span></summary><div class="tr-b"><div class="tr-thought">${esc(s.text || '')}</div></div></details>`;
  }
  const [name, src] = aiTool(s.name);
  const st = s.state || 'ok';
  const tail = st === 'run' ? '<span class="tr-d run">running</span>' : st === 'err' ? '<span class="tr-d err">failed</span>' : s.dur ? `<span class="tr-d">${aiSecs(s.dur)}</span>` : '';
  const io = (label, text) => { const j = aiJSON(text); return `<div class="tr-io"><span>${label}</span><pre${j ? ' class="json"' : ''}>${j || esc(text)}</pre></div>`; };
  const body = (s.text ? io('in', s.text) : '') + (s.res ? io('out', s.res) : '');
  return `<details class="tr-s tr-tool ${st}" data-k="${esc(s.key)}"${aiOpen(s.key)}${body ? '' : ' data-empty'}><summary><i class="tr-n"></i>` +
    `<span class="tr-ic">${ic(aiToolIc(name, src))}</span><b>${esc(name)}</b>${src ? `<span class="tr-src">${esc(src)}</span>` : ''}` +
    `<code>${esc(s.text || '')}</code>${tail}</summary>${body ? `<div class="tr-b">${body}</div>` : ''}</details>`;
}

// a long trace folds its middle: the start and the latest steps stay in view
function aiTraceHTML(steps, live, key) {
  if (!steps.length) return '';
  let inner;
  if (!live && steps.length > 9) {
    const fk = key + ':fold';
    inner = steps.slice(0, 2).map(aiStepHTML).join('') +
      `<details class="tr-fold" data-k="${esc(fk)}"${aiOpen(fk)}><summary><i class="tr-n"></i><span>${plural(steps.length - 6, 'more step')}</span></summary>${steps.slice(2, -4).map(aiStepHTML).join('')}</details>` +
      steps.slice(-4).map(aiStepHTML).join('');
  } else inner = steps.map(aiStepHTML).join('');
  return `<div class="tr${live ? ' tr-live' : ''}">${inner}</div>`;
}

// the conversation's history (c: AI), Slack-style rows
function aiHistHTML(c) {
  // Hermes saves a turn as it goes (your message, then each step): while it runs, the live view below shows it,
  // so the history leaves out this conversation's items from that turn on, and takes them back once it's done
  const cut = c.live ? c.live.since - 1 : Infinity, mine = 'panel';
  const its = c.live ? c.items.filter((it) => !(it.ch === mine && it.t >= cut)) : c.items;
  if (!AI.state) return '<div class="skel"></div><div class="skel"></div>';
  if (!its.length && !c.live) {
    return `<div class="empty ai-empty">${ic('sparkle')}<b>Say hi to JARVIS</b>` +
      '<span>Ask for anything on this VM: start an agent, check CI, chart your data, read your mail. Your Telegram chat shows up here too.</span>' +
      (AI.state.err ? `<span class="err">${esc(AI.state.err)}</span>` : '') + '</div>'; // no error yet: still connecting
  }
  let h = c.more ? `<div class="ai-more"><button type="button" class="btn sm" data-aimore>${AI.loadingMore ? 'Loading…' : 'Earlier messages'}</button></div>` : '';
  let day = '';
  let turn = null; // the JARVIS turn being drawn: { ch, steps, key }
  const closeTurn = () => {
    if (!turn) return;
    h += aiTraceHTML(turn.steps, false, turn.key) + '</div>';
    turn = null;
  };
  // each day is a section: its pill sticks only while the day is on screen, then the next day's takes over
  const dayPill = (t) => { const d = aiDay(t); if (d !== day) { closeTurn(); h += (day ? '</section>' : '') + `<section class="ai-dayg"><div class="ai-day"><span>${esc(d)}</span></div>`; day = d; } };
  const reply = []; // what the owner said after each item (buttons it answered show as chosen)
  for (let i = its.length - 1, next = ''; i >= 0; i--) { reply[i] = next; if (its[i].role === 'user') next = its[i].text || ''; }
  // the last turn failed (a refusal sticks to a conversation's history): offer the way out
  const lastErr = its.findLastIndex((x) => x.ch === mine && x.role === 'error');
  const stuck = lastErr >= 0 && !its.slice(lastErr + 1).some((x) => x.ch === mine && x.role === 'assistant') ? lastErr : -1;
  for (const [i, it] of its.entries()) {
    dayPill(it.t);
    if (it.role === 'user') {
      closeTurn();
      h += aiUserHTML(it, false, '', { tools: true });
      continue;
    }
    if (it.role === 'event' && it.name === 'new_chat') { closeTurn(); h += '<div class="ai-new"><span>New conversation</span></div>'; continue; }
    if (it.role === 'event') { closeTurn(); h += aiEventHTML(it); continue; }
    if (turn && turn.ch !== it.ch) closeTurn(); // another channel's turn interleaved in time
    if (!turn) { turn = { ch: it.ch, steps: [], key: it.k }; h += `<div class="ai-a">${aiMeta('JARVIS', it.ch, aiTime(it.t))}`; }
    if (it.role === 'think' || it.role === 'note') { turn.steps.push({ k: it.role, text: it.text, key: it.k }); continue; }
    if (it.role === 'tool') { turn.steps.push({ k: 'tool', name: it.name, text: it.text, res: it.res, state: it.run ? 'run' : 'ok', key: it.k }); continue; }
    h += aiTraceHTML(turn.steps, false, turn.key); // the work, then what it came to
    turn.steps = [];
    h += it.role === 'error' ? `<div class="ai-err">${ic('alert-triangle')}<div class="md">${md(it.text || '')}</div></div>${i === stuck ? aiStuckHTML() : ''}`
      : `<div class="md ai-ans">${richMd(it.text || '', reply[i] || (c.live && i === its.length - 1 ? c.live.user : ''))}</div>` +
        `<div class="ai-acts">${aiAct('aire', it.k, 'undo', 'Reply to this')}${aiAct('aicopy', it.k, 'copy', 'Copy')}${aiAct('aiquote', it.k, 'quote-up', 'Quote in your reply')}</div>`;
  }
  closeTurn();
  return h + (day ? '</section>' : '');
}

// the turn in progress: your message, the steps so far (the running one pulsing), the answer as it streams
// what you sent while JARVIS was answering: it goes out when the turn ends, in order (assistant.go's queue)
const aiWakeText = '[Your background work finished: its results are above. Answer what I asked for now.]'; // assistant.go aiWake
const aiQueueHTML = (c) => c.queue.map((q) => aiUserHTML({ text: q.text, ch: 'panel', t: q.t }, false,
  `<span class="q-l">${ic('clock-circle')}Sends when JARVIS is done<button type="button" class="q-x" data-aiunq="${esc(q.id)}" title="Take it back into your box">Edit</button></span>`)
  .replace('class="msg-u ai-u', 'class="msg-u ai-u queued')).join('');

function aiNowHTML(c) {
  const l = c.live;
  if (!l) return aiQueueHTML(c);
  const steps = (l.steps || []).map((s, i) => ({ ...s, key: 'live:' + i }));
  const run = steps.findLast((s) => s.state === 'run');
  const status = run ? `Running ${aiTool(run.name)[0]}` : l.text ? '' : steps.length ? 'Working' : 'Thinking';
  return (l.user === aiWakeText ? '' : aiUserHTML({ text: l.user, ch: 'panel', t: l.since }, true)) +
    `<div class="ai-a ai-going">${aiMeta('JARVIS', 'panel', 'now')}${aiTraceHTML(steps, true, 'live')}` +
    (l.text ? `<div class="md ai-ans">${richMd(l.text, '', { partial: true })}</div>` : '') + // partial: still streaming, so a block open at the end waits instead of failing
    (status ? `<div class="ai-status"><i class="ai-pulse"></i>${shim(status + '…')}</div>` : '') + '</div>' + aiQueueHTML(c);
}

// the control room's overview ends with the channels and connections (ai-control.js draws the rest)
function aiConnHTML() {
  const st = AI.state || {};
  const p = st.platforms || {};
  const g = AI.google;
  const row = (ok, title, detail, action = '') => `<div class="check ${ok === null ? '' : ok ? 'ok' : 'warn'}"><span class="ic">${ic(ok ? 'check-circle-f' : ok === null ? 'info-circle' : 'alert-triangle')}</span>` +
    `<div class="ai-row"><b>${title}</b><span class="muted">${detail}</span></div>${action}</div>`;
  const dash = (path, label) => `<a class="btn sm" href="/hermes${path}" target="_blank" rel="noopener">${label}${ic('arrow-up-right')}</a>`;
  return `<div class="sec-h"><h2>${ic('plug')}Channels</h2></div><div class="card flush">` +
    row(!!st.up, 'JARVIS (Hermes)', st.up ? 'Running' + (st.model ? ' · last model ' + esc(st.model) : '') : esc(st.err || 'Not running: start projects/vm-agent/run-agent.sh'), dash('/logs', 'Logs')) +
    row(p.api_server === 'connected', 'Panel chat', esc(p.api_server || 'not connected')) +
    aiTelegramHTML(p.telegram, row) +
    '</div>' +
    `<div class="sec-h"><h2>${ic('sparkle')}Models</h2><span class="muted">Pick per task with /model in any chat</span></div><div class="card flush">` +
    row(null, 'Providers and keys', 'Default: Claude Opus 5.5 (ANTHROPIC_API_KEY). Add other providers’ keys (OpenRouter, OpenAI) to switch per task with /model.', dash('/models', 'Models')) +
    '</div>' +
    `<div class="sec-h"><h2>${ic('global')}Google</h2><span class="muted">Gmail and Calendar</span></div><div class="card flush">` +
    row(g ? g.client : false, 'OAuth client', g?.client ? 'Saved' : 'Google Cloud → APIs: enable Gmail and Calendar → Credentials → OAuth client, type Desktop app → download the JSON. Publish the consent screen to production (testing sign-ins expire in 7 days).',
      `<label class="btn sm">${ic('upload2')}${g?.client ? 'Replace' : 'Upload'}<input type="file" accept="application/json,.json" data-aigoogle hidden></label>`) +
    row(g ? g.token : false, 'Signed in', g?.token ? 'JARVIS can read and send mail and manage your calendar' : 'After the upload, ask JARVIS to connect Google: it sends a sign-in link, you paste back the page it lands on.',
      g?.client && !g?.token ? `<button type="button" class="btn sm primary" data-aiask="Connect my Google account (Gmail and Calendar) with the google-workspace skill. Send me the sign-in link and tell me what to paste back.">Connect</button>` : '') +
    '</div>' +
    `<div class="sec-h"><h2>${ic('puzzle')}More connections</h2></div><div class="card flush">` +
    row(null, 'MCP servers', 'Any service with an MCP server: Notion, Linear, GitHub, Slack, databases… from the catalog or by URL/command.', dash('/mcp', 'MCP')) +
    row(null, 'Everything else', 'Hermes’ full dashboard: config, sessions, pairing, webhooks, API keys.', dash('/', 'Dashboard')) +
    '</div>';
}

// Telegram, set right here: the bot token (write-only: the panel only ever says whether one is saved) and your user
// id go to Hermes' .env; a restart of the gateway connects it. AI.tg: what /api/ai/telegram reports.
function aiTelegramHTML(state, row) {
  const tg = AI.tg || {};
  const ready = tg.token && tg.users;
  const detail = state === 'connected' ? `Connected${tg.users ? ' · only ' + esc(tg.users) + ' can talk to it' : ''}`
    : state ? esc(state) + (ready ? ' · restart if you just saved' : '')
    : ready ? 'Saved: restart JARVIS to connect' : 'Not set up yet: two things from Telegram, below';
  const restart = ready && state !== 'connected'
    ? `<button type="button" class="btn sm${AIC.arm === 'restart' ? ' danger' : ' primary'}" data-aicrestart>${ic('arrow-rotate')}${AIC.arm === 'restart' ? 'Tap again to restart' : 'Restart to connect'}</button>` : '';
  return row(state === 'connected' ? true : false, 'Telegram', detail, restart) +
    `<form class="aic-tg" data-aitgform autocomplete="off">` +
    `<label class="fld">Bot token <span class="faint">${tg.token ? '· saved' : '· from @BotFather: /newbot'}</span>` +
    `<input id="tg-token" type="password" autocomplete="off" spellcheck="false" placeholder="${tg.token ? 'Saved · type a new one to replace it' : '123456789:AA…'}"></label>` +
    `<label class="fld">Your Telegram user id <span class="faint">· from @userinfobot; only these ids can talk to JARVIS</span>` +
    `<input id="tg-users" inputmode="numeric" autocomplete="off" placeholder="e.g. 123456789" value="${esc(tg.users || '')}"></label>` +
    `<div class="aic-tg-a"><button type="submit" class="btn sm primary">${ic('check')}Save</button></div></form>`;
}

async function aiTelegramLoad() {
  const r = await api('/api/ai/telegram').catch(() => null);
  if (r?.status === 200) { AI.tg = r; if (AI.conn) aicBump(); }
}

document.addEventListener('submit', async (e) => {
  if (!e.target.matches('[data-aitgform]')) return;
  e.preventDefault();
  const token = $('#tg-token').value.trim();
  const users = $('#tg-users').value.trim();
  const body = {};
  if (token) body.token = token;
  if (users && users !== (AI.tg?.users || '')) body.users = users;
  if (!Object.keys(body).length) return toast('Nothing new to save');
  const r = await api('/api/ai/telegram', body).catch(() => ({ status: 0, error: "The panel can't be reached" }));
  if (r.status !== 200) return toast(r.error || `Error ${r.status}`, true);
  $('#tg-token').value = '';
  AI.tg = r;
  toast(r.token && r.users ? 'Saved. Restart JARVIS to connect Telegram' : 'Saved');
  aicBump();
});

// ---- actions ----
function aiSendState() {
  const b = $('#ai-send');
  if (!b) return;
  const ta = $('#ai-text'), has = !!ta.value.trim() || AI.files.length > 0;
  const stop = !!AI.live && !has; // while JARVIS answers: Stop, or, once you've typed, queue it
  b.classList.toggle('stop', stop);
  b.innerHTML = stop ? ic('stop-f') : NPB_SEND;
  b.setAttribute('aria-label', stop ? 'Stop' : AI.live ? 'Queue it: sends when JARVIS is done' : 'Send');
  b.title = b.getAttribute('aria-label');
  b.disabled = !stop && (!has || AI.files.some((f) => !f.path)); // photos still uploading
  const clr = $('#ai-clear');
  if (clr) clr.hidden = !has;
  ta.placeholder = AI.live ? 'Message JARVIS: sends when it’s done' : 'Message JARVIS';
}

async function aiSubmit() {
  const ta = $('#ai-text');
  const text = ta.value.trim();
  const paths = (doc) => AI.files.filter((f) => !!f.doc === doc).map((f) => f.path).filter(Boolean);
  const images = paths(false), files = paths(true);
  const slash = /^\/(new|reset|clear|model)\b\s*([\s\S]*)$/i.exec(text); // the panel's own: they never reach the model
  if (slash && !images.length && !files.length) {
    ta.value = '';
    try { sessionStorage.removeItem('aiDraft'); } catch { /* no storage */ }
    aiGrow(ta);
    aiSendState();
    const arg = slash[2].trim();
    if (slash[1].toLowerCase() !== 'model') return aiNewChat();
    return arg ? aiSetModel(arg === 'default' ? '' : arg) : aiGo('control:overview');
  }
  if (!text && !images.length && !files.length) { if (AI.live) await api('/api/ai/stop', {}).catch(() => {}); return; } // the empty box's button is Stop
  if (!(await aiSend(aiReplyWrap('ai', text), images, files))) return;
  aiReplyTo('');
  for (const f of AI.files) aiRmURL(f);
  AI.files = [];
  aiFilesRender();
  ta.value = '';
  try { sessionStorage.removeItem('aiDraft'); } catch { /* no storage */ }
  aiGrow(ta);
  aiSendState();
}

// aiSend(text): a message to JARVIS from the Panel (the composer, a reply button, a rule taught in Memory). While
// it answers, the panel queues it and sends it when that turn ends.
async function aiSend(text, images = [], files = []) {
  if (!String(text ?? '').trim() && !images.length && !files.length) { $('#ai-text')?.focus(); return false; } // nothing to send: the box, to type it
  const r = await api('/api/ai/send', { text, images, files }).catch(() => ({ status: 0, error: "The panel can't be reached" }));
  if (r.status !== 200) { toast(r.error || `Error ${r.status}`, true); return false; }
  aiConnToggle(false); // sent from settings or the files: show the chat it went to
  if (AI.tab !== 'msgs') aiTab('msgs');
  return true;
}

// a reply button's "open": a terminal's chat, a panel page, or a tab of the control room
function aiGo(target) {
  const [kind, rest] = [target.split(':')[0], target.slice(target.indexOf(':') + 1)];
  if (kind === 'control') { aiConnToggle(true); return aicTab(rest || 'overview'); }
  noteGo(target);
}

async function aiMore() {
  if (AI.loadingMore || !AI.items.length) return;
  AI.loadingMore = true;
  aiRender();
  const r = await api(`/api/ai/history?before=${encodeURIComponent(AI.items[0].k)}`).catch(() => ({ status: 0 }));
  AI.loadingMore = false;
  if (r.status === 200) {
    const h0 = document.documentElement.scrollHeight;
    AI.items = (r.items || []).concat(AI.items);
    AI.more = !!r.more;
    AI.v++;
    aiRender();
    scrollTo(0, scrollY + document.documentElement.scrollHeight - h0); // stay on the message you were reading
  } else aiRender();
}

async function aiGoogle() {
  const r = await api('/api/ai/google').catch(() => null);
  if (r?.status === 200) { AI.google = r; if (AI.conn) aiRender(); }
}

function aiClick(e) {
  const tb = e.target.closest('[data-aitab]');
  if (tb) return aiTab(tb.dataset.aitab);
  const ao = e.target.closest('[data-artopen]');
  if (ao) return artOpen(ao.closest('.art'));
  if (AI.conn && aicClick(e)) return;
  const unq = e.target.closest('[data-aiunq]');
  if (unq) { // Edit: out of the queue, back into the box (after what's there), as ↑ does in a terminal
    unq.disabled = true;
    const q = AI.queue.find((x) => x.id === unq.dataset.aiunq);
    return api('/api/ai/unqueue', { id: unq.dataset.aiunq }).then((r) => {
      if (r.status !== 200) return toast('Already sent', true);
      const ta = $('#ai-text');
      if (q && ta) { ta.value = ta.value.trim() ? ta.value.replace(/\s+$/, '') + '\n\n' + q.text : q.text; aiGrow(ta); aiSendState(); ta.focus(); }
    });
  }
  if (e.target.closest('[data-aiclear]')) { // Clear: the box, its photos, the draft
    const ta = $('#ai-text');
    for (const f of AI.files) URL.revokeObjectURL(f.url);
    AI.files = [];
    aiFilesRender();
    ta.value = '';
    try { sessionStorage.removeItem('aiDraft'); } catch { /* no storage */ }
    aiGrow(ta);
    aiSendState();
    return ta.focus();
  }
  if (e.target.closest('[data-ainew]')) return aiNewChat();
  if (e.target.closest('#ai-down')) return scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
  const att = e.target.closest('[data-aiattach],[data-airmfile]');
  if (att) { const f = AI.files[+att.dataset.airmfile]; return att.dataset.airmfile ? f && aiRmFile(f) : $('#ai-file').click(); }
  const cp = e.target.closest('.cb-copy');
  if (cp) return copy(cp.closest('.cb').querySelector('code').textContent, cp);
  if (e.target.closest('[data-aiother]')) { const ta = $('#ai-text'); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); return; } // "Other": type your own answer
  const re = e.target.closest('[data-aire]');
  if (re) return aiReplyTo(re.dataset.aire);
  if (e.target.closest('[data-airex]')) return aiReplyTo('');
  const aq = e.target.closest('[data-aiq]');
  if (aq) return aiReplyJump(aq);
  const rq = e.target.closest('[data-aicopy],[data-aiquote]'); // a reply's Copy or Quote (app.js copy, quoteIntoComposer)
  if (rq) { const k = rq.dataset.aicopy ?? rq.dataset.aiquote, text = AI.items.find((x) => x.k === k)?.text || ''; return rq.dataset.aicopy !== undefined ? copy(text, rq) : quoteIntoComposer(text); }
  if (e.target.closest('details[data-empty] > summary')) return e.preventDefault(); // a call with nothing to show
  const t = e.target.closest('[data-aiconn],[data-aimore],[data-aiask],[data-aisend],[data-aiopen],[data-aisort]');
  if (!t) return;
  if (t.hasAttribute('data-aiconn')) aiConnToggle();
  else if (t.hasAttribute('data-aimore')) aiMore();
  else if (t.dataset.aiopen) aiGo(t.dataset.aiopen);
  else if (t.dataset.aisort) richSort(t.closest('th'));
  else aiSend(t.dataset.aisend ?? t.dataset.aiask).then((ok) => { if (ok && t.dataset.aisend) { t.classList.add('chosen'); for (const b of t.parentElement.querySelectorAll('[data-aisend]')) b.disabled = true; } });
}

document.addEventListener('change', (e) => { if (e.target.matches('[data-aicmodel]')) aiSetModel(e.target.value); });
document.addEventListener('change', async (e) => {
  if (!e.target.matches('[data-aigoogle]')) return;
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  const r = await fetch('/api/ai/google', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: await f.text() })
    .then(async (x) => ({ status: x.status, ...(await x.json().catch(() => ({}))) })).catch(() => ({ status: 0 }));
  if (r.status !== 200) return toast(r.error || `Error ${r.status}`, true);
  toast('Google client saved');
  aiGoogle();
});

document.addEventListener('focusout', (e) => { if (AI.conn && e.target.closest?.('#ai-conns')) setTimeout(() => aiRender(), 0); }); // catch up on what typing held back

document.addEventListener('visibilitychange', () => {
  if (S.view !== 'ai') return;
  if (document.hidden) aiStop(); else if (!AI.es) aiConnect();
});

// ---- artifacts: a page or picture an agent made (a design, a mockup, a report), shown in the chat by an ```artifact
// block ({"path", "title", "by", "note"}): a live preview in the message; Review opens it full screen with the comment
// layer (web/review.js, put in by /api/fs/raw?review=1): pins you drop on it, kept in "<page>.comments.json", and
// "Send to the agents" hands them to this chat, which has the agent that made it act on them ----
const artURL = (p, review) => '/api/fs/raw?path=' + encodeURIComponent(p) + (review ? '&review=1' : '');
const artImg = (p) => /\.(png|jpe?g|gif|webp|avif)$/i.test(p);
RICH_BLOCKS.artifact = function artCard(a) {
  const p = String(a.path || '');
  if (!p.startsWith('/')) throw new Error('no path');
  const name = p.split('/').pop(), title = a.title || name;
  const view = artImg(p) ? `<img class="art-f" src="${esc(artURL(p))}" alt="" loading="lazy">`
    : `<iframe class="art-f" data-src="${esc(p)}" sandbox="allow-scripts" src="${esc(artURL(p))}" loading="lazy" tabindex="-1" title="${esc(title)}"></iframe>`;
  return `<div class="art" data-art="${esc(p)}" data-arttitle="${esc(title)}"><div class="art-h">${ic('pen-tool')}<div class="art-t"><b>${esc(title)}</b>` +
    `<span>${esc([a.by, name].filter(Boolean).join(' · '))}</span></div><button type="button" class="btn sm primary" data-artopen>${ic('chat-round-dots')}Review and comment</button></div>` +
    (a.note ? `<p class="art-n">${esc(a.note)}</p>` : '') + `<button type="button" class="art-v" data-artopen aria-label="Review ${esc(title)}">${view}</button></div>`;
};
// a chat redraws as a whole: its previews step aside and come back, still loaded (Element.moveBefore keeps a frame's
// state; without it they reload)
function artKeep(el, redraw) {
  const old = [...el.querySelectorAll('iframe.art-f')];
  let hold = null;
  if (old.length && el.moveBefore) { hold = document.createElement('div'); hold.hidden = true; document.body.append(hold); for (const f of old) hold.moveBefore(f, null); }
  redraw();
  if (!hold) return;
  for (const f of el.querySelectorAll('iframe.art-f')) { const o = old.find((x) => x.dataset.src === f.dataset.src && x.parentNode === hold); if (o) { f.parentNode.moveBefore(o, f); f.remove(); } }
  hold.remove();
}
// Review: the page opens beside the chat, its marks going to the chat it was shown in (artside.js)
function artOpen(card) {
  artSide(card.dataset.art, card.dataset.arttitle, { kind: 'main' });
}

