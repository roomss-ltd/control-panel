'use strict';

// comp-file.js: the cp:file component (web/components/file.json): one card per file a reply hands over, with its
// type, folder and note at once (render), then its size and age from a HEAD of /api/fs/raw and, for a picture, a
// thumbnail (mount). Audio and video carry a native player inline. Open goes through the registry's file: target
// (cpOpenFile, viewer.js); Download is the raw file as an attachment.
{
  const kindOf = (p) => FM_KIND[extOf(p)] || ''; // files.js's kinds: img, audio, video, pdf, sheet...
  const label = (p) => (KIND.find(([re]) => re.test(p)) || [0, 'File'])[1]; // app.js's card labels
  // a path as the model wrote it, absolute: the registry's resolver when it is there (~/, relative to the repository),
  // its .. resolved so the card shows the folder that is read (~/tmp/x/../../etc/ is ~/etc/)
  const norm = (p) => p.split('/').reduce((o, s) => (s === '..' && o.length > 1 && o.at(-1) !== '..' ? o.pop() : s !== '.' && o.push(s), o), []).join('/');
  const abs = (p, ctx) => norm(window.CPC?.abs ? CPC.abs(p, ctx) : p.startsWith('/') || p.startsWith('~') ? p : (ctx?.cwd ? ctx.cwd + '/' : '') + p);
  const rel = (p) => !/^[/~]/.test(p); // still relative after abs(): a chat with no repository
  const filesOf = (data) => [...(data.path ? [data] : []), ...(data.files || [])];

  function card(f, ctx) {
    const p = abs(f.path, ctx), name = p.split('/').pop(), k = rel(p) ? '' : kindOf(p), raw = fmRaw(p);
    const media = k === 'audio' ? `<audio controls preload="metadata" src="${raw}"></audio>`
      : k === 'video' ? `<video controls preload="metadata" src="${raw}"></video>` : '';
    return `<div class="cpf" data-path="${esc(p)}"><div class="cpf-r"><span class="cpf-th">${fxBadge(name)}</span>` +
      `<span class="cpf-b"><b title="${esc(tilde(p))}">${esc(f.title || name)}</b>` +
      `<span class="cpf-m"><span>${esc(label(p))}</span><span class="cpf-sz"></span><span class="cpf-age"></span><span class="cpf-dir">${esc(tilde(p).replace(/[^/]*$/, ''))}</span></span>` +
      (f.note ? `<span class="cpf-n">${esc(f.note)}</span>` : '') + '</span>' +
      `<button type="button" class="btn sm" data-cpc-open="file:${esc(p)}">${ic('arrow-up-right')}<span>Open</span></button>` +
      `<a class="icon-btn ghost sm" href="${fmRaw(p, 1)}" download title="Download" aria-label="Download ${esc(name)}">${ic('download2')}</a></div>${media}</div>`;
  }
  async function meta(c) { // size, age, and a picture's thumbnail, once the file is known to exist
    const p = c.dataset.path;
    if (rel(p)) { // J.A.R.V.I.S has no repository to find a relative path in: the panel would answer 400
      c.classList.add('gone');
      $('.cpf-sz', c).textContent = 'not an absolute path';
      return;
    }
    const r = await fetch(fmRaw(p), { method: 'HEAD', credentials: 'same-origin' }).catch(() => null);
    if (!r?.ok) {
      c.classList.add('gone');
      $('.cpf-sz', c).textContent = r?.status === 404 ? 'not found' : "can't read it";
      return;
    }
    const size = +r.headers.get('Content-Length') || 0, mtime = +r.headers.get('X-Mtime') || 0;
    $('.cpf-sz', c).textContent = fmtB(size);
    $('.cpf-age', c).textContent = mtime ? ago(mtime / 1000) : '';
    if (kindOf(p) === 'img') $('.cpf-th', c).innerHTML = `<img src="${esc(fmPic({ path: p, size, mtime }, 96, 96, true))}" alt="" loading="lazy">`;
  }

  const list = (data, ctx) => `<div class="cpf-list">${filesOf(data).map((f) => card(f, ctx)).join('')}</div>`;
  (window.CPC_PARTS ||= []).push(['file', {
    render: list,
    // the md stage's ctx has no repository (a Claude chat's text is drawn before its pane is known): a relative path
    // is resolved here, with the chat's own ctx, and the cards drawn again
    mount(el, data, ctx) {
      const t = document.createElement('template'); // inert, unlike a range's fragment, whose <script> would run
      t.innerHTML = list(data, ctx);
      el.querySelector('.cpf-list')?.replaceWith(t.content);
      for (const c of el.querySelectorAll('.cpf[data-path]')) meta(c);
    },
  }]);
}
