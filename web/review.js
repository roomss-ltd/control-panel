// Review layer: the panel injects this into an agent's HTML page it shows beside a chat (/api/fs/raw?review=1, fs.go).
// It runs inside the page's sandbox (no storage, no network) and draws the marks you make with the tools in the
// panel's header (artside.js): a pin (comment anywhere), a highlight (select text, say what to change), and pen,
// arrow, box and text drawn over the page. Each mark carries what it points at in words an agent can find in the
// source. The panel keeps them in "<page>.comments.json" ({type:'cp-comments', op:'load'|'save'}) and sends them.
// A mark: {id, kind, at, x, y, el?, pts?, target, quote?, text, label?, done?, ask?, thread?, replies?: [{by: 'owner' |
// 'agent', text, at}]}. x, y is the point it is about (x a fraction of the page's width, y in px); el {p, fx, fy}
// names the element under that point (a CSS path) and where in its box the point is, so the mark follows that
// element when the page reflows (another width, a phone); a box also keeps its size against it (el.fw, el.fh), and a
// highlight follows its quote. Without either, x, y stand. The agent answers on the page by appending to a mark's replies; they come in live
// (op 'loaded') and show in the pin's pop, where you can reply in turn ({op:'save', reply: <mark id>, text}).
// A mark with a thread is a side thread with the chat's Claude (artside.js, btw.js): its pin is a Figma-style one
// showing the thread (op 'threads': {states: {<mark id>: 'running' | 'replied' | 'failed' | 'resolved'}, counts:
// {<mark id>: entries}, unread: {<mark id>: true}}): its number of entries, a fill when replies are unread (it pulses
// once as each arrives), a green check once resolved. A click on it asks the panel to open the thread's popover over
// the pin ({op:'open', id, rect}) instead of the pop here. Each save carries html: {<mark id>: the HTML of the
// element a mark made here is on}, which the panel hands to the thread as context (never saved with the marks).
// Everything lives in a shadow root, so the page's own CSS can't reach it and it can't reach the page's.
(() => {
  if (window.parent === window || window.__cpReview) return;
  window.__cpReview = true;
  const post = (o) => parent.postMessage({ type: 'cp-comments', ...o }, '*');
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647';
  const root = host.attachShadow({ mode: 'open' });
  const C = '#9a7bff';
  root.innerHTML = `<style>
:host{all:initial}
*{box-sizing:border-box;font:500 13px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
svg{position:absolute;left:0;top:0;overflow:visible;pointer-events:none}
svg.on{pointer-events:auto;cursor:crosshair}
.pin{position:absolute;width:24px;height:24px;margin:-24px 0 0 0;border-radius:12px 12px 12px 2px;background:${C};color:#fff;display:grid;place-items:center;font-weight:700;font-size:11px;cursor:pointer;box-shadow:0 0 0 2px #fff,0 4px 12px rgba(0,0,0,.4)}
.pin.done{background:#737373}
.pin i{position:absolute;right:-9px;top:-7px;min-width:15px;height:15px;padding:0 3px;border-radius:8px;background:#1c1c1c;color:#fff;box-shadow:0 0 0 1.5px #fff;font:700 10px/15px ui-sans-serif,system-ui,sans-serif;font-style:normal;text-align:center}
.pin.flash{animation:f 1s 2}@keyframes f{50%{transform:scale(1.4)}}
.pin b{position:absolute;right:-5px;top:-5px;width:11px;height:11px;border-radius:50%;box-shadow:0 0 0 2px #fff}
.pin b.running{background:#fbbf24;animation:p 1.2s ease-in-out infinite}@keyframes p{50%{opacity:.35}}
.pin b.failed{background:#f87171}
.pin.th{width:30px;height:30px;margin-top:-30px;border-radius:15px 15px 15px 3px;background:#fff;box-shadow:0 0 0 1px rgba(0,0,0,.1),0 4px 14px rgba(0,0,0,.35);transform-origin:0 100%}
.pin.th>span{width:22px;height:22px;border-radius:50%;display:grid;place-items:center;background:#3d3d3d;color:#fff;font:700 11px/1 ui-sans-serif,system-ui,sans-serif}
.pin.th.unread>span{background:${C}}.pin.th.done>span{background:#8a8a8a}
.pin.th.resolved{transform:scale(.82)}.pin.th.resolved>span{background:#16a34a}.pin.th svg{position:static}
.pin.th.pulse{animation:pu .9s cubic-bezier(.23,1,.32,1) 1}@keyframes pu{0%{transform:scale(1)}35%{transform:scale(1.3)}100%{transform:scale(1)}}
.pop{position:absolute;width:290px;padding:10px;border-radius:12px;background:#1c1c1c;color:#e5e5e5;box-shadow:0 0 0 1px rgba(255,255,255,.12),0 16px 40px rgba(0,0,0,.6);display:flex;flex-direction:column;gap:8px}
.pop small{color:#a3a3a3;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pop q{color:#d8ccff;font-style:italic;overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical}
.pop p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.reps{display:flex;flex-direction:column;gap:6px;max-height:240px;overflow:auto}
.reps:empty{display:none}
.rep{padding:6px 8px;border-radius:8px;background:#262626}
.rep.agent{background:#241f38}
.rep b{display:block;color:#a3a3a3;font-size:11px;font-weight:600}
.rep span{display:block;white-space:pre-wrap;overflow-wrap:anywhere}
.pop textarea.re{min-height:40px}
textarea{width:100%;min-height:64px;resize:vertical;padding:8px;border-radius:8px;border:1px solid #404040;background:#111;color:#f5f5f5}
textarea:focus{outline:none;border-color:${C}}
.row{display:flex;gap:6px;justify-content:flex-end}
button{border:0;border-radius:999px;padding:5px 12px;background:#2a2a2a;color:#e5e5e5;cursor:pointer}
button:hover{background:#333}button.go{background:#f5f5f5;color:#000}
.selbar{position:absolute;display:flex;gap:4px;padding:4px;border-radius:999px;background:#1c1c1c;box-shadow:0 0 0 1px rgba(255,255,255,.12),0 8px 24px rgba(0,0,0,.5)}
.selbar[hidden]{display:none}
</style><svg class="ink"></svg><div class="pins"></div>`;
  const $ = (s) => root.querySelector(s);
  const svg = $('.ink');
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let marks = [], tool = '', pop = null, popId = '', cur = null, threads = {}, counts = {}, unread = {};
  const pulsed = new Set(); // "<mark id>:<entries>" whose unread pin already pulsed
  const outerOf = new Map(); // mark id → the HTML of the element it is on (marks made since this page loaded)
  const CHECK = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const T_SAYS = { running: 'Claude is on it', replied: 'Claude replied', failed: 'The thread failed', resolved: 'Resolved' };
  const docW = () => Math.max(document.documentElement.scrollWidth, 1);
  const docH = () => Math.max(document.documentElement.scrollHeight, 1);
  const X = (fx) => fx * docW(); // x is kept as a fraction of the page's width (it reflows), y in px

  // pathOf: a CSS path to el from the body (or from the nearest unique id), by tag and place among its siblings
  function pathOf(el) {
    const parts = [];
    for (; el?.parentElement && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return ['#' + CSS.escape(el.id), ...parts].join('>');
      parts.unshift(`${el.localName}:nth-child(${[...el.parentElement.children].indexOf(el) + 1})`);
    }
    return parts.length && el === document.body ? 'body>' + parts.join('>') : '';
  }
  // pinTo sets the point mark m is about (page px, px, py) and the element it is on there
  function pinTo(m, el, px, py) {
    m.x = px / docW(); m.y = py;
    const p = el ? pathOf(el) : '', r = el?.getBoundingClientRect();
    if (p && r?.width && r.height) m.el = { p, fx: +((px - scrollX - r.left) / r.width).toFixed(4), fy: +((py - scrollY - r.top) / r.height).toFixed(4) };
  }
  // where: the page point mark m is about now and the size of what it is on, [x, y, w, h] (w, h 0 for a quote), from
  // its quote (its end, where a highlight's pin sits) or its element; null when neither is on the page
  function where(m) {
    const at = (r, fx = 0, fy = 0) => (r && (r.width || r.height) ? [r.left + scrollX + fx * r.width, r.top + scrollY + fy * r.height, r.width, r.height] : null);
    if (m.kind === 'hl' && m.quote) { const p = at(lastRect(findText(m.quote)), 1, 1); if (p) return [p[0], p[1], 0, 0]; }
    if (typeof m.el?.p !== 'string') return null;
    let e = null;
    try { e = document.querySelector(m.el.p); } catch {} // a path the page's markup no longer parses
    return e ? at(e.getBoundingClientRect(), +m.el.fx || 0, +m.el.fy || 0) : null;
  }
  // offs: by mark id, [dx, dy, w, h]: how far each mark has moved with what it is on since it was made, and the size
  // of what it is on now (0: unknown), worked out on each draw
  let offs = new Map();
  const off = (m) => offs.get(m.id) || [0, 0, 0, 0];
  // boxEl: the element a box is about: from the one at its middle up, the one whose box matches it best (overlap
  // over union), so a box drawn around a card is about the card, not the text at its centre
  function boxEl(el, x0, y0, x1, y1) {
    let best = el, score = -1;
    for (let e = el; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      const r = e.getBoundingClientRect(), L = r.left + scrollX, T = r.top + scrollY;
      const iw = Math.max(0, Math.min(x1, L + r.width) - Math.max(x0, L)), ih = Math.max(0, Math.min(y1, T + r.height) - Math.max(y0, T));
      const sc = (iw * ih) / ((x1 - x0) * (y1 - y0) + r.width * r.height - iw * ih || 1);
      if (sc > score) [best, score] = [e, sc];
    }
    return best;
  }
  // boxRect: a box mark's [x, y, w, h] now: centred on its element's point, at the size it had against that element
  // (fw, fh: a box around a card stays around it at any width), else its drawn corners moved with it
  function boxRect(m) {
    const [dx, dy, w, h] = off(m);
    if (m.el?.fw > 0 && m.el.fh > 0 && w && h) { const bw = m.el.fw * w, bh = m.el.fh * h; return [X(m.x) + dx - bw / 2, m.y + dy - bh / 2, bw, bh]; }
    const p = (m.pts || []).map(([fx, y]) => [X(fx) + dx, y + dy]);
    if (p.length < 2) return null;
    const [[a, b], [c, d]] = [p[0], p[p.length - 1]];
    return [Math.min(a, c), Math.min(b, d), Math.abs(c - a), Math.abs(d - b)];
  }

  // what a point is on, in words an agent can find in the page's source
  function describe(el) {
    if (!el || el === document.documentElement || el === document.body) return 'the page';
    const bits = [];
    const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    bits.push(`<${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}>`);
    if (txt) bits.push(`"${txt}"`);
    let h = el.closest('section, article, header, main, [id]')?.querySelector('h1, h2, h3');
    if (!h) for (let p = el; p && !h; p = p.previousElementSibling || p.parentElement) if (/^H[1-3]$/.test(p.tagName)) h = p;
    if (h && !h.contains(el)) bits.push(`under "${h.textContent.replace(/\s+/g, ' ').trim().slice(0, 60)}"`);
    return bits.join(' ');
  }
  const elAt = (px, py) => { // the page's element at a page point (our own layer stepped aside)
    host.style.display = 'none';
    const el = document.elementFromPoint(px - scrollX, py - scrollY);
    host.style.display = '';
    return el;
  };
  const at = (px, py) => describe(elAt(px, py));
  // outer: the element a mark is on as HTML, for its side thread: climbing to the first that says enough to find it
  // (200 characters, never past a child of the body), cut at 3,000
  function outer(el) {
    const top = (e) => !e.parentElement || e.parentElement === document.body || e.parentElement === document.documentElement;
    if (!el || el === document.body || el === document.documentElement) return '';
    while (el.outerHTML.length < 200 && !top(el)) el = el.parentElement;
    return el.outerHTML.length > 3000 ? el.outerHTML.slice(0, 3000) + '…' : el.outerHTML;
  }

  // highlights: the quoted text found again in the page after a reload, painted with the CSS Custom Highlight API
  const hlStyle = document.createElement('style');
  hlStyle.textContent = '::highlight(cp-review){background:rgba(154,123,255,.35)}';
  (document.head || document.documentElement).append(hlStyle);
  function findText(q) {
    const w = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let norm = '';
    const map = []; // map[i]: the [node, offset] of the i-th character of the page's text, whitespace runs as one space
    for (let n; (n = w.nextNode());) {
      if (n.parentElement?.closest('script, style, noscript')) continue;
      for (let o = 0; o < n.data.length; o++) {
        const sp = /\s/.test(n.data[o]);
        if (sp && norm.endsWith(' ')) continue;
        norm += sp ? ' ' : n.data[o];
        map.push([n, o]);
      }
    }
    const want = q.replace(/\s+/g, ' ').trim().slice(0, 200);
    const i = norm.indexOf(want);
    if (i < 0 || !want) return null;
    const r = document.createRange();
    const [en, eo] = map[i + want.length - 1];
    try { r.setStart(...map[i]); r.setEnd(en, eo + 1); } catch { return null; }
    return r;
  }
  // lastRect: the box of a range's last line. A highlight's pin sits at its end, as Figma's text comments do: the
  // bubble rises over the words after the passage, not over the line above its start.
  function lastRect(r) { const rs = r?.getClientRects(); return rs?.length ? rs[rs.length - 1] : r?.getBoundingClientRect(); }
  function paintHighlights() {
    if (!window.CSS?.highlights || typeof Highlight === 'undefined') return;
    const rs = marks.filter((m) => m.kind === 'hl' && !m.done && m.quote).map((m) => findText(m.quote)).filter(Boolean);
    CSS.highlights.set('cp-review', new Highlight(...rs));
  }

  // the marks: pins as DOM, the rest as SVG paths over the whole page
  const arrowHead = (x1, y1, x2, y2) => { const a = Math.atan2(y2 - y1, x2 - x1), l = 14; return `M${x2} ${y2}L${x2 - l * Math.cos(a - 0.45)} ${y2 - l * Math.sin(a - 0.45)}M${x2} ${y2}L${x2 - l * Math.cos(a + 0.45)} ${y2 - l * Math.sin(a + 0.45)}`; };
  function shape(m) {
    const [dx, dy] = off(m), p = (m.pts || []).map(([fx, y]) => [X(fx) + dx, y + dy]);
    const st = `fill="none" stroke="${C}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"`;
    if (m.kind === 'pen' && p.length) return `<path ${st} d="M${p.map((q) => q.join(' ')).join('L')}"/>`;
    if (m.kind === 'arrow' && p.length > 1) { const [[a, b], [c, d]] = [p[0], p[p.length - 1]]; return `<path ${st} d="M${a} ${b}L${c} ${d}${arrowHead(a, b, c, d)}"/>`; }
    if (m.kind === 'box') { const b = boxRect(m); return b ? `<rect ${st} rx="4" x="${b[0]}" y="${b[1]}" width="${b[2]}" height="${b[3]}"/>` : ''; }
    if (m.kind === 'text' && p.length) return `<text x="${p[0][0]}" y="${p[0][1]}" fill="${C}" stroke="#fff" stroke-width="4" paint-order="stroke" font-size="18" font-weight="700" font-family="ui-sans-serif,system-ui,sans-serif">${esc(m.label || '')}</text>`;
    return '';
  }
  // where a mark's number sits: a pin's point, a box's corner, a shape's first point, moved with what it is on
  const anchor = (m) => {
    if (m.kind === 'box' && boxRect(m)) return boxRect(m).slice(0, 2);
    const [dx, dy] = off(m), [x, y] = m.kind === 'pin' || m.kind === 'hl' ? [X(m.x), m.y] : m.pts?.length ? [X(m.pts[0][0]), m.pts[0][1]] : [0, 0];
    return [x + dx, y + dy];
  };
  const ink = () => { svg.innerHTML = marks.filter((m) => !m.done).map(shape).join('') + (cur ? shape(cur) : ''); };
  function draw() {
    offs = new Map();
    for (const m of marks) { const p = where(m); if (p) offs.set(m.id, [p[0] - X(m.x), p[1] - m.y, p[2], p[3]]); }
    svg.setAttribute('width', docW()); svg.setAttribute('height', docH());
    ink();
    $('.pins').innerHTML = marks.map((m, i) => {
      const [x, y] = anchor(m), n = Array.isArray(m.replies) ? m.replies.length : 0, t = m.thread ? threads[m.id] : '';
      if (t in T_SAYS) { // a side thread's pin: its entries, unread replies filled (a pulse as each arrives), resolved a check
        const k = +counts[m.id] || 1, un = !!unread[m.id] && t !== 'resolved', key = m.id + ':' + k, pulse = un && !pulsed.has(key);
        if (pulse) pulsed.add(key);
        const say = t === 'resolved' ? T_SAYS[t] : `${un ? 'Unread reply' : T_SAYS[t]} · ${k} ${k === 1 ? 'entry' : 'entries'}`;
        return `<div class="pin th ${t}${un ? ' unread' : ''}${m.done && t !== 'resolved' ? ' done' : ''}${pulse ? ' pulse' : ''}" data-i="${i}" style="left:${x}px;top:${y}px" title="${esc(say)}">` +
          `<span>${t === 'resolved' ? CHECK : k}</span>${t === 'running' || t === 'failed' ? `<b class="${t}"></b>` : ''}</div>`;
      }
      const badge = n ? `<i title="${n} ${n === 1 ? 'reply' : 'replies'}">${n}</i>` : '';
      return m.done && m.kind !== 'pin' && !n && !m.thread ? '' : `<div class="pin${m.done ? ' done' : ''}" data-i="${i}" style="left:${x}px;top:${y}px">${i + 1}${badge}</div>`;
    }).join('');
    paintHighlights();
  }
  const save = () => { post({ op: 'save', comments: marks, html: Object.fromEntries(outerOf) }); draw(); };
  const close = () => { pop?.remove(); pop = null; popId = ''; post({ op: 'busy', busy: false }); };

  function openPop(x, y, html) {
    pop?.remove();
    pop = document.createElement('div');
    pop.className = 'pop';
    pop.style.left = Math.max(4, Math.min(x + 8, docW() - 300)) + 'px';
    pop.style.top = y + 8 + 'px';
    pop.innerHTML = html;
    root.append(pop);
    post({ op: 'busy', busy: true });
    return pop;
  }
  // a new mark: say what should change (a drawing may go without words)
  function ask(m, x, y, optional) {
    const p = openPop(x, y, `<small>${esc(m.target)}</small>${m.quote ? `<q>${esc(m.quote)}</q>` : ''}<textarea placeholder="${optional ? 'What should change here? (optional)' : 'What should change here?'}"></textarea><div class="row"><button type="button" data-p="x">Cancel</button><button type="button" class="go" data-p="ok">Save</button></div>`);
    const ta = p.querySelector('textarea');
    ta.focus({ preventScroll: true });
    const ok = () => { const t = ta.value.trim(); if (!t && !optional) return cancel(); m.text = t; marks.push(m); close(); save(); };
    const cancel = () => { close(); draw(); };
    ta.addEventListener('keydown', (k) => { if (k.key === 'Enter' && !k.shiftKey) { k.preventDefault(); ok(); } if (k.key === 'Escape') cancel(); });
    p.addEventListener('click', (k) => { const b = k.target.closest('[data-p]'); if (b) b.dataset.p === 'ok' ? ok() : cancel(); });
  }
  // a mark's replies, as text only (the agent wrote them)
  function paintReplies() {
    const box = pop?.querySelector('.reps'), m = marks.find((x) => x.id === popId);
    if (!box || !m) return;
    box.replaceChildren(...(Array.isArray(m.replies) ? m.replies : []).filter((r) => r && typeof r === 'object').map((r) => {
      const d = document.createElement('div'), b = document.createElement('b'), t = document.createElement('span');
      d.className = 'rep' + (r.by === 'agent' ? ' agent' : '');
      b.textContent = (r.by === 'agent' ? 'Agent' : 'You') + (r.at && !isNaN(Date.parse(r.at)) ? ' · ' + new Date(r.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
      t.textContent = String(r.text ?? '');
      d.append(b, t);
      return d;
    }));
    box.scrollTop = box.scrollHeight;
  }
  // a mark's pop: what it says, the conversation on it, and a box to reply (marks are found by id: the list can be
  // replaced under an open pop when replies come in)
  function show(i) {
    const m = marks[i];
    if (!m) return;
    const [x, y] = anchor(m);
    if (m.thread) return openThread(m, y);
    scrollTo({ top: Math.max(0, y - innerHeight / 3), behavior: 'smooth' });
    const p = openPop(x, y, `<small>${esc(m.target)}</small>${m.quote ? `<q>${esc(m.quote)}</q>` : ''}<p>${esc(m.text || '(a drawing)')}</p><div class="reps"></div><textarea class="re" placeholder="Reply"></textarea><div class="row"><button type="button" data-p="rm">Delete</button><button type="button" data-p="done">${m.done ? 'Reopen' : 'Resolve'}</button><button type="button" class="go" data-p="re">Reply</button></div>`);
    popId = m.id;
    paintReplies();
    const ta = p.querySelector('textarea');
    const reply = () => {
      const t = ta.value.trim(), mk = marks.find((x) => x.id === popId);
      if (!t || !mk) return;
      mk.replies = [...(Array.isArray(mk.replies) ? mk.replies : []), { by: 'owner', text: t, at: new Date().toISOString() }];
      ta.value = '';
      post({ op: 'save', comments: marks, reply: mk.id, text: t });
      draw(); paintReplies();
    };
    ta.addEventListener('keydown', (k) => { if (k.key === 'Enter' && !k.shiftKey) { k.preventDefault(); reply(); } });
    p.addEventListener('click', (k) => {
      const b = k.target.closest('[data-p]'), j = marks.findIndex((x) => x.id === popId);
      if (!b || j < 0) return;
      if (b.dataset.p === 're') return reply();
      if (b.dataset.p === 'rm') marks.splice(j, 1); else marks[j].done = !marks[j].done;
      close(); save();
    });
  }
  // a threaded mark: its pin brought into view at once, then the panel opens the thread's popover at the pin's rect
  // (a highlight's: the pin and the whole passage, so the popover sits clear of the words it asks about)
  function openThread(m, y) {
    close();
    const pinOf = () => $(`.pin[data-i="${marks.indexOf(m)}"]`);
    const r0 = pinOf()?.getBoundingClientRect();
    if (!r0 || r0.top < 0 || r0.bottom > innerHeight) scrollTo({ top: Math.max(0, y - innerHeight / 3) });
    requestAnimationFrame(() => {
      const r = pinOf()?.getBoundingClientRect(), q = m.kind === 'hl' && m.quote ? findText(m.quote)?.getBoundingClientRect() : null;
      if (!r) return;
      const [x0, y0] = q ? [Math.min(r.left, q.left), Math.min(r.top, q.top)] : [r.left, r.top];
      const [x1, y1] = q ? [Math.max(r.right, q.right), Math.max(r.bottom, q.bottom)] : [r.right, r.bottom];
      post({ op: 'open', id: m.id, rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } });
    });
  }
  const newMark = (kind, e) => ({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), kind, at: new Date().toISOString(), x: e.pageX / docW(), y: e.pageY, text: '' });

  // pin and text: a click on the page; highlight: a selection; pen, arrow, box: a drag on the drawing layer
  document.addEventListener('click', (e) => {
    if (e.composedPath().includes(host)) return;
    if (tool !== 'pin' && tool !== 'text') return;
    e.preventDefault(); e.stopPropagation();
    const m = newMark(tool, e), el = elAt(e.pageX, e.pageY);
    pinTo(m, el, e.pageX, e.pageY);
    m.target = describe(el);
    outerOf.set(m.id, outer(el));
    if (tool === 'pin') return ask(m, e.pageX, e.pageY, false);
    const p = openPop(e.pageX, e.pageY, `<small>Text on the page, at ${esc(m.target)}</small><textarea placeholder="The words to put here"></textarea><div class="row"><button type="button" data-p="x">Cancel</button><button type="button" class="go" data-p="ok">Add</button></div>`);
    const ta = p.querySelector('textarea');
    ta.focus({ preventScroll: true });
    const ok = () => { const t = ta.value.trim(); close(); if (!t) return; m.label = t; m.text = `Text written on the page: "${t}"`; m.pts = [[m.x, m.y]]; marks.push(m); save(); };
    ta.addEventListener('keydown', (k) => { if (k.key === 'Enter' && !k.shiftKey) { k.preventDefault(); ok(); } if (k.key === 'Escape') close(); });
    p.addEventListener('click', (k) => { const b = k.target.closest('[data-p]'); if (b) b.dataset.p === 'ok' ? ok() : close(); });
  }, true);
  // a selection: with the highlight tool it's a comment at once; with no tool a bar offers Comment, Ask or Copy (as in
  // the chats). Ask is one click: the passage goes to the agent as a question, answered on the page as a reply.
  const comment = (e, asking) => {
    const sel = getSelection(), q = String(sel || '').replace(/\s+/g, ' ').trim();
    if (!q || !sel.rangeCount) return;
    const r = sel.getRangeAt(0).getBoundingClientRect(), end = lastRect(sel.getRangeAt(0));
    const m = newMark('hl', e), el = sel.anchorNode?.parentElement;
    pinTo(m, el, end.right + scrollX, end.bottom + scrollY);
    Object.assign(m, { quote: q.slice(0, 400), target: describe(el) });
    outerOf.set(m.id, outer(el));
    sel.removeAllRanges();
    if (!asking) return ask(m, r.left + scrollX, r.bottom + scrollY, false);
    Object.assign(m, { ask: true, text: 'Explain this passage.' });
    marks.push(m);
    save();
  };
  const bar = document.createElement('div');
  bar.className = 'selbar';
  bar.hidden = true;
  bar.innerHTML = '<button type="button" class="go" data-s="c">Comment</button><button type="button" data-s="ask">Ask</button><button type="button" data-s="copy">Copy</button>';
  root.append(bar);
  bar.addEventListener('pointerdown', (k) => k.preventDefault()); // keep the selection
  bar.addEventListener('click', (k) => {
    const b = k.target.closest('[data-s]');
    if (!b) return;
    bar.hidden = true;
    if (b.dataset.s === 'c' || b.dataset.s === 'ask') return comment(k, b.dataset.s === 'ask');
    const t = String(getSelection());
    try { document.execCommand('copy'); } catch { navigator.clipboard?.writeText(t).catch(() => {}); }
    getSelection().removeAllRanges();
  });
  document.addEventListener('selectionchange', () => { if (!bar.hidden && getSelection().isCollapsed) bar.hidden = true; });
  document.addEventListener('mouseup', (e) => {
    if (e.composedPath().includes(host) || pop) return;
    if (tool === 'hl') return comment(e);
    if (tool) return;
    setTimeout(() => { // after the click that ends it has settled the selection
      const sel = getSelection();
      if (sel.isCollapsed || !sel.rangeCount || !String(sel).trim()) return (bar.hidden = true);
      const r = sel.getRangeAt(0).getBoundingClientRect();
      bar.hidden = false;
      const top = r.top + scrollY - bar.offsetHeight - 8;
      bar.style.left = Math.max(4, Math.min(r.left + scrollX + r.width / 2 - bar.offsetWidth / 2, docW() - bar.offsetWidth - 4)) + 'px';
      bar.style.top = (top < scrollY ? r.bottom + scrollY + 8 : top) + 'px';
    });
  });
  svg.addEventListener('pointerdown', (e) => {
    if (!['pen', 'arrow', 'box'].includes(tool)) return;
    e.preventDefault();
    svg.setPointerCapture(e.pointerId);
    cur = newMark(tool, e);
    cur.pts = [[e.pageX / docW(), e.pageY]];
  });
  svg.addEventListener('pointermove', (e) => {
    if (!cur) return;
    const pt = [e.pageX / docW(), e.pageY];
    if (cur.kind === 'pen') cur.pts.push(pt); else cur.pts[1] = pt;
    ink(); // the shape being drawn only: nothing else moved
  });
  svg.addEventListener('pointerup', (e) => {
    if (!cur) return;
    const m = cur;
    cur = null;
    const p = m.pts.map(([fx, y]) => [X(fx), y]);
    const xs = p.map((q) => q[0]), ys = p.map((q) => q[1]);
    if (Math.max(...xs) - Math.min(...xs) < 6 && Math.max(...ys) - Math.min(...ys) < 6) return draw(); // a click, not a drawing
    if (m.kind === 'pen' && m.pts.length > 60) m.pts = m.pts.filter((_, i) => i % Math.ceil(m.pts.length / 60) === 0 || i === m.pts.length - 1);
    const [x0, y0, x1, y1] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], mid = [(x0 + x1) / 2, (y0 + y1) / 2];
    const pt = m.kind === 'arrow' ? p[p.length - 1] : mid; // an arrow is about what it points at
    const el = m.kind === 'box' ? boxEl(elAt(...pt), x0, y0, x1, y1) : elAt(...pt);
    m.target = m.kind === 'arrow' ? `from ${at(...p[0])} to ${describe(el)}` : m.kind === 'box' ? `a box around ${describe(el)}` : `a drawing over ${describe(el)}`;
    pinTo(m, el, ...pt);
    if (m.kind === 'box' && m.el) { const r = el.getBoundingClientRect(); Object.assign(m.el, { fw: +((x1 - x0) / r.width).toFixed(4), fh: +((y1 - y0) / r.height).toFixed(4) }); }
    outerOf.set(m.id, outer(el));
    draw();
    ask(m, e.pageX, e.pageY, true);
  });
  root.addEventListener('click', (e) => { const pin = e.target.closest('.pin'); if (pin) show(+pin.dataset.i); });
  addEventListener('keydown', (e) => { if (e.key === 'Escape') { close(); draw(); } });
  addEventListener('resize', draw);
  let st = 0;
  addEventListener('scroll', () => { clearTimeout(st); st = setTimeout(() => post({ op: 'scrolled', y: scrollY }), 150); }, { passive: true });

  addEventListener('message', (e) => {
    const m = e.data;
    if (e.source !== parent || !m || m.type !== 'cp-comments') return;
    if (m.op === 'loaded') { marks = m.ok && Array.isArray(m.comments) ? m.comments.filter((c) => c && typeof c === 'object') : []; draw(); paintReplies(); if (m.y) scrollTo(0, m.y); }
    if (m.op === 'tool') {
      tool = m.tool || '';
      svg.classList.toggle('on', ['pen', 'arrow', 'box'].includes(tool));
      document.documentElement.style.cursor = tool === 'pin' || tool === 'text' ? 'crosshair' : tool === 'hl' ? 'text' : '';
      close();
    }
    if (m.op === 'show') { const i = marks.findIndex((x) => x.id === m.id); if (i >= 0) { show(i); root.querySelector(`.pin[data-i="${i}"]`)?.classList.add('flash'); } }
    if (m.op === 'threads') {
      const obj = (o) => (o && typeof o === 'object' ? o : {});
      [threads, counts, unread] = [obj(m.states), obj(m.counts), obj(m.unread)];
      draw();
    }
  });
  (document.body || document.documentElement).append(host);
  draw();
  if (document.readyState !== 'complete') addEventListener('load', draw);
  post({ op: 'load' });
})();
