'use strict';
// cp:artifact (and bare ```artifact in J.A.R.V.I.S) — a page handed over for review. The card shows its type, title,
// who made it, the note, the path, how long ago it changed, a live preview at a quarter scale and how many comments it
// has (<page>.comments.json); Open puts it beside the chat in the artefact panel (artside.js), where the owner marks
// it up and the agent answers on the page. A new card opens itself once per page: when its message is under a
// minute old and its chat is on screen. A path that is not HTML opens in the file viewer (cpOpenFile) or the Files
// page.
{
  // ~/ and absolute paths as they are; a relative one against the chat's repository (the registry's CPC.abs when it is
  // on the page)
  const abs = (p, ctx) => (window.CPC?.abs ? CPC.abs(p, ctx) : p.startsWith('/') || p.startsWith('~/') || !ctx?.cwd ? p : ctx.cwd.replace(/\/$/, '') + '/' + p);
  const ago = (ms) => {
    const s = Math.max(0, (Date.now() - ms) / 1000);
    return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
  };
  // a page beside the chat; any other file through the registry's file: target (cpOpenFile, else the Files page)
  const open = (p, title, ctx) => (isHTML(p) ? artSide(p, title, ctx.side || { kind: 'main' }) : ctx.open('file:' + p));
  // when the message that carries the card was written, in ms: the item behind the Claude chat's message
  // ([data-copyi]) or J.A.R.V.I.S's answer (its Copy button's [data-aicopy] key); J.A.R.V.I.S's turn still being
  // written is now. A card in neither (a harness) falls back to the page's own mtime.
  function sentAt(el, mtime) {
    if (el.closest('.ai-going')) return Date.now();
    const i = el.closest('.msg-a')?.querySelector('[data-copyi]')?.dataset.copyi;
    const k = el.closest('.ai-ans')?.nextElementSibling?.querySelector('[data-aicopy]')?.dataset.aicopy;
    const it = i != null && typeof D === 'object' ? (el.closest('#dr-sa') ? SA : D).items?.[+i]
      : k != null && typeof AI === 'object' ? AI.items?.find((x) => x.k === k) : null;
    return it?.t ? it.t * 1000 : mtime;
  }
  // once per page, ever (kept in this browser): a chat opened again later does not pop it open again
  function autoOpen(el, p, title, ctx, mtime) {
    const seen = JSON.parse(store.get('cpcArtOpened', '[]') || '[]');
    if (seen.includes(p) || Date.now() - sentAt(el, mtime) > 60e3 || !el.isConnected || !el.getClientRects().length || document.hidden) return;
    store.set('cpcArtOpened', JSON.stringify([p, ...seen].slice(0, 200)));
    open(p, title, ctx);
  }
  const impl = {
    async mount(el, data, ctx) {
      const p = abs(String(data.path), ctx), name = p.split('/').pop(), title = data.title || name, html = isHTML(p);
      el.querySelector('.cpc-ph')?.remove(); // the registry's placeholder label; its <template> of the source stays
      el.insertAdjacentHTML('beforeend', `<div class="cpa-h">${fxBadge(name)}<div class="cpa-t"><b>${esc(title)}</b>` +
        `<span>${esc([data.by, 'updated …'].filter(Boolean).join(' · '))}</span></div>` +
        `<span class="cpa-n" hidden></span><button type="button" class="btn sm primary" data-cpa>${ic('chat-round-dots')}Open</button>` +
        `<a class="icon-btn ghost sm cpa-dl" href="${fmRaw(p, 1)}" download title="Download" aria-label="Download ${esc(name)}">${ic('download2')}</a></div>` +
        (data.note ? `<div class="cpa-note">${esc(data.note)}</div>` : '') +
        `<div class="cpa-p" title="${esc(p)}">${esc(tilde(p))}</div>` +
        (html ? `<button type="button" class="cpa-v" data-cpa aria-label="Open ${esc(title)}"></button>` : ''));
      el.addEventListener('click', (e) => { if (e.target.closest('[data-cpa]')) open(p, title, ctx); });
      // the page's folder says whether it is there, when it changed and whether it has marks, in one call (a probe of
      // a missing file would answer 404, which the browser logs as an error). A path still relative (J.A.R.V.I.S has no
      // repository to resolve it in) has no folder the panel can read: it is not asked for.
      const rel = !/^~?\//.test(p), i = p.lastIndexOf('/'), dir = p.slice(0, i) || '/';
      const ls = rel ? null : await fetch('/api/fs/list?path=' + encodeURIComponent(dir), { credentials: 'same-origin', cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const ent = (n) => ls?.entries?.find((e) => e.name === n && !e.dir);
      const page = ent(name), mtime = page?.mtime || 0;
      el.querySelector('.cpa-t span').textContent = [data.by, rel ? 'not an absolute path' : !ls ? "can't be read" : !page ? 'not found' : 'updated ' + ago(mtime)].filter(Boolean).join(' · ');
      if (!page) return el.querySelectorAll('.cpa-v, .cpa-dl').forEach((n) => n.remove());
      el.querySelector('.cpa-v')?.insertAdjacentHTML('beforeend', `<iframe sandbox="allow-scripts" src="${esc(fmRaw(p))}" loading="lazy" tabindex="-1" title="${esc(title)}"></iframe>`);
      const notes = html && ent(name + '.comments.json') ? await fetch(fmRaw(p + '.comments.json'), { credentials: 'same-origin', cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
      const marks = Array.isArray(notes?.comments) ? notes.comments : [], n = el.querySelector('.cpa-n');
      if (marks.length) { n.hidden = false; n.innerHTML = `${ic('comment')}${marks.length}`; n.title = `${marks.length} ${marks.length === 1 ? 'comment' : 'comments'}`; }
      if (data.open !== false && (html || window.cpOpenFile)) autoOpen(el, p, title, ctx, mtime);
    },
  };
  (window.CPC_PARTS ||= []).push(['artifact', impl]);
}
