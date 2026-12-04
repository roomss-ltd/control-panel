// Review layer: the panel injects this into an agent's HTML page it shows beside a chat (/api/fs/raw?review=1, fs.go).
// It runs inside the page's sandbox (no storage, no network) and draws the marks you make with the tools in the
// panel's header (artside.js): a pin (comment anywhere), pen, arrow, box and text drawn over the page, and with any
// tool but a drawing one (Browse is none: the page as it is) a selection's bar, Copy, Comment or Ask, which makes a
// highlight. Each mark carries what it points at in words an agent can find in the source. The panel keeps them in "<page>.comments.json" ({type:'cp-comments', op:'load'}, answered 'loaded').
// The page never says what a comment says: its own scripts share this window and could post anything this layer
// posts. A click, a selection or a drawing only proposes where a new comment goes ({op:'anchor', anchor: {kind, x,
// y, el?, pts?, target, quote?, ask?}, html, rect: where the gesture ended}). The panel opens its popover there
// and tells the page to draw the draft pin with the owner's avatar ({op:'draft', draft: place}; 'tool' brings their
// initials, me), until it says the comment was made or dropped ({op:'draft'}, or 'draft' with the place of the one
// still being written, when it turned this one down; a drawing made while a drawing's comment is open joins that one,
// and the draft then carries every shape); the owner writes
// the words in the panel's own popover, which makes the mark. A click on a pin asks the panel to open that mark's
// popover there ({op:'open', id, rect}). So the most the page can do is open a popover with nothing in it.
// What shows: 'tool' also brings hide (the owner hid the drawings: pins only) and resolved (the resolved marks' pins
// show; hidden by default), and {op:'shown', id} names the mark whose popover is open, drawn in full whatever else is
// hidden. A thread still running draws its pin only (its drawings fold into it). Esc in the page asks the panel to
// put its tool back to Browse ({op:'esc'}): a key pressed here never reaches the panel. The values the owner gives the
// page's form controls go into the page's state ({op:'state'}, pagestate.js), and come back as it loads.
// A mark: {id, kind, at, x, y, el?, pts?, target, quote?, text, label?, done?, ask?, thread?, shapes?, replies?: [{by:
// 'owner' | 'agent', text, at}]}. shapes: the drawings added to a drawing's comment, {kind, x, y, el?, pts, target}
// each, drawn as the mark's own (its pin stays on its first). x, y is the point it is about (x a fraction of the page's width, y in px); el {p, fx, fy}
// names the element under that point (a CSS path) and where in its box the point is, so the mark follows that
// element when the page reflows (another width, a phone); a box also keeps its size against it (el.fw, el.fh), and a
// highlight follows its quote. Without either, x, y stand. The agent answers on the page by appending to a mark's replies; they come in live
// (op 'loaded') and show in the mark's popover in the panel; a pin carries their number.
// A mark with a thread is a side thread with the chat's Claude (artside.js, btw.js): its pin is a Figma-style one
// showing the thread (op 'threads': {states: {<mark id>: 'running' | 'replied' | 'failed' | 'resolved'}, counts:
// {<mark id>: entries}, unread: {<mark id>: true}}): its number of entries, a fill when replies are unread (it pulses
// once as each arrives), a green check once resolved. An anchor carries html, the HTML of the element it is on, which
// the panel hands to the thread as page data (never saved with the marks).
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
.pin.th.draft{cursor:default;animation:pu .5s cubic-bezier(.23,1,.32,1) 1}.pin.th.draft>span{background:${C};font-size:10px;letter-spacing:.02em}
.selbar{position:absolute;display:flex;gap:2px;padding:3px;border-radius:10px;background:#2c2c2c;box-shadow:0 0 0 1px rgba(255,255,255,.08),0 24px 60px -24px rgba(0,0,0,.9)}
.selbar button{height:30px;padding:0 10px;border:0;border-radius:7px;background:none;color:#f5f5f5;font-size:12.5px;font-weight:550;cursor:pointer}
.selbar button:hover{background:rgba(255,255,255,.07)}
.selbar[hidden]{display:none}
</style><svg class="ink"></svg><div class="pins"></div>`;
  const $ = (s) => root.querySelector(s);
  const svg = $('.ink');
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  // draft: the new comment the panel's popover is being written for (a mark without words, id 'draft'); me: the
  // owner's initials, its avatar
  let marks = [], tool = '', cur = null, draft = null, me = 'Y', threads = {}, counts = {}, unread = {};
  let hideInk = false, showDone = false, shown = ''; // what the panel shows: 'tool' (hide, resolved) and 'shown'
  const pulsed = new Set(); // "<mark id>:<entries>" whose unread pin already pulsed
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
    const rs = [...marks.filter(inked), draft].filter((m) => m?.kind === 'hl' && m.quote).map((m) => findText(m.quote)).filter(Boolean);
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
  // parts: what a mark draws, itself and the drawings added to it, each with an id of its own (its offset)
  const parts = (m) => [m, ...(Array.isArray(m.shapes) ? m.shapes : []).slice(0, 11).filter((s) => s && typeof s === 'object').map((s, i) => ({ ...s, id: `${m.id}:${i + 1}` }))];
  // inked: a mark's drawings are on the page: its popover is open, or it is open, not hidden and not running (they
  // fold into its pin). gone: a resolved mark has no pin either, unless resolved ones show or its popover is open.
  const inked = (m) => shown === m.id || (!m.done && !hideInk && threads[m.id] !== 'running');
  const gone = (m) => !showDone && shown !== m.id && (!!m.done || threads[m.id] === 'resolved');
  const ink = () => { svg.innerHTML = [...marks.filter(inked), draft].filter(Boolean).flatMap(parts).concat(cur || []).map(shape).join(''); };
  function draw() {
    offs = new Map();
    for (const m of (draft ? [...marks, draft] : marks).flatMap(parts)) { const p = where(m); if (p) offs.set(m.id, [p[0] - X(m.x), p[1] - m.y, p[2], p[3]]); }
    svg.setAttribute('width', docW()); svg.setAttribute('height', docH());
    ink();
    $('.pins').innerHTML = marks.map((m, i) => {
      if (gone(m)) return '';
      const [x, y] = anchor(m), n = Array.isArray(m.replies) ? m.replies.length : 0, t = threads[m.id]; // a thread's, or one starting
      if (t in T_SAYS) { // a side thread's pin: its entries, unread replies filled (a pulse as each arrives), resolved a check
        const k = +counts[m.id] || 1, un = !!unread[m.id] && t !== 'resolved', key = m.id + ':' + k, pulse = un && !pulsed.has(key);
        if (pulse) pulsed.add(key);
        const say = t === 'resolved' ? T_SAYS[t] : `${un ? 'Unread reply' : T_SAYS[t]} · ${k} ${k === 1 ? 'entry' : 'entries'}`;
        return `<div class="pin th ${t}${un ? ' unread' : ''}${m.done && t !== 'resolved' ? ' done' : ''}${pulse ? ' pulse' : ''}" data-i="${i}" style="left:${x}px;top:${y}px" title="${esc(say)}">` +
          `<span>${t === 'resolved' ? CHECK : k}</span>${t === 'running' || t === 'failed' ? `<b class="${t}"></b>` : ''}</div>`;
      }
      const badge = n ? `<i title="${n} ${n === 1 ? 'reply' : 'replies'}">${n}</i>` : '';
      return m.done && m.kind !== 'pin' && !n && !m.thread ? '' : `<div class="pin${m.done ? ' done' : ''}" data-i="${i}" style="left:${x}px;top:${y}px">${i + 1}${badge}</div>`;
    }).join('') + (draft ? `<div class="pin th draft" data-i="d" style="left:${anchor(draft)[0]}px;top:${anchor(draft)[1]}px" title="Your comment"><span>${esc(me)}</span></div>` : '');
    paintHighlights();
  }

  // rectOf: where the panel puts a mark's popover, in this frame's viewport: its pin's box (a highlight's: the pin and
  // the passage, so the popover sits clear of the words it is about, unless the passage is over a third of the view
  // tall: then the pin alone, or the popover would go far from it); null when the pin isn't drawn
  function rectOf(m, pin) {
    const r = pin?.getBoundingClientRect();
    let q = m.kind === 'hl' && m.quote ? findText(m.quote)?.getBoundingClientRect() : null;
    if (q && q.height > innerHeight / 3) q = null;
    if (!r) return null;
    const [x0, y0] = q ? [Math.min(r.left, q.left), Math.min(r.top, q.top)] : [r.left, r.top];
    const [x1, y1] = q ? [Math.max(r.right, q.right), Math.max(r.bottom, q.bottom)] : [r.right, r.bottom];
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }
  // a new comment: only where it goes; the owner writes it in the panel's popover, which opens beside r (in this
  // frame's viewport): the point the click or the drawing ended at, or the passage (not the box of what it is on,
  // which can be a whole table). Its draft pin is drawn when the panel says its popover is open ({op:'draft'}). html:
  // the element it is on, as page data for a side thread.
  const atView = (px, py) => ({ x: px - scrollX, y: py - scrollY, width: 0, height: 0 });
  function propose(m, html, r) {
    const { kind, x, y, el, pts, target, quote, ask } = m;
    post({ op: 'anchor', anchor: { kind, x, y, el, pts, target, quote, ask }, html, rect: { x: r.x, y: r.y, width: r.width, height: r.height } });
  }
  // a mark's pin was clicked (or the panel's list asked for it, op 'show'): its pin brought into view at once, then
  // the panel opens its popover at the pin
  function show(i) {
    const m = marks[i];
    if (!m) return;
    const pinOf = () => $(`.pin[data-i="${marks.indexOf(m)}"]`);
    const r0 = pinOf()?.getBoundingClientRect();
    if (!r0 || r0.top < 0 || r0.bottom > innerHeight) scrollTo({ top: Math.max(0, anchor(m)[1] - innerHeight / 3) });
    requestAnimationFrame(() => { // a mark drawn without a pin (a resolved drawing): its point
      const [x, y] = anchor(m);
      post({ op: 'open', id: m.id, rect: rectOf(m, pinOf()) || { x: x - scrollX, y: y - scrollY, width: 0, height: 0 } });
    });
  }
  const newMark = (kind, e) => ({ kind, x: e.pageX / docW(), y: e.pageY });

  // pin and text: a click on the page; a selection: the bar (Copy, Comment, Ask); pen, arrow, box: a drag on the
  // drawing layer
  document.addEventListener('click', (e) => {
    if (e.composedPath().includes(host)) return;
    if (tool !== 'pin' && tool !== 'text') return;
    e.preventDefault(); e.stopPropagation();
    if (String(getSelection()).trim()) return; // the click that ends a selection: the bar offers Comment, not a pin
    const m = newMark(tool, e), el = elAt(e.pageX, e.pageY);
    pinTo(m, el, e.pageX, e.pageY);
    m.target = describe(el);
    if (tool === 'text') m.pts = [[m.x, m.y]]; // the words to put here are written in the panel's popover
    propose(m, outer(el), atView(e.pageX, e.pageY));
  }, true);
  // a selection, with any tool but a drawing one: a bar beside it offers Copy, Comment and Ask (as in the chats), and
  // only Comment or Ask proposes a comment; a click elsewhere or Esc drops the bar. Ask is a comment whose popover
  // starts with "Explain this passage." (Enter sends it).
  const comment = (e, asking) => {
    const sel = getSelection(), q = String(sel || '').replace(/\s+/g, ' ').trim();
    if (!q || !sel.rangeCount) return;
    const range = sel.getRangeAt(0), end = lastRect(range), all = range.getBoundingClientRect();
    const m = newMark('hl', e), el = sel.anchorNode?.parentElement;
    pinTo(m, el, end.right + scrollX, end.bottom + scrollY); // its pin sits at the passage's end
    Object.assign(m, { quote: q.slice(0, 400), target: describe(el) }, asking ? { ask: true } : {});
    sel.removeAllRanges();
    const box = all.height > innerHeight / 3 ? end : all; // clear of the words, unless they fill the view: then their last line
    propose(m, outer(el), { x: end.right, y: box.top, width: 0, height: box.height }); // at the passage's end, where its pin is
  };
  const bar = document.createElement('div');
  bar.className = 'selbar';
  bar.hidden = true;
  bar.innerHTML = '<button type="button" data-s="copy">Copy</button><button type="button" data-s="c">Comment</button><button type="button" data-s="ask">Ask</button>';
  root.append(bar);
  // a press on the bar is a press in the page like any other: the browser gives this frame the focus with it (which
  // is how the panel knows the owner's hand is here: artside.js asPageMay), and may drop the selection doing so, so
  // the passage is held from the press and put back for the button
  let held = null;
  bar.addEventListener('pointerdown', () => { const s = getSelection(); held = s.rangeCount ? s.getRangeAt(0).cloneRange() : null; });
  bar.addEventListener('click', (k) => {
    const b = k.target.closest('[data-s]');
    if (!b) return;
    bar.hidden = true;
    if (held) { const s = getSelection(); s.removeAllRanges(); s.addRange(held); held = null; }
    if (b.dataset.s === 'c' || b.dataset.s === 'ask') return comment(k, b.dataset.s === 'ask');
    const t = String(getSelection());
    try { document.execCommand('copy'); } catch { navigator.clipboard?.writeText(t).catch(() => {}); }
    getSelection().removeAllRanges();
  });
  document.addEventListener('selectionchange', () => { if (!bar.hidden && !held && getSelection().isCollapsed) bar.hidden = true; });
  addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!bar.hidden) { bar.hidden = true; getSelection().removeAllRanges(); }
    post({ op: 'esc' });
  });
  document.addEventListener('mouseup', (e) => {
    if (e.composedPath().includes(host)) return;
    held = null;
    setTimeout(() => { // after the click that ends it has settled the selection
      const sel = getSelection();
      if (sel.isCollapsed || !sel.rangeCount || !String(sel).trim()) return (bar.hidden = true);
      const r = sel.getRangeAt(0).getBoundingClientRect();
      bar.hidden = false;
      const h = bar.offsetHeight, y = r.top - h - 8 >= 0 ? r.top - h - 8 : Math.min(r.bottom + 8, innerHeight - h - 4); // above it, else under it, in view
      bar.style.left = Math.max(4, Math.min(r.left + scrollX + r.width / 2 - bar.offsetWidth / 2, docW() - bar.offsetWidth - 4)) + 'px';
      bar.style.top = y + scrollY + 'px';
    });
  });
  // A drawing's press is left to the browser, which gives this frame the focus with it, as with every press in the
  // page: that is how the panel knows a proposed comment came from the owner's hand (artside.js asPageMay). No text
  // is selected while drawing instead.
  document.addEventListener('selectstart', (e) => { if (cur) e.preventDefault(); });
  svg.addEventListener('pointerdown', (e) => {
    if (!['pen', 'arrow', 'box'].includes(tool)) return;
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
    propose(m, outer(el), atView(...p[p.length - 1])); // the shape stays drawn until the panel answers (op 'draft' draws again)
  });
  root.addEventListener('click', (e) => { const pin = e.target.closest('.pin'); if (pin) show(+pin.dataset.i); });
  addEventListener('resize', draw);
  // Alt+] and Alt+[ go to the next and previous tab beside the chat (sidetabs.js), as they do outside this frame;
  // not while typing in one of the page's own fields
  addEventListener('keydown', (e) => {
    const t = e.target;
    if (!e.altKey || e.ctrlKey || e.metaKey || (e.code !== 'BracketRight' && e.code !== 'BracketLeft') || t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
    e.preventDefault();
    parent.postMessage({ cpSideTab: e.code === 'BracketRight' ? 1 : -1 }, '*');
  }, true);
  // Page state (pagestate.js keeps it, window.__cpState): the value of each form control as the owner sets it (trusted
  // input, change and toggle only, never a script's), by its locator: the control's path (its id when unique) with
  // its name, a CSS selector. Saved values go back as the page loads, each with the events a change of it fires, so
  // the page's own scripts follow (a row recolours with its status): now, before its load handlers, and once loaded
  // for controls its scripts made. A locator nothing matches any more (the page was rewritten) is left alone.
  const ST = window.__cpState;
  const KEPT = /^(text|search|email|url|tel|number|range|date|datetime-local|month|week|time|color|checkbox|radio)$/;
  const keeps = (el) => ['select', 'textarea', 'details'].includes(el?.localName) || (el?.localName === 'input' && KEPT.test(el.type)); // never a password
  const locate = (el) => { const p = pathOf(el); return p && el.name ? `${p}[name="${CSS.escape(el.name)}"]` : p; };
  const flag = (el) => el.localName === 'details' || el.type === 'checkbox' || el.type === 'radio';
  const many = (el) => el.localName === 'select' && el.multiple;
  const valueOf = (el) => (el.localName === 'details' ? el.open : flag(el) ? el.checked : many(el) ? [...el.selectedOptions].map((o) => o.value) : el.value);
  function record(e) {
    const el = e.target;
    if (!ST || !e.isTrusted || !keeps(el)) return;
    const k = locate(el);
    if (!k) return;
    if (el.type === 'radio' && el.name) for (const r of document.getElementsByName(el.name)) if (r !== el && r.form === el.form) ST.form.delete(locate(r)); // the one it unchecked
    ST.form.set(k, valueOf(el));
    ST.save();
  }
  for (const t of ['input', 'change', 'toggle']) document.addEventListener(t, record, true); // toggle does not bubble
  // put: control el takes saved value v, if v is its kind of value (a flag, a list for a multiple select, else text)
  function put(el, v) {
    if (flag(el) ? typeof v !== 'boolean' : many(el) ? !Array.isArray(v) : typeof v !== 'string') return;
    if (JSON.stringify(valueOf(el)) === JSON.stringify(v)) return;
    if (el.localName === 'details') { el.open = v; return; } // its own toggle follows
    if (flag(el)) el.checked = v;
    else if (many(el)) for (const o of el.options) o.selected = v.includes(o.value);
    else if (el.localName === 'select' && ![...el.options].some((o) => o.value === v)) return;
    else el.value = v;
    for (const t of ['input', 'change']) el.dispatchEvent(new Event(t, { bubbles: true }));
  }
  const find = (k) => { try { const el = document.querySelector(k); return keeps(el) ? el : null; } catch { return null; } }; // null: not a selector, or no control
  const left = new Map(ST ? ST.form : []);
  function restore() {
    for (const [k, v] of left) {
      const el = find(k);
      if (el) { left.delete(k); put(el, v); }
    }
  }
  // as the state goes, a control the owner set holds what the page shows now (its script may have changed it since:
  // a box it emptied after its Add)
  if (ST) ST.before = () => { for (const k of ST.form.keys()) { const el = find(k); if (el && !left.has(k)) ST.form.set(k, valueOf(el)); } };
  restore();
  if (document.readyState !== 'complete') addEventListener('load', restore);

  let st = 0;
  addEventListener('scroll', () => { clearTimeout(st); st = setTimeout(() => post({ op: 'scrolled', y: scrollY }), 150); }, { passive: true });

  addEventListener('message', (e) => {
    const m = e.data;
    if (e.source !== parent || !m || m.type !== 'cp-comments') return;
    if (m.op === 'loaded') { marks = m.ok && Array.isArray(m.comments) ? m.comments.filter((c) => c && typeof c === 'object') : []; draw(); if (m.y) scrollTo(0, m.y); }
    if (m.op === 'tool') {
      tool = m.tool || '';
      if (typeof m.me === 'string' && m.me) me = m.me.slice(0, 3);
      [hideInk, showDone] = [!!m.hide, !!m.resolved];
      draw();
      svg.classList.toggle('on', ['pen', 'arrow', 'box'].includes(tool));
      document.documentElement.style.cursor = tool === 'pin' || tool === 'text' ? 'crosshair' : ''; // Browse (hl): the page's own cursors
    }
    if (m.op === 'draft') { draft = m.draft && typeof m.draft === 'object' ? { ...m.draft, id: 'draft' } : null; draw(); } // made (its mark comes in 'loaded'), dropped, or another kept
    if (m.op === 'shown') { shown = typeof m.id === 'string' ? m.id : ''; draw(); }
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
