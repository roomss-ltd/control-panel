'use strict';

// comp-rich.js: the nine blocks J.A.R.V.I.S has always drawn (buttons, table, params, ratemodel, rates, asset,
// chart, mermaid, card), as component parts that both chats share through the registry (web/components.js).
// Each spec lives in web/components/<name>.json; the registry validates a block against it before it calls a part,
// so nothing here checks shapes again. Actions go through the registry's data-cpc-send / -open / -focus attributes
// only. The chart and diagram libraries load the first time a block needs them (richLib, kept by ai-rich.js).
{ // block scope: only window.CPC_PARTS (and module.exports under node) leaves this file (AGENTS.md, Names)
  // put(el, html): the figure's new drawing, replacing what was there except the registry's source template
  const put = (el, html) => {
    for (const n of [...el.childNodes]) if (!n.matches?.('template.cpc-src')) n.remove();
    el.insertAdjacentHTML('afterbegin', html);
  };
  const icon = (name) => (/^[a-z0-9-]{1,40}$/.test(name) ? ic(name) : ''); // a model-chosen name goes into an href
  const http = (u) => /^https?:\/\//.test(u);
  // target(t): t when it is an open target the registry knows (docs/registry.md, open targets), else null. Model data
  // reaches data-cpc-open only through here: a url must be http(s) or the panel's own /hermes/, never javascript:,
  // data: or //host. The same rule is each spec's pattern, but a part must stay safe even when handed unvalidated data.
  // A /hermes/ url carries no dot-dot (nor an encoded one): the browser would resolve /hermes/../api/… to any route.
  const target = (t) => (typeof t === 'string' && /^((pane|file|page|control):|url:(https?:\/\/|\/hermes\/(?!.*(\.\.|%2[eE])))|(res|ci|term|files|browser|ai)$)/.test(t) ? t : null);

  // ---- buttons: [{label, send | open | url, style, icon}] or {title, buttons: [...]} ----
  // send answers for the owner; open is a chat, file or page target; url becomes "url:<url>". "Other", or a button
  // with nothing to send, focuses the composer so the owner types the answer. ctx.reply (J.A.R.V.I.S only) is what
  // the owner said next: the group is then spent and the button that said it is marked chosen.
  const OTHER = /^\W*other\W*$/i;
  function buttonsHTML(spec, ctx) {
    const list = Array.isArray(spec) ? spec : spec.buttons;
    const said = String(ctx?.reply ?? '').trim();
    const spent = said !== '';
    const html = list.map((b) => {
      const cls = `ai-btn${b.style === 'primary' || b.style === 'danger' ? ' ' + b.style : ''}`; // an allowlist: style lands in the markup
      const ico = b.icon ? icon(b.icon) : b.open?.startsWith('pane:') ? ic('terminal-square') : b.open ? ic('arrow-right') : b.url ? ic('arrow-up-right') : '';
      const label = esc(b.label);
      const to = b.url ? target('url:' + b.url) : b.open ? target(b.open) : undefined;
      if (to === null) return `<button type="button" class="${cls}" disabled>${ico}${label}</button>`; // a target we do not open
      if (b.url) return `<button type="button" class="${cls}" data-cpc-open="${esc(to)}">${label}${ico}</button>`;
      if (b.open) return `<button type="button" class="${cls}" data-cpc-open="${esc(to)}">${ico}${label}</button>`;
      const send = String(b.send ?? b.label);
      if (OTHER.test(b.label.trim()) || OTHER.test(send.trim()) || !send.trim()) return `<button type="button" class="${cls}" data-cpc-focus${spent ? ' disabled' : ''}>${ico}${label}</button>`;
      const chosen = spent && said === send.trim();
      return `<button type="button" class="${cls}${chosen ? ' chosen' : ''}" data-cpc-send="${esc(send)}"${spent ? ' disabled' : ''}>${chosen ? ic('check') : ico}${label}</button>`;
    }).join('');
    return `<div class="ai-btns">${spec.title ? `<div class="ai-btns-t">${esc(spec.title)}</div>` : ''}<div class="ai-btns-r">${html}</div></div>`;
  }

  // ---- table: {title, columns: [{key, label, type, align}] or ["name"], rows: [{...}] or [[...]]} ----
  // types: text (markdown), number, percent, bar (0-100), status (a pill), pane ("session:3" or {pane, label}: opens
  // that chat), date (ISO or epoch seconds: shown as "5m ago"), code, link ({url, label} or a URL)
  const NUM = /^[-+−]?[$€£]?\s?\d[\d,.\s]*(%|ms|s|m|h|d|k|K|M|B|GB|MB|KB|TB|x|×)?$|^(\d+(\.\d+)?\s?[hms]\s?)+$/;
  function tableCell(c, v) { // → [sort value, html, td class]
    if (v == null || v === '') return ['', '<span class="faint">–</span>', ''];
    switch (c.type) {
      case 'number': return [+v, esc(typeof v === 'number' ? v.toLocaleString() : v), 'num'];
      case 'percent': return [+v, esc(v) + '%', 'num'];
      case 'bar': { const n = Math.max(0, Math.min(100, +v || 0)); return [n, `<div class="ai-bar ${n >= 80 ? 'ok' : n >= 50 ? 'warn' : 'bad'}"><i style="width:${n}%"></i></div><span>${esc(v)}%</span>`, 'tbar']; }
      case 'status': return [String(v), richPill(v) || `<span class="pill">${esc(v)}</span>`, ''];
      case 'pane': { const p = typeof v === 'object' ? v : { pane: v }; return [p.label || p.pane, `<button type="button" class="ai-btn sm" data-cpc-open="pane:${esc(p.pane)}">${ic('terminal-square')}${esc(p.label || p.pane)}</button>`, '']; }
      case 'date': { const t = typeof v === 'number' ? v : Date.parse(v) / 1000; return [t, `<span title="${esc(new Date(t * 1000).toLocaleString())}">${esc(ago(t))}</span>`, '']; }
      case 'code': return [String(v), `<code>${esc(v)}</code>`, ''];
      case 'link': { const l = typeof v === 'object' ? v : { url: v }; return [l.label || l.url, `<a href="${esc(http(l.url) ? l.url : '#')}" target="_blank" rel="noopener">${esc(l.label || l.url)}</a>`, '']; }
      default: return [String(v), richPill(v) || mdInline(String(v)), NUM.test(String(v).trim()) ? 'num' : ''];
    }
  }
  function tableHTML(spec) {
    const cols = spec.columns.map((c) => (typeof c === 'string' ? { key: c, label: c } : c));
    const val = (r, c, i) => (Array.isArray(r) ? r[i] : r[c.key]);
    const head = cols.map((c) => `<th class="${c.align === 'right' || ['number', 'percent'].includes(c.type) ? 'num' : ''}"><button type="button">${esc(c.label ?? c.key)}${ic('angle-down')}</button></th>`).join('');
    const cells = spec.rows.map((r) => cols.map((c, i) => tableCell(c, val(r, c, i))));
    const filled = (i) => cells.map((row) => row[i]).filter(([sv]) => sv !== '');
    const right = cols.map((c, i) => c.align === 'right' || (filled(i).length > 0 && filled(i).every(([, , cls]) => cls === 'num'))); // a column of numbers: its empty cells' dash sits with them
    const body = cells.map((row) => `<tr>${row.map(([sv, h, cls], i) => `<td class="${cls || (sv === '' && right[i] ? 'num' : '')}${cols[i].align === 'right' ? ' num' : ''}" data-v="${esc(sv)}">${h}</td>`).join('')}</tr>`).join('');
    return `<figure class="ai-tblw">${spec.title ? `<figcaption>${esc(spec.title)}</figcaption>` : ''}<div class="ai-tbls"><table class="ai-tbl"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div></figure>`;
  }
  // a header sorts its column: first ascending, again to reverse; numbers as numbers, the rest as text
  function tableSort(th) {
    const t = th.closest('table'), i = th.cellIndex;
    const dir = th.dataset.dir === 'asc' ? 'desc' : 'asc';
    for (const h of t.tHead.rows[0].cells) delete h.dataset.dir;
    th.dataset.dir = dir;
    const key = (r) => { const v = r.cells[i]?.dataset.v ?? ''; const n = parseFloat(v.replace(/[^\d.\-]/g, '')); return Number.isFinite(n) && /\d/.test(v) ? n : v.toLowerCase(); };
    const rows = [...t.tBodies[0].rows];
    rows.sort((a, b) => { const x = key(a), y = key(b); if (x === '' || y === '') return (x === '') - (y === ''); // empty cells last, either way
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y)); return dir === 'asc' ? c : -c; });
    t.tBodies[0].append(...rows);
  }
  const tableMount = (el) => el.addEventListener('click', (e) => {
    const th = e.target.closest('.ai-tbl th');
    if (th && el.contains(th)) tableSort(th);
  });

  // ---- uimaxx cards: params, ratemodel, rates, asset ----
  // Ports of uimaxx.ing's Protocol Parameters, Interest Rate Model, Interest Rates and Asset Header (their layout,
  // sizes, colours and rings; app.css .ux-*): only the data is the model's. A field left out hides its part.
  const UX_PATH = { // Phosphor icons (@phosphor-icons/core), 256×256
    info: 'M108,84a16,16,0,1,1,16,16A16,16,0,0,1,108,84Zm128,44A108,108,0,1,1,128,20,108.12,108.12,0,0,1,236,128Zm-24,0a84,84,0,1,0-84,84A84.09,84.09,0,0,0,212,128Zm-72,36.68V132a20,20,0,0,0-20-20,12,12,0,0,0-4,23.32V168a20,20,0,0,0,20,20,12,12,0,0,0,4-23.32Z', // bold
    'info-regular': 'M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm0,192a88,88,0,1,1,88-88A88.1,88.1,0,0,1,128,216Zm16-40a8,8,0,0,1-8,8,16,16,0,0,1-16-16V128a8,8,0,0,1,0-16,16,16,0,0,1,16,16v40A8,8,0,0,1,144,176ZM112,84a12,12,0,1,1,12,12A12,12,0,0,1,112,84Z',
    back: 'M224,128a8,8,0,0,1-8,8H59.31l58.35,58.34a8,8,0,0,1-11.32,11.32l-72-72a8,8,0,0,1,0-11.32l72-72a8,8,0,0,1,11.32,11.32L59.31,120H216A8,8,0,0,1,224,128Z',
    down: 'M50.34,117.66a8,8,0,0,1,11.32-11.32L120,164.69V32a8,8,0,0,1,16,0V164.69l58.34-58.35a8,8,0,0,1,11.32,11.32l-72,72a8,8,0,0,1-11.32,0ZM216,208H40a8,8,0,0,0,0,16H216a8,8,0,0,0,0-16Z',
    up: 'M205.66,138.34a8,8,0,0,1-11.32,11.32L136,91.31V224a8,8,0,0,1-16,0V91.31L61.66,149.66a8,8,0,0,1-11.32-11.32l72-72a8,8,0,0,1,11.32,0ZM216,32H40a8,8,0,0,0,0,16H216a8,8,0,0,0,0-16Z',
    dots: 'M140,128a12,12,0,1,1-12-12A12,12,0,0,1,140,128Zm56-12a12,12,0,1,0,12,12A12,12,0,0,0,196,116ZM60,116a12,12,0,1,0,12,12A12,12,0,0,0,60,116Z',
  };
  const uxIc = (name, cls) => `<svg class="${cls}" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="${UX_PATH[name]}"/></svg>`;
  const UX_DIAMOND = '<path d="M12 2.8 17.2 11.5 12 14.62 6.8 11.5 12 2.8Z"/><path d="M6.8 13.36 12 16.48 17.2 13.36 12 20.9 6.8 13.36Z"/>'; // the asset logo
  const uxArr = (a) => (Array.isArray(a) ? a.filter((x) => x && typeof x === 'object') : []);
  const uxPct = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null; };
  const uxColor = (c, d) => (/^#[0-9a-f]{3,8}$/i.test(c) ? c : d);
  const uxHead = (s) => (s.title ? `<div class="ux-h">${esc(s.title)}</div>` : '') + (s.subtitle ? `<div class="ux-sub">${esc(s.subtitle)}</div>` : '');
  const uxRing = (pct, r, w, track, arc, size) => { const C = 2 * Math.PI * r; // the donuts and rings
    return `<svg viewBox="0 0 ${size} ${size}" aria-hidden="true" fill="none"><g transform="rotate(-90 ${size / 2} ${size / 2})"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" stroke="${track}" stroke-width="${w}"/>` +
      `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" stroke="${arc}" stroke-width="${w}" stroke-linecap="round" stroke-dasharray="${(pct / 100) * C} ${C}"/></g></svg>`; };

  // params: {title, subtitle, gauges: [{label, pct, value, of, sub, color}], left: [{label, value, secondary,
  // dotted}], right: [...]}  (rows: [...] fills both columns)
  function uxParams(s) {
    const rows = uxArr(s.rows), half = Math.ceil(rows.length / 2);
    const left = s.left ? uxArr(s.left) : rows.slice(0, half), right = s.right ? uxArr(s.right) : rows.slice(half);
    const row = (r) => `<div class="ux-pp-r"><span class="ux-pp-l">${esc(r.label)}${uxIc('info', 'ux-i')}</span><span class="ux-pp-v">` +
      `<span class="${r.dotted ? 'ux-dot4' : ''}">${esc(r.value)}</span>${r.secondary != null ? ` <span class="ux-mut">${esc(r.secondary)}</span>` : ''}</span></div>`;
    const gauges = uxArr(s.gauges).map((g, i) => { const p = uxPct(g.pct ?? g.value) ?? 0;
      return `<div class="ux-pp-gi"><div class="ux-donut">${uxRing(p, 24, 5, '#1c1c1c', uxColor(g.color, ['#34d399', '#ffb37a'][i % 2]), 56)}<span>${esc(g.pct ?? p)}%</span></div>` +
        `<div class="ux-min"><span class="ux-lab">${esc(g.label)}${uxIc('info', 'ux-i')}</span><div class="ux-pp-n"><b>${esc(g.value)}</b>${g.of != null ? `<span> of </span><b>${esc(g.of)}</b>` : ''}</div>` +
        (g.sub ? `<div class="ux-pp-s">${esc(g.sub)}</div>` : '') + '</div></div>'; }).join('');
    const cols = [left, right].filter((c) => c.length).map((c) => `<div>${c.map(row).join('')}</div>`);
    return `<div class="ux-card ux-raise">${uxHead(s)}${gauges ? `<div class="ux-pp-g">${gauges}</div>` : ''}` +
      (cols.length ? `<div class="ux-well ux-pp-w${cols.length > 1 ? ' two' : ''}">${cols.join('')}</div>` : '') + '</div>';
  }

  // a monotone cubic through svg points (d3's curveMonotoneX): smooth like the source's curve, never overshooting
  function uxSlopes(P) {
    const n = P.length;
    const d = P.slice(1).map((p, i) => (p[1] - P[i][1]) / (p[0] - P[i][0] || 1));
    const m = P.map((_, i) => (i === 0 ? d[0] : i === n - 1 ? d[n - 2] : d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2));
    d.forEach((dk, k) => { if (!dk) { m[k] = m[k + 1] = 0; return; } const a = m[k] / dk, b = m[k + 1] / dk, h = a * a + b * b; if (h > 9) { const t = 3 / Math.sqrt(h); m[k] = t * a * dk; m[k + 1] = t * b * dk; } });
    return m;
  }
  function uxCurve(P) {
    if (P.length < 3) return 'M' + P.map((p) => p.join(' ')).join(' L');
    const m = uxSlopes(P);
    const f = (v) => +v.toFixed(1);
    return `M${f(P[0][0])} ${f(P[0][1])}` + P.slice(1).map((p, i) => { const q = P[i], h = (p[0] - q[0]) / 3;
      return ` C${f(q[0] + h)} ${f(q[1] + m[i] * h)}, ${f(p[0] - h)} ${f(p[1] - m[i + 1] * h)}, ${f(p[0])} ${f(p[1])}`; }).join('');
  }
  // uxCurveY: the drawn curve's y at x (each segment above is the cubic Hermite through its two points with their
  // slopes; two points are a straight line, which the same formula gives)
  function uxCurveY(P, x) {
    const m = uxSlopes(P);
    x = Math.min(Math.max(x, P[0][0]), P[P.length - 1][0]);
    let k = 0;
    while (k < P.length - 2 && P[k + 1][0] < x) k++;
    const [xa, ya] = P[k], [xb, yb] = P[k + 1], h = xb - xa || 1, t = (x - xa) / h, t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ya + (t3 - 2 * t2 + t) * h * m[k] + (-2 * t3 + 3 * t2) * yb + (t3 - t2) * h * m[k + 1];
  }

  // ratemodel: {title, subtitle, label, value, pct, params: [{label, value}], points: [[x, y], …] (the curve),
  // marker: {x, label} (the dashed line), current: {x, label}}
  function uxRateModel(s) {
    const pct = uxPct(s.pct ?? s.value), params = uxArr(s.params);
    const pts = (Array.isArray(s.points) ? s.points : []).filter((p) => Array.isArray(p) && Number.isFinite(+p[0]) && Number.isFinite(+p[1])).map((p) => [+p[0], +p[1]]).sort((a, b) => a[0] - b[0]);
    let chart = '';
    if (pts.length > 1) {
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(0, ...ys), y1 = Math.max(...ys);
      const X = (x) => 10 + ((x - x0) / (x1 - x0 || 1)) * 580, Y = (y) => 310 - ((y - y0) / (y1 - y0 || 1)) * 280;
      const pin = (v, dflt) => (v == null ? null : typeof v === 'object' ? { x: +v.x, label: v.label ?? dflt(+v.x) } : { x: +v, label: dflt(+v) });
      const mk = pin(s.marker, () => 'Optimal'), cur = pin(s.current, (x) => `Current ${x}%`);
      const P = pts.map((p) => [X(p[0]), Y(p[1])]);
      let svg = `<path d="${uxCurve(P)}" fill="none" stroke="#ffb37a" stroke-width="1.5" stroke-linecap="round"/>`;
      if (mk && Number.isFinite(mk.x)) { const x = X(mk.x), r = x + 10 + String(mk.label).length * 5.5 > 560; // right of the line as in the source; left when it would meet the curve's climb
        svg += `<line x1="${x}" y1="12" x2="${x}" y2="310" stroke="rgba(255,255,255,0.25)" stroke-width="1" stroke-dasharray="3 4"/>` +
          `<text x="${r ? x - 10 : x + 10}" y="70" fill="#737373" font-size="11"${r ? ' text-anchor="end"' : ''}>${esc(mk.label)}</text>`; }
      if (cur && Number.isFinite(cur.x)) { // a dot on the curve with a faint drop line; its label above it, to the left as in the source
        const x = Math.min(Math.max(X(cur.x), 10), 590), y = +uxCurveY(P, x).toFixed(1), l = x - 10 > 110;
        svg += `<line x1="${x}" y1="${y}" x2="${x}" y2="310" stroke="rgba(255,255,255,0.14)" stroke-width="1"/>` +
          `<circle cx="${x}" cy="${y}" r="4.5" fill="#f5f5f5" stroke="#ffb37a" stroke-width="2"/>` +
          `<text x="${l ? x - 10 : x + 10}" y="${Math.max(y - 10, 14)}" fill="#f5f5f5" font-size="11" font-weight="500"${l ? ' text-anchor="end"' : ''}>${esc(cur.label)}</text>`; }
      chart = `<div class="ux-well ux-rm-c"><svg viewBox="0 0 600 320" aria-hidden="true">${svg}</svg></div>`;
    }
    const left = (s.label || s.value != null ? `<div class="ux-lab">${esc(s.label || '')}${uxIc('info', 'ux-i')}</div>` +
        `<div class="ux-rm-u">${pct != null ? uxRing(pct, 8, 2, 'rgba(255,255,255,0.1)', '#6d7cff', 20) : ''}<span class="ux-big">${esc(s.value ?? (pct != null ? pct + '%' : ''))}</span></div>` : '') +
      (params.length ? `${s.label || s.value != null ? '<div class="ux-rule"></div>' : ''}<div class="ux-rm-ps">${params.map((p) => `<div class="ux-rm-p"><span class="ux-pp-l">${esc(p.label)}${uxIc('info', 'ux-i')}</span><span class="ux-fg">${esc(p.value)}</span></div>`).join('')}</div>` : '');
    return `<div class="ux-card ux-tight">${uxHead(s)}<div class="ux-split${left && chart ? '' : ' one'}">${left ? `<div>${left}</div>` : ''}${chart}</div></div>`;
  }

  // rates: {title, subtitle, figures: [{label, value}], chart: "Base Rates", ranges: ["1D", "1W", …], range: "1W",
  // series: [{label, data: [numbers], color}]}  (series share one scale; the first is drawn on top)
  function uxRates(s) {
    const figs = uxArr(s.figures).map((f, i) => `<div>${i ? '<div class="ux-rule ux-rule5"></div>' : ''}<div class="ux-lab ux-hov">${esc(f.label)}${uxIc('info', 'ux-i')}</div><div class="ux-big ux-mt2">${esc(f.value)}</div></div>`).join('');
    const series = uxArr(s.series).map((x, i) => ({ ...x, data: (Array.isArray(x.data) ? x.data : []).map(Number).filter(Number.isFinite), color: uxColor(x.color, ['#34d399', '#ffb37a', ...RICH_COLORS][i % 10]) })).filter((x) => x.data.length > 1);
    const ranges = Array.isArray(s.ranges) ? s.ranges : [];
    let chart = '';
    if (series.length || s.chart || ranges.length) {
      const all = series.flatMap((x) => x.data), lo = Math.min(...all), hi = Math.max(...all);
      const norm = (v) => (hi > lo ? 0.15 + (0.7 * (v - lo)) / (hi - lo) : 0.5); // one scale for all, spread like the source's series
      const line = (x) => `<polyline points="${x.data.map((v, i) => `${((i * 620) / (x.data.length - 1)).toFixed(1)},${(12 + 196 * (1 - norm(v))).toFixed(1)}`).join(' ')}" fill="none" stroke="${x.color}" stroke-width="1.2" stroke-linejoin="round"/>`;
      chart = `<div class="ux-well ux-rt-c"><div class="ux-rt-h"><span>${esc(s.chart || '')}</span><div class="ux-rt-rg">${ranges.map((r) => `<span class="${r === s.range ? 'on' : ''}">${esc(r)}</span>`).join('')}</div></div>` +
        (series.length ? `<svg viewBox="0 0 620 220" aria-hidden="true">${[...series].reverse().map(line).join('')}</svg>` +
          `<div class="ux-rt-lg">${series.map((x) => `<div><i style="background:${x.color}"></i><span>${esc(x.label)}</span></div>`).join('')}</div>` : '') + '</div>';
    }
    return `<div class="ux-card ux-tight">${uxHead(s)}<div class="ux-split${figs && chart ? '' : ' one'}">${figs ? `<div>${figs}</div>` : ''}${chart}</div></div>`;
  }

  // asset: {back, name, symbol, logo (a letter or emoji; the source's diamond without it), meta: ["on", {text,
  // dotted, logo}], actions: [{label, icon: "down" | "up", send | open | url}], stats: [{label, value, sub, pct}]}
  function uxAsset(s) {
    const act = (a) => { const label = (/^(down|up)$/.test(a.icon) ? uxIc(a.icon, 'ux-i4') : '') + esc(a.label);
      const to = a.url ? target('url:' + a.url) : a.open ? target(a.open) : undefined; // the buttons' rule: never falls through to send
      if (to === null) return `<button type="button" class="ux-pill" disabled>${label}</button>`;
      if (to) return `<button type="button" class="ux-pill" data-cpc-open="${esc(to)}">${label}</button>`;
      return `<button type="button" class="ux-pill"${a.send ? ` data-cpc-send="${esc(a.send)}"` : ''}>${label}</button>`; };
    const actions = uxArr(s.actions);
    const meta = (Array.isArray(s.meta) ? s.meta : []).map((m) => (typeof m === 'object' && m
      ? (m.logo ? `<svg viewBox="0 0 24 24" class="ux-ah-ml" aria-hidden="true">${UX_DIAMOND}</svg>` : '') + `<span class="${m.dotted ? 'ux-dot2' : ''}">${esc(m.text)}</span>`
      : `<span>${esc(m)}</span>`)).join('');
    const stats = uxArr(s.stats).map((t) => { const p = uxPct(t.pct);
      return `<div class="ux-ah-st"><div class="ux-ah-sl">${esc(t.label)}${uxIc('info-regular', 'ux-i')}</div>` +
        (p != null ? `<div class="ux-ah-sv ux-ah-ring">${uxRing(p, 7, 2.5, 'rgba(255,255,255,0.1)', '#6d7cff', 18)}<span>${esc(t.value ?? p + '%')}</span></div>` : `<div class="ux-ah-sv">${esc(t.value)}</div>`) +
        (t.sub ? `<div class="ux-ah-ss">${esc(t.sub)}</div>` : '') + '</div>'; }).join('');
    const id = s.name || s.symbol ? `<div class="ux-ah-id"><span class="ux-ah-logo">${s.logo ? esc(s.logo) : `<svg viewBox="0 0 24 24" fill="#ffffff" aria-hidden="true">${UX_DIAMOND}</svg>`}</span><div>` +
      `<div class="ux-ah-nm"><span class="ux-ah-n">${esc(s.name || '')}</span>${s.symbol ? `<span class="ux-ah-sy">${esc(s.symbol)}</span>` : ''}</div>${meta ? `<div class="ux-ah-meta">${meta}</div>` : ''}</div></div>` : '';
    return `<div class="ux-card">${s.back ? `<div class="ux-ah-back">${uxIc('back', 'ux-i35')}${esc(s.back)}</div>` : ''}` +
      (id || actions.length ? `<div class="ux-ah-top${s.back ? '' : ' first'}">${id}${actions.length ? `<div class="ux-ah-acts">${actions.map(act).join('')}<span class="ux-ah-more">${uxIc('dots', 'ux-i4')}</span></div>` : ''}</div>` : '') +
      (stats ? `<div class="ux-ah-stats" style="--n:${Math.min(5, uxArr(s.stats).length)}">${stats}</div>` : '') + '</div>';
  }

  // ---- chart: Chart.js line, bar, pie, doughnut, radar, polarArea, scatter, bubble; and venn ----
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  // deepMerge(base, over): base with over laid on top, as a new object: plain objects merge key by key, anything
  // else (arrays, numbers, strings, null) replaces. Keys that would reach a prototype are dropped: over is model data.
  function deepMerge(base, over) {
    if (over === undefined) return base;
    if (!isObj(base) || !isObj(over)) return over;
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') out[k] = deepMerge(base[k], v);
    return out;
  }
  // alpha(c, a): the CSS colour c at opacity a. In the page any CSS colour (a name, hsl()) is first normalised by a
  // canvas's fillStyle to '#rrggbb' or 'rgba(…)'; under node only hex and rgb() colours get the opacity.
  let paint;
  function alpha(c, a) {
    let s = String(c).trim();
    if (!/^(#|rgb)/i.test(s) && typeof document === 'object') { paint ||= document.createElement('canvas').getContext('2d'); paint.fillStyle = s; s = paint.fillStyle; }
    const h3 = /^#([0-9a-f]{3})$/i.exec(s)?.[1], h6 = h3 ? h3.replace(/./g, '$&$&') : /^#([0-9a-f]{6})$/i.exec(s)?.[1];
    if (h6) return '#' + h6 + Math.round(a * 255).toString(16).padStart(2, '0');
    const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(s);
    return m ? `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${a})` : s;
  }
  const ROUND = ['pie', 'doughnut', 'polarArea'];
  const TOOLTIP = { backgroundColor: 'rgba(18,21,25,.94)', borderColor: 'rgba(255,255,255,.1)', borderWidth: 1, padding: 10, cornerRadius: 10, titleColor: '#e7e9ec', bodyColor: '#c9ced6', boxPadding: 4 };
  const axis = () => ({ grid: { color: 'rgba(255,255,255,.05)', drawTicks: false }, border: { display: false }, ticks: { color: '#8b94a1', padding: 8 } });
  // chartConfig(spec): the Chart.js config for every type but venn: the panel's dark theme first, then the block's
  // own choices on top: stacked on both axes, datasets[].color as border and fill (20% opacity for line and radar;
  // ignored on pie, doughnut and polarArea, where backgroundColor as an array colours the slices), every other
  // dataset key as Chart.js reads it, and options deep-merged, so a legend tweak keeps the themed axes.
  function chartConfig(spec) {
    const type = spec.type || 'line', round = ROUND.includes(type);
    if (!spec.datasets) throw new Error(`a ${type} chart needs "datasets"`);
    // one value per label: Chart.js would leave a slot empty or drop a value without a word (scatter and bubble
    // plot points, not labels; points as objects carry their own x)
    if (Array.isArray(spec.labels) && type !== 'scatter' && type !== 'bubble') spec.datasets.forEach(({ data }, i) => {
      if (data.every((v) => v === null || typeof v === 'number') && data.length !== spec.labels.length) throw new Error(`datasets[${i}].data has ${data.length} values but labels has ${spec.labels.length}`);
    });
    const datasets = spec.datasets.map(({ color, ...d }, i) => {
      const c = RICH_COLORS[i % RICH_COLORS.length];
      const pointed = type === 'line' || type === 'radar' || type === 'scatter';
      const base = round ? { borderColor: '#0a0c0f', borderWidth: 2, hoverOffset: 8, backgroundColor: d.data.map((_, j) => RICH_COLORS[j % RICH_COLORS.length] + 'dd') }
        : pointed ? { borderColor: c, backgroundColor: c + '26', pointBackgroundColor: c, pointRadius: type === 'scatter' ? 4 : 2.5, pointHoverRadius: 5, borderWidth: 2, tension: 0.35, fill: type === 'radar' }
          : { backgroundColor: c + 'cc', hoverBackgroundColor: c, borderRadius: 6, borderSkipped: spec.stacked ? 'middle' : false, maxBarThickness: 46 }; // 'middle': a stack rounds only its two ends, so it reads as one bar
      if (color && !round) { // a round chart's slices keep the palette and the dark separators: one colour would make one undivided disc
        Object.assign(base, { borderColor: color, backgroundColor: type === 'line' || type === 'radar' ? alpha(color, 0.2) : color });
        if (pointed) base.pointBackgroundColor = color;
        else base.hoverBackgroundColor = color;
      }
      return { ...base, ...d };
    });
    // radar and polarArea draw on a radial scale: themed, its tick labels off (Chart.js's default puts them on light
    // boxes over the wedges); pie and doughnut have none
    const scales = type === 'radar' || type === 'polarArea' ? { r: { grid: { color: 'rgba(255,255,255,.07)' }, angleLines: { color: 'rgba(255,255,255,.07)' }, pointLabels: { color: '#c9ced6' }, ticks: { display: false } } }
      : round ? {} : { x: axis(), y: { ...axis(), beginAtZero: type === 'bar' } };
    if (spec.stacked && scales.x) scales.x.stacked = scales.y.stacked = true;
    const theme = {
      maintainAspectRatio: false, responsive: true, animation: { duration: 900, easing: 'easeOutQuart' },
      interaction: { mode: round ? 'nearest' : 'index', intersect: round },
      plugins: { legend: { position: round ? 'right' : 'bottom', display: datasets.length > 1 || round, labels: { color: '#c9ced6', usePointStyle: true, pointStyle: 'circle', boxWidth: 8, boxHeight: 8, padding: 14 } }, tooltip: TOOLTIP },
      scales,
    };
    return { type, data: { labels: spec.labels, datasets }, options: deepMerge(theme, spec.options) };
  }
  // vennConfig(spec): venn from "sets" with members ([{label, values}]) or "areas" with counts ([{sets, value}])
  function vennConfig(spec) {
    if (!spec.sets && !spec.areas) throw new Error('a venn chart needs "sets" or "areas"');
    const data = spec.sets ? ChartVenn.extractSets(spec.sets, { label: spec.title || '' })
      : { labels: spec.areas.map((a) => a.sets.join(' ∩ ')), datasets: [{ label: spec.title || '', data: spec.areas.map((a) => ({ sets: a.sets, value: a.value })) }] };
    Object.assign(data.datasets[0], { backgroundColor: RICH_COLORS.map((c) => c + '40'), borderColor: RICH_COLORS, borderWidth: 2 });
    // the set labels sit outside the circles: side padding keeps them on a narrow canvas (a tall one is bound by height)
    return { data, options: deepMerge({ maintainAspectRatio: false, animation: { duration: 900 }, layout: { padding: { left: 48, right: 48 } }, plugins: { legend: { display: false }, tooltip: TOOLTIP } }, spec.options) };
  }
  async function chartMount(el, spec) {
    const type = spec.type || 'line';
    put(el, shim('Drawing the chart…'));
    await richLib('chart');
    if (type === 'venn') await richLib('venn');
    Chart.defaults.font.family = 'system-ui, -apple-system, "Segoe UI", sans-serif';
    Chart.defaults.color = '#9aa3b0';
    const cfg = type === 'venn' ? vennConfig(spec) : chartConfig(spec); // a bad block throws before the canvas goes in
    put(el, `<figure class="rich rich-chart${type === 'venn' || ROUND.includes(type) ? ' rich-round' : ''}">${spec.title ? `<figcaption>${esc(spec.title)}</figcaption>` : ''}<div class="rich-body rich-canvas"><canvas></canvas></div></figure>`);
    const canvas = el.querySelector('canvas');
    // a constructor that throws (an unknown scale type) has already put its chart in Chart.instances, listeners and all
    try { new (type === 'venn' ? ChartVenn.VennDiagramChart : Chart)(canvas, cfg); } catch (e) { Chart.getChart(canvas)?.destroy(); throw e; }
  }

  // ---- mermaid: the body is the diagram's source; title is an attribute on the fence ----
  let mermaidReady = false, mermaidN = 0;
  // mermaidErr: a syntax error on one line (the error card shows a message's first line only): where, the text it
  // stopped at and what it expected. Mermaid's parser says "Parse error on line 2:", then that text, a ---^ pointer
  // and "Expecting 'SEMI', …, got 'MINUS'" on lines of their own.
  function mermaidErr(e) {
    const [head = 'Mermaid could not read it', ...rest] = String(e?.message || e || '').split('\n').map((l) => l.trim()).filter((l) => l && !/^-*\^$/.test(l));
    const exp = rest.find((l) => /^Expecting /.test(l)), near = rest.filter((l) => l !== exp).join(' ');
    return [head.replace(/:$/, ''), near && `near “${near}”`, exp].filter(Boolean).join(': ').slice(0, 300);
  }
  async function mermaidMount(el, data) {
    put(el, shim('Drawing the diagram…'));
    await richLib('mermaid');
    if (!mermaidReady) {
      mermaid.initialize({
        startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: 'base', fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
        themeVariables: {
          darkMode: true, background: 'transparent', fontSize: '14px',
          primaryColor: '#18202c', primaryTextColor: '#e7e9ec', primaryBorderColor: '#4d6fb8',
          secondaryColor: '#1d1830', secondaryTextColor: '#e7e9ec', secondaryBorderColor: '#7a5cc0',
          tertiaryColor: '#12241f', tertiaryTextColor: '#e7e9ec', tertiaryBorderColor: '#2f8f74',
          lineColor: '#6b7585', textColor: '#c9ced6', mainBkg: '#18202c', nodeBorder: '#4d6fb8',
          clusterBkg: 'rgba(122,162,255,.05)', clusterBorder: '#2a3240', edgeLabelBackground: '#121519',
          noteBkgColor: '#1f1a12', noteTextColor: '#e7e9ec', noteBorderColor: '#8a6d2c',
          actorBkg: '#18202c', actorBorder: '#4d6fb8', actorTextColor: '#e7e9ec', signalColor: '#9aa3b0', signalTextColor: '#c9ced6',
          pie1: RICH_COLORS[0], pie2: RICH_COLORS[1], pie3: RICH_COLORS[2], pie4: RICH_COLORS[3], pie5: RICH_COLORS[4], pie6: RICH_COLORS[5],
          pieStrokeColor: '#0a0c0f', pieOuterStrokeColor: '#2a3240', pieTitleTextColor: '#e7e9ec', pieSectionTextColor: '#0a0c0f', pieLegendTextColor: '#c9ced6',
          git0: RICH_COLORS[0], git1: RICH_COLORS[1], git2: RICH_COLORS[2], git3: RICH_COLORS[3],
        },
      });
      mermaidReady = true;
    }
    let svg;
    try { ({ svg } = await mermaid.render('cpc-mmd' + ++mermaidN, data.body)); } catch (e) { throw new Error(mermaidErr(e)); } // the registry's error card
    put(el, `<figure class="rich rich-mermaid">${data.title ? `<figcaption>${esc(data.title)}</figcaption>` : ''}<div class="rich-body">${svg}</div></figure>`);
  }

  // ---- card: {card, props}: one of vm-agent's message-ui cards, rendered to HTML by the server (aicard.go) ----
  async function cardMount(el, data) {
    put(el, shim('Drawing the card…'));
    const r = await api('/api/ai/card', data);
    if (r.status < 200 || r.status > 299 || !r.html) throw new Error(r.error || `the card renderer answered ${r.status}`);
    put(el, `<figure class="rich rich-card"><div class="rich-body rich-mui">${r.html}</div></figure>`); // the server's own markup
    // A card has its own fixed width (about 400-420 px). In a narrower chat (a phone, a split drawer) it is scaled down
    // to fit, not clipped: its right-hand values are what the owner reads. Measured unzoomed each time; the observer's
    // refit waits a frame, because a zoom set inside the callback resizes the figure it watches (a ResizeObserver loop).
    const c = el.querySelector('.mui-card');
    if (!c) return;
    const fit = () => { c.style.zoom = ''; const w = c.offsetWidth, room = c.parentElement.clientWidth; if (w && room) c.style.zoom = Math.min(1, room / w); };
    fit();
    new ResizeObserver(() => requestAnimationFrame(fit)).observe(el);
  }

  const parts = {
    buttons: { render: buttonsHTML },
    table: { render: tableHTML, mount: tableMount },
    params: { render: uxParams },
    ratemodel: { render: uxRateModel },
    rates: { render: uxRates },
    asset: { render: uxAsset },
    chart: { mount: chartMount, unmount: (el) => window.Chart?.getChart(el.querySelector('canvas'))?.destroy() }, // frees Chart.js's resize listeners
    mermaid: { mount: mermaidMount },
    card: { mount: cardMount },
  };
  for (const p of Object.entries(parts)) (window.CPC_PARTS ||= []).push(p);
  if (typeof module === 'object') module.exports = { deepMerge, alpha, chartConfig, vennConfig, mermaidErr };
}
