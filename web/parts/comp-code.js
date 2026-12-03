// cp:code (docs/code.md): a span of a file, read from disk with the chat's code colours, line numbers and the
// agent's note, re-read while on screen when the file changes, with Open in editor (code.js). The span keeps the
// lines it first read: when lines are added or removed above them it follows them (CODE.find), and when they are
// no longer there it says so. Registered through window.CPC_PARTS, which works with or without the component
// registry on the page.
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
      let { from, to } = C.lines(data.lines); // where the span is now (it moves with its lines)
      const name = String(path).split('/').pop().toLowerCase();
      const ext = name.includes('.') ? name.split('.').pop() : name; // hl() only needs it to know # comments (py, sh, Makefile…)
      el.innerHTML = `<div class="cb cpcc"><div class="cb-h">${ic('document-code')}<span class="cb-l" title="${esc(path)}">${esc(C.rel(path, ctx.cwd))}` +
        `<span class="cpcc-ln">:${from}${to > from ? '-' + to : ''}</span></span>` +
        `<button type="button" class="cpcc-open">${ic('arrow-up-right')}Open in editor</button><button type="button" class="cb-copy">${ic('copy')}Copy</button></div>` +
        (data.note ? `<div class="cpcc-note">${esc(data.note)}</div>` : '') +
        `<pre style="counter-reset: ln ${from - 1}"><code></code></pre></div>`;
      const code = el.querySelector('code');
      el.querySelector('.cpcc-open').addEventListener('click', () => openEditor(path, from, ctx));
      const say = (t) => el.querySelector('.cpcc').insertAdjacentHTML('beforeend', `<div class="cpcc-gone">${esc(t)}</div>`);
      let mtime = 0, want = null; // want: the span's lines as first read
      // read draws the span; on a later read, where its lines are now (the nearest place they all still are), else
      // where they were, with a note
      const read = async () => {
        if (!/^[/~]/.test(path)) throw new Error(`${data.path} is relative, and this chat has no repository to find it in`); // the server would answer 400
        const r = await fetch(`/api/fs/raw?path=${encodeURIComponent(path)}&head=${READ_MAX}`, { credentials: 'same-origin', cache: 'no-store' });
        if (r.status === 404) throw new Error(`no file at ${data.path}`);
        if (r.status !== 200) throw new Error((await r.json().catch(() => ({}))).error || `can't read ${data.path} (${r.status})`);
        mtime = +r.headers.get('X-Mtime') || 0;
        const lines = (await r.text()).split('\n');
        let note = '';
        if (!want) {
          if (from > lines.length) throw new Error(`${data.path} has ${lines.length} lines; the span starts at ${from}`);
          want = lines.slice(from - 1, to);
        } else {
          const at = C.find(lines, want, from - 1);
          if (at < 0) note = 'These lines changed since this reply.';
          else if (at !== from - 1) {
            [from, to] = [at + 1, at + want.length];
            el.querySelector('.cpcc-ln').textContent = `:${from}${to > from ? '-' + to : ''}`;
            el.querySelector('pre').style.counterReset = `ln ${from - 1}`;
          }
        }
        code.innerHTML = hl(lines.slice(from - 1, to).join('\n'), ext).map((l) => `<span class="cl">${l}</span>`).join('\n');
        return note;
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
        await read().then((note) => note && say(note), (e) => { mtime = m; say(e.message); });
      };
      const tick = () => check().finally(() => { if (timers.has(el)) timers.set(el, setTimeout(tick, POLL_MS)); }); // the next check after this one ends
      timers.set(el, setTimeout(tick, POLL_MS));
    },
    unmount(el) { clearTimeout(timers.get(el)); timers.delete(el); },
  }]);
}
