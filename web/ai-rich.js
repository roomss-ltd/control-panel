'use strict';

// ---------- rich replies (J.A.R.V.I.S) ----------
// J.A.R.V.I.S's answers draw their components through the registry (components.js): richMd and richEnhance are thin
// wrappers that give it J.A.R.V.I.S's ctx, so its bare legacy fences (```chart, ```table, …) count as components and
// its VM file links become cards. What stays here is shared with the parts and the other pages: the palette, status
// pills, markdown-table styling and sorting, and the lazy library loader.

const RICH = { libs: {}, n: 0, mermaidReady: false };
const RICH_COLORS = ['#7aa2ff', '#2dd4bf', '#bc8cff', '#34d399', '#f472b6', '#fbbf24', '#60a5fa', '#fb7185'];
// Kept for assistant.js, which still assigns RICH_BLOCKS.artifact at load; nothing reads it any more.
const RICH_BLOCKS = {};

// richMd(text, reply, opts): md() with J.A.R.V.I.S's components drawn and the VM's files as cards and images. reply:
// what the owner said next, if anything (buttons that sent it show as chosen); opts.partial: the text is still
// streaming.
function richMd(text, reply, opts) {
  return CPC.md(text, CPC.jarvisCtx(reply), { ...opts, files: true });
}

// richEnhance(root): mounts the components under root (charts, diagrams, cards), then styles its markdown tables.
function richEnhance(root) {
  CPC.enhance(root, CPC.jarvisCtx());
  richStyleTables(root);
}

// ---- status pills and number columns, for markdown tables and the parts ----
const RICH_PILL = [[/^(ok|pass(ed)?|success(ful)?|succeeded|done|complete(d)?|healthy|up|online|active|yes|green|merged|✅)$/i, 'ok'],
  [/^(fail(ed|ing)?|error|errored|down|broken|critical|offline|no|red|❌|blocked)$/i, 'bad'],
  [/^(warn(ing)?|pending|waiting|stalled|slow|degraded|paused|queued|asking|review|amber|draft|⚠️)$/i, 'warn'],
  [/^(running|working|in progress|building|deploying|busy|live)$/i, 'busy']];
const richPill = (v) => { const t = String(v ?? '').trim(); const k = RICH_PILL.find(([re]) => re.test(t)); return k ? `<span class="pill ${k[1]}">${esc(t)}</span>` : null; };
const RICH_NUM = /^[-+−]?[$€£]?\s?\d[\d,.\s]*(%|ms|s|m|h|d|k|K|M|B|GB|MB|KB|TB|x|×)?$|^(\d+(\.\d+)?\s?[hms]\s?)+$/;

// markdown tables in answers get the same look: numbers aligned right, status words as pills, sortable headers
function richStyleTables(root) {
  for (const t of root.querySelectorAll('.ai-ans table:not(.ai-tbl)')) {
    t.classList.add('ai-tbl', 'md-tbl');
    const wrap = document.createElement('figure');
    wrap.className = 'ai-tblw';
    wrap.innerHTML = '<div class="ai-tbls"></div>';
    t.replaceWith(wrap);
    wrap.firstChild.append(t);
    const ncols = t.rows[0]?.cells.length || 0;
    [...(t.tHead?.rows[0]?.cells || [])].forEach((th, i) => { th.innerHTML = `<button type="button" data-aisort="${i}">${th.innerHTML}${ic('angle-down')}</button>`; }); // sortable too
    for (const td of t.querySelectorAll('tbody td')) td.dataset.v = td.textContent.trim();
    for (let c = 0; c < ncols; c++) {
      const cells = [...t.querySelectorAll(`tbody tr > :nth-child(${c + 1})`)];
      const nums = cells.filter((td) => RICH_NUM.test(td.textContent.trim())).length;
      if (cells.length && nums >= Math.ceil(cells.length * 0.6)) { // a numbers column: right-aligned, header too
        for (const td of cells) td.classList.add('num');
        t.querySelector(`thead tr > :nth-child(${c + 1})`)?.classList.add('num');
      }
      for (const td of cells) { if (!td.querySelector('*')) { const p = richPill(td.textContent); if (p) td.innerHTML = p; } }
    }
  }
  for (const i of root.querySelectorAll('.ai-bar i[data-w]')) i.style.width = i.dataset.w + '%';
}

// a ```table's header sorts its column: first by value, again to reverse
function richSort(th) {
  const t = th.closest('table');
  const i = +th.querySelector('[data-aisort]').dataset.aisort;
  const dir = th.dataset.dir === 'asc' ? 'desc' : 'asc';
  for (const h of t.tHead.rows[0].cells) delete h.dataset.dir;
  th.dataset.dir = dir;
  const rows = [...t.tBodies[0].rows];
  const key = (r) => { const v = r.cells[i]?.dataset.v ?? ''; const n = parseFloat(String(v).replace(/[^\d.\-]/g, '')); return Number.isFinite(n) && /\d/.test(v) ? n : String(v).toLowerCase(); };
  rows.sort((a, b) => { const x = key(a), y = key(b); const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y)); return dir === 'asc' ? c : -c; });
  t.tBodies[0].append(...rows);
}

function richLib(name) {
  return (RICH.libs[name] ||= new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = document.querySelector(`meta[name="lib-${name}"]`).content; // versioned by the server: cached for good
    s.onload = ok;
    s.onerror = () => { delete RICH.libs[name]; fail(new Error(name + " didn't load")); };
    document.head.append(s);
  }));
}
