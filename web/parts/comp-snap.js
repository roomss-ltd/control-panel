'use strict';
// cp:snap — a quick HTML canvas in the chat. The model's HTML is stored content-addressed under
// ~/.cache/control-panel/snaps/<sha256[:16]>.html (written once, through Files' PUT) and shown in an iframe from
// /api/fs/raw, which serves HTML under the Files sandbox CSP (inline script and style, https: libraries, no network
// calls). A srcdoc or blob: frame would inherit the panel's own CSP, which blocks inline scripts. A tiny reporter put
// in the file posts its height ({type:'cp-snap', h}) so the frame fits its content (up to 1200 px unless the block
// sets height=). Header: Open beside chat (the artefact panel, with comments), Copy HTML, Full screen.
{
  const DIR = '~/.cache/control-panel/snaps';
  // The height reporter. It goes after a leading <!DOCTYPE …> (a script before it would put the page in quirks mode),
  // else first, after a doctype of its own: in quirks mode the body is as tall as the frame, so content that stretches
  // to it (a flex row of cards) follows the frame instead of setting it. It measures the content: the lowest of the body's children (with their own bottom margin) and loose
  // text, fixed ones skipped, then the body's padding, border and margin under it. Never the body's own box: a body
  // sized to the frame (min-height:100vh, height:100%, the usual centred preview) would grow with every report up to
  // the cap. Content that still follows the frame (a 100vh wrapper inside a body margin, a space-between column)
  // shows as a report that grew by exactly as much as the frame did, and is not sent: the frame stays where it was.
  const REPORTER = '<script>(()=>{const r=document.createRange(),h=()=>{const b=document.body;let m=0;if(!b)return 0;' +
    "for(const n of b.childNodes){const c=n.nodeType===1&&getComputedStyle(n);if(c&&c.position!=='fixed')m=Math.max(m,n.getBoundingClientRect().bottom+parseFloat(c.marginBottom));" +
    'else if(n.nodeType===3&&n.data.trim()){r.selectNodeContents(n);m=Math.max(m,r.getBoundingClientRect().bottom)}}' +
    'const s=getComputedStyle(b);return Math.ceil(m+scrollY+parseFloat(s.paddingBottom)+parseFloat(s.borderBottomWidth)+parseFloat(s.marginBottom))};' +
    "let v0=0,h0=0;const p=()=>{const v=innerHeight,x=h();if(v0&&v!==v0&&x-h0===v-v0)return;v0=v;h0=x;parent.postMessage({type:'cp-snap',h:x},'*')}," +
    'o=new ResizeObserver(p);o.observe(document.documentElement);' +
    "addEventListener('DOMContentLoaded',()=>{o.observe(document.body);for(const c of document.body.children)o.observe(c);p()});addEventListener('load',p)})()</script>";
  const snapDoc = (body) => {
    const m = /^\s*<!doctype[^>]*>/i.exec(body);
    return m ? m[0] + REPORTER + body.slice(m[0].length) : '<!DOCTYPE html>' + REPORTER + body;
  };
  const hex16 = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))]
    .slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
  // one folder level per call (that's what /api/fs/mkdir makes); one made meanwhile (409) is fine
  const mkdir = async (p) => {
    const r = await fetch('/api/fs/mkdir', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p }) });
    if (r.status !== 200 && r.status !== 409) throw new Error(`can't make ${p}: ${(await r.json().catch(() => ({}))).error || r.status}`);
  };
  const ls = async (p) => {
    const r = await fetch('/api/fs/list?path=' + encodeURIComponent(p), { credentials: 'same-origin', cache: 'no-store' });
    if (!r.ok) throw new Error(`can't read ${p} (${r.status})`);
    return new Set((await r.json()).entries.map((e) => e.name));
  };
  // The snaps already stored, read once per page load, making the folders a level at a time the first time. What is
  // there is learnt from listings, never from a probe that answers 404 or 409: the browser logs those as errors.
  let names = null;
  const stored = () => (names ||= (async () => {
    let have = await ls('~/.cache').catch(() => null);
    if (!have) { await mkdir('~/.cache'); have = new Set(); }
    for (const [dir, sub] of [['~/.cache', 'control-panel'], ['~/.cache/control-panel', 'snaps']]) {
      if (have.has(sub)) have = await ls(`${dir}/${sub}`);
      else { await mkdir(`${dir}/${sub}`); have = new Set(); }
    }
    return have;
  })().catch((e) => { names = null; throw e; }));
  // the stored file for a body, written at most once per hash: the promise is shared by every copy that mounts, and
  // a file already on disk (an earlier page load, another tab: 409) is never written again
  const made = new Map();
  const store1 = (h, body) => {
    if (!made.has(h)) made.set(h, (async () => {
      const path = `${DIR}/${h}.html`;
      if (!(await stored()).has(h + '.html')) {
        const w = await fetch(`/api/fs/file?path=${encodeURIComponent(path)}&mtime=0&nolink=1`, { method: 'PUT', credentials: 'same-origin', body: snapDoc(body) });
        if (w.status !== 200 && w.status !== 409) throw new Error(`couldn't store the snap: ${(await w.json().catch(() => ({}))).error || w.status}`);
      }
      return path;
    })().catch((e) => { made.delete(h); throw e; }));
    return made.get(h);
  };
  // a frame's height report, taken only from that frame's own window
  const onMsg = (e) => {
    if (e.data?.type !== 'cp-snap') return;
    const f = [...document.querySelectorAll('iframe.snap-f[data-auto]')].find((x) => x.contentWindow === e.source);
    const h = +e.data.h;
    if (f && h > 0) f.style.height = Math.min(1200, Math.max(40, Math.ceil(h))) + 'px';
  };
  const frame = (path, title) => `<iframe class="snap-f" sandbox="allow-scripts allow-popups" src="${esc(fmRaw(path))}" title="${esc(title)}"></iframe>`;
  function full(path, title) {
    const o = document.createElement('div');
    o.className = 'snap-full';
    o.innerHTML = `<header><b>${esc(title)}</b><span class="snap-x"><kbd>Esc</kbd><button type="button" class="icon-btn" data-snapx title="Close (Esc)" aria-label="Close">${ic('xmark')}</button></span></header>${frame(path, title)}`;
    const done = () => { o.remove(); removeEventListener('keydown', key); };
    const key = (e) => { if (e.key === 'Escape') done(); };
    o.addEventListener('click', (e) => { if (e.target.closest('[data-snapx]')) done(); });
    addEventListener('keydown', key);
    document.body.append(o);
  }
  let listening = false;
  const impl = {
    async mount(el, data, ctx) {
      const body = String(data.body || ''), title = data.title || 'Snap', fixed = +data.height || 0;
      if (!listening) { listening = true; addEventListener('message', onMsg); }
      el.querySelector('.cpc-ph')?.remove(); // the registry's placeholder label; its <template> of the source stays
      el.insertAdjacentHTML('beforeend', `<div class="snap-h">${ic('element')}<b>${esc(title)}</b><span class="spacer"></span>` +
        `<button type="button" class="btn sm" data-snap="side" disabled>${ic('sidebar-left2')}Open beside chat</button>` +
        `<button type="button" class="btn sm" data-snap="copy">${ic('copy')}Copy HTML</button>` +
        `<button type="button" class="icon-btn ghost sm" data-snap="full" title="Full screen" aria-label="Full screen" disabled>${ic('maximize')}</button></div>` +
        `<div class="snap-b"><span class="snap-wait">Drawing…</span></div>`);
      el.querySelector('[data-snap="copy"]').onclick = () => navigator.clipboard.writeText(body).then(() => toast('HTML copied'), () => toast("Couldn't copy", true));
      const path = await store1(await hex16(body), body);
      el.querySelector('.snap-b').innerHTML = frame(path, title);
      const f = el.querySelector('.snap-f');
      if (fixed) f.style.height = fixed + 'px'; else f.dataset.auto = '';
      for (const b of el.querySelectorAll('[disabled]')) b.disabled = false;
      el.querySelector('[data-snap="side"]').onclick = () => artSide(path, title, ctx.side || { kind: 'main' });
      el.querySelector('[data-snap="full"]').onclick = () => full(path, title);
    },
  };
  (window.CPC_PARTS ||= []).push(['snap', impl]);
  if (typeof module === 'object') module.exports = { snapDoc };
}
