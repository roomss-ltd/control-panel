'use strict';

// viewer.js: window.cpOpenFile(path, {line, ctx}) opens any file a chat hands over (a file card, an edited file's
// path, cp:file, a file: link). In a pane chat it opens as a tab of the side panel (sidetabs.js SIDETABS.file): the
// Files viewers (files.js fmView1: PDF, Word, sheets, slides, images incl. HEIC, audio, video, Markdown, CSV), or the
// editor for text and code (CODE.open when the code part is loaded, else fmView1's CodeMirror); an HTML page opens
// beside the chat (artSide) to mark up. In a split-view tile (no side panel) it shows in the drawer's preview pane
// (#dr-preview) with the same viewers, an HTML page too, so the page's comment relay (app.js) keeps working. With no
// chat open, the file opens on the Files page. In the preview pane, Esc, the × or another file asks first over
// unsaved edits. Any other way out (switching chats, closing the drawer, back, a nav click: app.js
// closePreview) never loses them: a Files viewer's tab moves to the Files page as it stands, and a code editor
// (CODE) with unsaved edits stays open over the chat.
{
  let cur = null; // what the pane shows: { t: the fmView1 tab, ed: the CODE editor, if that is what drew it }

  // a chat's path, absolute: ~/ against the panel's home (the server resolves it too), relative against the
  // repository the chat works in (with none known it stays relative, and the read fails: never one from /), and its
  // .. resolved, so the folder shown is the one read
  const norm = (p) => p.split('/').reduce((o, s) => (s === '..' && o.length > 1 && o.at(-1) !== '..' ? o.pop() : s !== '.' && o.push(s), o), []).join('/');
  const abs = (p, cwd) => norm(/^~\//.test(p) && window.cpHome ? window.cpHome + p.slice(1)
    : p.startsWith('/') || p.startsWith('~') || !(cwd || D.root) ? p : (cwd || D.root) + '/' + p);
  // text and code: what fmView1 would open as text (its kind is a guess, the bytes decide); OpenDocument
  // text and slides are zips with no viewer, so fmView1's card offers them to download
  const isCode = (name) => fmKind(name) === 'text' && !/\.(odt|odp)$/i.test(name);
  const dirty = () => !!(cur && (cur.ed ? cur.ed.dirty?.() : cur.t.dirty));

  function head(t) {
    const dir = tilde(t.path).replace(/[^/]*$/, '');
    $('#dr-preview .pv-h').innerHTML = `<button type="button" class="icon-btn ghost sm" data-cpv="close" aria-label="Back to the chat" title="Back (Esc)">${ic('angle-left')}</button>` +
      `${fxBadge(t.name)}<div class="pv-t"><b title="${esc(t.path)}">${esc(t.name)}</b><span>${esc(dir)}${t.meta ? ' · ' + esc(t.meta) : ''}</span></div>` +
      // files.js builds the lead (mode switch, Fit / 100%), escaped there; its data-mode is renamed, because the drawer
      // reads every [data-mode] under #drawer as its chat / terminal switch (and clears their aria-pressed each render)
      (t.lead ? `<span class="cpv-lead">${t.lead.replaceAll('data-mode=', 'data-cpv-mode=')}</span>` : '') +
      (t.dirty ? `<button type="button" class="btn sm primary" data-fa="save">${ic('check')}<span>Save</span></button>` : '') +
      `<button type="button" class="btn sm" data-fcopy>${ic('copy')}<span>Copy path</span></button>` +
      `<a class="btn sm" href="${fmRaw(t.path, 1)}" download>${ic('download2')}<span>Download</span></a>` +
      (EMBED ? '' : `<button type="button" class="btn sm" data-cpv="files">${ic('folder-open')}<span>Open in Files</span></button>`) + // not from a split-view tile
      `<button type="button" class="icon-btn ghost sm" data-cpv="close" aria-label="Close preview" title="Close (Esc)">${IC.x}</button>`;
  }
  // the pane's own close (and another file over it): over unsaved edits it asks first, and a yes discards them
  const discard = async () => !dirty() || fmAsk(`Close ${cur.t.name}?`, 'Your unsaved changes will be lost.', 'Discard changes', true);
  async function askClose() {
    if (!(await discard())) return false;
    $('#dr-preview').cpClose?.(true);
    closePreview();
    return true;
  }
  function reveal(t, line) { // fmView1's editor: the cursor on that line, scrolled into view
    const v = t.ed?.view, n = parseInt(line, 10);
    if (!v || !(n > 0)) return;
    const at = v.state.doc.line(Math.min(n, v.state.doc.lines)).from;
    v.dispatch({ selection: { anchor: at }, scrollIntoView: true });
  }

  window.cpOpenFile = async (path, { line, ctx } = {}) => {
    if (D.key) ctx ||= window.CPC?.claudeCtx?.(); // a file card, a peek, an edited file's path: this chat's (the editor's Ask and Edit)
    path = abs(String(path || ''), ctx?.cwd);
    const pv = $('#dr-preview'), name = path.split('/').pop();
    if (!D.key || !pv) return fmShow(path);
    const html = /\.html?$/i.test(name);
    if (html && !EMBED) return artSide(path, name, { kind: 'pane', key: D.key, session: D.session, pane: D.pane });
    if (window.SIDETABS?.file(path, { line, ctx, code: isCode(name) && !!window.CODE?.open })) return; // as a tab beside the chat (sidetabs.js)
    if (cur && !(await discard())) return; // the file shown before goes first, its unsaved edits only on a yes
    pv.cpClose?.(true);
    F.path = path; // app.js reads it: Esc, Copy path, the Documents list's mark, the HTML comment relay
    pv.innerHTML = '<header class="pv-h"></header><div class="pv-view cpv-body"><div class="fm-pane"></div></div>';
    pv.hidden = false;
    const t = { id: ++FM.seq, path, name, el: $('.fm-pane', pv), onChange: (x) => { if (cur?.t === x) head(x); } };
    const me = (cur = { t });
    // drop: after a yes to discard. app.js closePreview calls it without: unsaved edits are kept (false: the pane stays)
    pv.cpClose = (drop) => {
      if (cur !== me) return;
      if (!drop && dirty()) {
        if (me.ed) { toast(`Unsaved edits to ${name}: still open over the chat`); return false; } // CODE's editor lives only here
        fmKeep(t);
        toast(`Unsaved edits to ${name} kept in Files`);
      } else { me.ed?.close?.(); fmDrop1(t); }
      cur = null;
      pv.cpClose = null;
    };
    head(t);
    renderFilesPanel();
    if (html) { // a split-view tile: the page itself, sandboxed; its comments reach the chat through app.js's relay
      const body = $('.cpv-body', pv);
      body.classList.add('frame');
      body.innerHTML = `<iframe class="pv-frame" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" src="${fmRaw(path)}" title="${esc(name)}"></iframe>`;
      return;
    }
    if (isCode(name) && window.CODE?.open) { // its own × (which asks over unsaved edits) closes the pane too
      me.ed = CODE.open(t.el, path, { line, ctx, onClose: () => { if (cur === me) { pv.cpClose(true); closePreview(); } } });
      return;
    }
    await fmView1(t);
    if (cur !== me) return; // closed, or another file opened, while it loaded
    head(t); // what the viewer learnt: pages, rows, the mode switch
    reveal(t, line);
  };

  const pv = $('#dr-preview');
  pv?.addEventListener('click', (e) => {
    if (!cur) return;
    const b = e.target.closest('[data-cpv], [data-fa], [data-cpv-mode]');
    if (!b) return;
    e.stopPropagation(); // the pane's own buttons: nothing for the drawer's click handler
    if (b.dataset.cpv === 'close') return askClose();
    if (b.dataset.cpv === 'files') { const p = cur.t.path; return askClose().then((ok) => ok && fmShow(p)); }
    if (b.dataset.fa) return fmFileAct(b.dataset.fa, cur.t, b); // save, fit, send (fmCard), from files.js
    return fmMode(cur.t, b.dataset.cpvMode); // Markdown: Preview / Split / Source; CSV: Table / Source
  });
  // Esc over unsaved edits asks first; otherwise app.js's Esc (on window, after this) closes the pane. Not an Esc
  // the editor used (its search panel, a completion): that one is defaultPrevented.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !dirty() || e.target.closest?.('dialog')) return;
    e.stopPropagation();
    e.preventDefault(); // else the same key press cancels the dialog it opens
    askClose();
  });
}
