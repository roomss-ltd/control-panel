// cp:code (DESIGN.md 2.10): a span of a file, read from disk with the chat's code colours, line numbers and the
// agent's note, re-read while on screen when the file changes, with Open in editor (code.js). Registered through
// window.CPC_PARTS, which works with or without the component registry on the page.
'use strict';
{
  const POLL_MS = 2000, READ_MAX = 4 << 20;
  const timers = new WeakMap();
  const opened = (id) => { // open:true opens the editor once per block, not on every page load
    const seen = JSON.parse(localStorage.getItem('cpcCodeOpened') || '[]');
    if (seen.includes(id)) return true;
    localStorage.setItem('cpcCodeOpened', JSON.stringify([id, ...seen].slice(0, 200)));
    return false;
  };

  // the editor beside the chat when the viewer is on the page (cpOpenFile), else in an overlay
  function openEditor(path, line, ctx) {
    if (window.cpOpenFile) return window.cpOpenFile(path, { line, ctx });
    const d = document.createElement('dialog');
    d.className = 'code-dlg';
    d.innerHTML = '<div></div>';
    document.body.append(d);
    const ed = window.CODE.open(d.firstChild, path, { line, ctx, focus: true, onClose: () => { d.close(); d.remove(); } });
    d.addEventListener('cancel', (e) => { e.preventDefault(); d.querySelector('[data-c="close"]')?.click(); }); // Esc: the editor's close (asks when unsaved)
    d.tabIndex = -1;
    d.showModal();
    d.focus(); // not the header's first button (an Enter there would leave for Files); the editor takes it once loaded
    return ed;
  }

  (window.CPC_PARTS ||= []).push(['code', {
    async mount(el, data, ctx) {
      const C = window.CODE, path = window.CPC?.abs ? window.CPC.abs(data.path, ctx) : C.abs(data.path, ctx.cwd);
      const { from, to } = C.lines(data.lines), name = String(path).split('/').pop().toLowerCase();
      const ext = name.includes('.') ? name.split('.').pop() : name; // hl() only needs it to know # comments (py, sh, Makefile…)
      el.innerHTML = `<div class="cb cpcc"><div class="cb-h">${ic('document-code')}<span class="cb-l" title="${esc(path)}">${esc(C.rel(path, ctx.cwd))}` +
        `<span class="cpcc-ln">:${from}${to > from ? '-' + to : ''}</span></span>` +
        `<button type="button" class="cpcc-open">${ic('arrow-up-right')}Open in editor</button><button type="button" class="cb-copy">${ic('copy')}Copy</button></div>` +
        (data.note ? `<div class="cpcc-note">${esc(data.note)}</div>` : '') +
        `<pre style="counter-reset: ln ${from - 1}"><code></code></pre></div>`;
      const code = el.querySelector('code');
      el.querySelector('.cpcc-open').addEventListener('click', () => openEditor(path, from, ctx));
      let mtime = 0;
      const read = async () => {
        if (!/^[/~]/.test(path)) throw new Error(`${data.path} is relative, and this chat has no repository to find it in`); // the server would answer 400
        const r = await fetch(`/api/fs/raw?path=${encodeURIComponent(path)}&head=${READ_MAX}`, { credentials: 'same-origin', cache: 'no-store' });
        if (r.status === 404) throw new Error(`no file at ${data.path}`);
        if (r.status !== 200) throw new Error((await r.json().catch(() => ({}))).error || `can't read ${data.path} (${r.status})`);
        mtime = +r.headers.get('X-Mtime') || 0;
        const lines = (await r.text()).split('\n');
        if (from > lines.length) throw new Error(`${data.path} has ${lines.length} lines; the span starts at ${from}`);
        code.innerHTML = hl(lines.slice(from - 1, to).join('\n'), ext).map((l) => `<span class="cl">${l}</span>`).join('\n');
      };
      await read(); // a failure here is the registry's error card
      if (data.open && window.cpOpenFile && !opened(el.dataset.cpcId || path)) openEditor(path, from, ctx);
      const check = async () => { // while on screen: the file changed → read it again
        const r = el.getBoundingClientRect();
        if (!el.isConnected || document.hidden || !r.width || r.bottom < 0 || r.top > innerHeight) return;
        const h = await fetch(`/api/fs/raw?path=${encodeURIComponent(path)}`, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store' }).catch(() => null);
        const m = h?.ok ? +h.headers.get('X-Mtime') || 0 : -1;
        if (m === mtime) return;
        el.querySelector('.cpcc-gone')?.remove();
        await read().catch((e) => { mtime = m; el.querySelector('.cpcc').insertAdjacentHTML('beforeend', `<div class="cpcc-gone">${esc(e.message)}</div>`); });
      };
      const tick = () => check().finally(() => { if (timers.has(el)) timers.set(el, setTimeout(tick, POLL_MS)); }); // the next check after this one ends
      timers.set(el, setTimeout(tick, POLL_MS));
    },
    unmount(el) { clearTimeout(timers.get(el)); timers.delete(el); },
  }]);
}
