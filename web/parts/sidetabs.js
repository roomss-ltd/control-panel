'use strict';
// sidetabs.js: everything a pane's chat opens beside it stacks as tabs in one side panel (#side-tabs), as in a browser
// or an IDE: an HTML artefact (artside.js), a file in the Files viewers (files.js fmView1), a code file in the editor
// (code.js CODE.open), a replay card's large view (comp-replay.js). Opening what is already open focuses its tab;
// closing the last tab closes the panel. Each chat (pane key) has its own tabs, and what they are (kind, path, title:
// never their content) is kept per chat in localStorage ('sideTabs'), so a reload brings them back.
// Hooks: artSide (artside.js) and cpOpenFile (viewer.js) hand their opens to SIDETABS.art and SIDETABS.file, and the
// replay part its large view to SIDETABS.hold, and app.js's click handler leaves a click in the panel alone (no jump
// back to the chat box). J.A.R.V.I.S's artefact and a split-view tile (EMBED) keep the old ways.
// It reads app.js's D four times a second, as artside.js does, to follow the chat on screen.
// A tab stays alive while hidden (its DOM, laid out but invisible: scroll, cursor, unsaved edits, playback), except:
// - the artefact: artside.js holds one page at a time (AS), so only the last artefact shown is alive. Another one, or
//   the same one after its chat was left (artside.js closes it then), reloads at the scroll it had and takes its marks
//   back from its comments file; a mark still being typed on the page is lost.
// - a replay's large view is its chat's live card, moved here: it goes back if the registry drops that card
//   (components.js remember), and a reload does not bring it back.
{
  const KINDS = ['art', 'file', 'code']; // what a reload brings back ('node', the replay's card, it cannot)

  // ---- a chat's tabs, pure (node --test sidetabs_test.js) ----
  // set: {tabs: [{kind, path, title, ...}], on: the active tab's path}. A tab is known by its path.

  // stOpen: the tab for tab.path (the one already open, else tab, added at the end), now the active one
  function stOpen(set, tab) {
    let t = set.tabs.find((x) => x.path === tab.path);
    if (!t) set.tabs.push((t = tab));
    set.on = t.path;
    return t;
  }
  // stClose drops a tab; the active one hands over to its right neighbour, else its left ('' when none is left)
  function stClose(set, path) {
    const i = set.tabs.findIndex((x) => x.path === path);
    if (i < 0) return;
    set.tabs.splice(i, 1);
    if (set.on === path) set.on = (set.tabs[i] || set.tabs[i - 1])?.path || '';
  }
  // stStep: the path of the tab d places from the active one, round the ends
  function stStep(set, d) {
    const n = set.tabs.length, i = set.tabs.findIndex((x) => x.path === set.on);
    return n ? set.tabs[(((i + d) % n) + n) % n].path : '';
  }
  // stSaved: what is kept of every chat's tabs ([[key, {tabs, on}]], the chat just changed first, 40 chats at most):
  // each tab's kind, path and title; a chat with none left is dropped
  function stSaved(all, key, set) {
    const rest = (Array.isArray(all) ? all : []).filter((e) => Array.isArray(e) && e[0] !== key);
    const tabs = set.tabs.filter((t) => KINDS.includes(t.kind)).map(({ kind, path, title }) => ({ kind, path, title }));
    return (tabs.length ? [[key, { tabs, on: set.on }], ...rest] : rest).slice(0, 40);
  }
  // stRestore: a chat's set from what was kept, anything malformed left out
  function stRestore(all, key) {
    const e = (Array.isArray(all) ? all : []).find((x) => Array.isArray(x) && x[0] === key)?.[1];
    const tabs = (Array.isArray(e?.tabs) ? e.tabs : []).filter((t) => KINDS.includes(t?.kind) && typeof t.path === 'string' && t.path)
      .map(({ kind, path, title }) => ({ kind, path, title: String(title || path.split('/').pop()) }));
    return { tabs, on: tabs.some((t) => t.path === e?.on) ? e.on : tabs[0]?.path || '' };
  }

  // stShown: the set on screen, when the chat shown has tabs; null otherwise (no chat on screen: shown is '')
  function stShown(sets, shown) {
    const set = shown ? sets.get(shown) : null;
    return set?.tabs?.length ? set : null;
  }

  if (typeof module === 'object') module.exports = { stOpen, stClose, stStep, stSaved, stRestore, stShown };
  else {
    // pane key → its set, for every chat seen since the page loaded. ponytail: every chat's tabs stay alive until
    // closed or the page reloads; drop a long-unvisited chat's bodies (a reload rebuilds them) if memory ever matters
    const sets = new Map();
    let shown = ''; // the chat whose tabs are on screen
    let live = null; // the artefact tab artside.js is showing (or last showed)
    let inside = false; // this file is calling artSide itself
    let el = null;
    const body = document.body;
    const KIND_IC = { pdf: 'file-pdf', img: 'image3', audio: 'wave-pulse', video: 'play-circle3', sheet: 'grid4', csv: 'grid4', md: 'file-text', docx: 'file-text', office: 'layers', bin: 'file-zip' };
    const tabIc = (t) => ic(t.icon || (t.kind === 'art' ? 'pen-tool' : t.kind === 'code' ? 'document-code' : KIND_IC[fmKind(t.title)] || 'file'));
    const kept = () => { try { return JSON.parse(store.get('sideTabs', '[]')); } catch { return []; } };
    const keep = (key) => store.set('sideTabs', JSON.stringify(stSaved(kept(), key, sets.get(key))));
    const active = () => { const s = sets.get(shown); return s?.tabs.find((t) => t.path === s.on) || null; };
    const dirty = (t) => !!(t.ed?.dirty() || t.fm?.dirty);

    function panel() {
      if (el) return el;
      body.insertAdjacentHTML('beforeend', '<aside id="side-tabs" class="st" aria-label="Opened beside the chat" hidden>' +
        '<div class="st-grip" role="separator" aria-orientation="vertical" aria-label="Drag to resize; double-click to reset" title="Drag to resize · double-click to reset"></div>' +
        `<button type="button" class="st-show" data-st="min" title="Show the tabs" aria-label="Show the tabs">${ic('angle-left')}<span></span></button>` +
        '<div class="st-bar"><div class="st-tabs" role="tablist" aria-label="Opened beside the chat"></div><div class="st-acts"></div></div>' +
        '<div class="st-stack"><div class="st-art st-off" role="tabpanel"></div></div></aside>');
      el = $('#side-tabs');
      const w = store.get('artW', ''); // the artefact panel's width, which this panel took over
      if (w) document.documentElement.style.setProperty('--art-w', w);
      el.addEventListener('click', onClick);
      el.addEventListener('mousedown', (e) => { if (e.button === 1 && e.target.closest('.st-tw')) e.preventDefault(); }); // no autoscroll
      el.addEventListener('auxclick', (e) => { const w = e.button === 1 && e.target.closest('.st-tw'); if (w) close(tabAt(w)); });
      // the panel covers nothing: an Esc in it never reaches app.js's, which would close the chat (in the bubble phase,
      // after the editor and the viewers had theirs)
      el.addEventListener('keydown', (e) => { if (e.key === 'Escape') e.stopPropagation(); });
      grip($('.st-grip', el));
      return el;
    }
    const tabAt = (n) => sets.get(shown)?.tabs[+n.closest('.st-tw').dataset.i];

    function setOf(key) {
      if (!sets.has(key)) sets.set(key, Object.assign(stRestore(kept(), key), { key }));
      const set = sets.get(key);
      if (!set.box) $('.st-stack', panel()).append((set.box = Object.assign(document.createElement('div'), { className: 'st-pane st-off' })));
      for (const t of set.tabs) t.key = key;
      return set;
    }
    // open: a tab in a chat's set (the one already there, else this one), on screen
    function open(key, tab) {
      const t = stOpen(setOf(key), Object.assign(tab, { key }));
      body.classList.remove('st-min');
      draw();
      asKeepPress(); // the chat narrows: what was pressed in it stays in view (artside.js)
      keep(key);
      if (t !== tab && tab.line) t.ed?.reveal(tab.line);
      return t;
    }

    // draw: the shown chat's tabs, and its active tab's body; no tabs, no panel
    function draw() {
      const set = stShown(sets, shown), on = !!set;
      if (!el && !on) return;
      panel().hidden = !on;
      body.classList.toggle('st-open', on);
      if (!on) { body.classList.remove('st-max', 'st-min'); return; }
      const a = active() || set.tabs[0];
      set.on = a.path;
      // the others are hidden, not taken out of the layout: a viewer that lost its width would lay itself out again
      // (a PDF at fit width, scrolled elsewhere) and a frame could lose its scroll
      for (const s of sets.values()) s.box?.classList.toggle('st-off', s !== set || a.kind === 'art');
      for (const t of set.tabs) t.el?.classList.toggle('st-off', t !== a);
      $('.st-art', el).classList.toggle('st-off', a.kind !== 'art');
      strip(set, a);
      if (a.kind === 'art') showArt(a);
      else if (!a.el) build(a, set);
    }
    function strip(set, a) {
      const bar = $('.st-tabs', el), had = bar.contains(document.activeElement), max = body.classList.contains('st-max');
      bar.innerHTML = set.tabs.map((t, i) => `<div class="st-tw${t === a ? ' on' : ''}${dirty(t) ? ' dirty' : ''}" role="presentation" data-i="${i}">` +
        `<button type="button" class="st-tab" role="tab" data-st-tab aria-selected="${t === a}" tabindex="${t === a ? 0 : -1}" title="${esc(t.kind === 'node' ? t.title : tilde(t.path))}">` +
        `${tabIc(t)}<span>${esc(t.title)}</span></button>` +
        `<button type="button" class="st-x" data-st-x tabindex="-1" title="Close (middle-click)" aria-label="Close ${esc(t.title)}">${ic('xmark')}</button></div>`).join('');
      $('.st-acts', el).innerHTML = `<button type="button" class="icon-btn ghost sm" data-st="min" title="Hide: the chat takes the screen" aria-label="Hide the tabs">${ic('angle-right')}</button>` +
        `<button type="button" class="icon-btn ghost sm" data-st="max" title="${max ? 'Back beside the chat' : 'Full screen'}" aria-label="${max ? 'Back beside the chat' : 'Full screen'}">${ic(max ? 'minimize' : 'maximize')}</button>` +
        (a.kind === 'node' ? '' : `<a class="icon-btn ghost sm" href="${fmRaw(a.path)}" target="_blank" rel="noopener" title="Open in a browser tab" aria-label="Open in a browser tab">${ic('arrow-up-right')}</a>`) +
        `<button type="button" class="icon-btn ghost sm" data-st="close" title="Close this tab" aria-label="Close this tab">${ic('xmark')}</button>`;
      $('.st-show span', el).textContent = a.title;
      if (had) $('.st-tw.on .st-tab', bar)?.focus();
      $('.st-tw.on', bar)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    // the artefact: artside.js's own panel (#art-side), moved into this one, reloaded only when it shows another page
    function showArt(a) {
      const slot = $('.st-art', el);
      let as = $('#art-side');
      if (live && AS.path === live.path) live.y = AS.y;
      if (as && slot.contains(as) && AS.path === a.path && AS.ctx?.key === shown) return;
      inside = true;
      try { artSide(a.path, a.title, { kind: 'pane', key: shown, session: D.session, pane: D.pane }); } finally { inside = false; }
      AS.y = a.y || 0; // review.js asks for its marks once loaded, and gets this scroll with them (asLoad)
      as = $('#art-side');
      if (!slot.contains(as)) slot.append(as); // before its page loads: moving a frame later would reload it
      live = a;
    }
    // a file or code tab's body, made once and kept while the tab is open
    function build(t, set) {
      t.el = Object.assign(document.createElement('div'), { className: 'st-p' + (t.kind === 'node' ? ' st-node' : '') });
      t.el.setAttribute('role', 'tabpanel');
      set.box.append(t.el);
      if (t.kind === 'node') return t.el.append(t.node);
      const ctx = t.ctx || window.CPC?.claudeCtx?.(); // a tab a reload brought back is drawn in its own chat, the one open
      if (t.kind === 'code') { t.ed = CODE.open(t.el, t.path, { line: t.line, ctx, onClose: () => drop(t) }); return; }
      t.el.innerHTML = '<div class="st-fh"></div><div class="st-fv"><div class="fm-pane"></div></div>';
      const f = (t.fm = { id: ++FM.seq, path: t.path, name: t.path.split('/').pop(), el: $('.fm-pane', t.el), onChange: () => head(t) });
      head(t);
      fmView1(f).then(() => head(t)); // what the viewer learnt: pages, rows, a mode switch
    }
    // a file tab's bar: its folder and what the viewer says, the viewer's own switch, Save, Copy path, Download, Files
    function head(t) {
      const f = t.fm, h = t.el && $('.st-fh', t.el);
      if (!h) return;
      h.innerHTML = `<span class="st-fp" title="${esc(t.path)}">${esc(tilde(t.path).replace(/[^/]*$/, ''))}${f.meta ? ' · ' + esc(f.meta) : ''}</span>` +
        (f.lead ? `<span class="st-lead">${f.lead}</span>` : '') + // files.js builds it, escaped there
        (f.dirty ? `<button type="button" class="btn sm primary" data-fa="save">${ic('check')}<span>Save</span></button>` : '') +
        `<button type="button" class="icon-btn ghost sm" data-st="copy" title="Copy path" aria-label="Copy path">${ic('copy')}</button>` +
        `<a class="icon-btn ghost sm" href="${fmRaw(t.path, 1)}" download title="Download" aria-label="Download">${ic('download2')}</a>` +
        `<button type="button" class="icon-btn ghost sm" data-st="files" title="Open in Files" aria-label="Open in Files">${ic('folder-open')}</button>`;
    }

    // close asks over unsaved edits (the code editor asks in its own bar: Save and close, Discard, Cancel); true: closed
    async function close(t) {
      if (!t) return false;
      if (t.kind === 'code' && t.ed?.dirty()) { go(t.path); $('[data-c="close"]', t.el)?.click(); return false; } // its close comes back as drop
      if (t.fm?.dirty && !(await fmAsk(`Close ${t.title}?`, 'Your unsaved changes will be lost.', 'Discard changes', true))) return false;
      drop(t);
      return true;
    }
    // drop takes a tab out of its chat and down, whoever asked (the tab's ×, the editor's own close, the replay's card)
    function drop(t) {
      const set = sets.get(t.key);
      if (!set?.tabs.includes(t)) return;
      stClose(set, t.path);
      if (t === live) { live = null; if (AS.path === t.path && $('.st-art', el).contains($('#art-side'))) artSideClose(); }
      t.ed?.close(); // a no-op when the editor closed itself
      if (t.fm) fmDrop1(t.fm);
      if (t.node && t.el?.contains(t.node)) t.done?.(); // the replay takes its card back
      t.el?.remove();
      keep(t.key);
      if (t.key === shown) draw();
    }
    function go(path, focus) {
      const set = sets.get(shown);
      if (!set || !path) return;
      set.on = path;
      draw();
      keep(shown);
      if (focus) $('.st-tw.on .st-tab', el)?.focus();
    }

    function onClick(e) {
      const tw = e.target.closest('.st-tw');
      if (tw) return e.target.closest('[data-st-x]') ? close(tabAt(tw)) : go(tabAt(tw)?.path);
      const b = e.target.closest('[data-st], [data-fa], [data-mode]'), t = active();
      if (!b || !t || b.closest('#art-side')) return;
      const a = b.dataset.st;
      if (a === 'min' || a === 'max') { body.classList.toggle('st-' + a); body.classList.remove(a === 'min' ? 'st-max' : 'st-min'); return strip(sets.get(shown), t); }
      if (a === 'close') return close(t);
      if (a === 'copy') return copy(t.path, b);
      if (a === 'files') return close(t).then((ok) => ok && fmShow(t.path));
      if (!t.fm) return;
      if (b.dataset.fa) return fmFileAct(b.dataset.fa, t.fm, b); // save, fit, send: files.js's
      if (b.dataset.mode) return fmMode(t.fm, b.dataset.mode); // Markdown: Preview / Split / Source; CSV: Table / Source
    }
    // Alt+] and Alt+[ go to the next and previous tab (Ctrl+Tab too where the browser lets a page have it), from
    // anywhere while the panel shows: in it, on the page around it, or in the chat box (where a Mac's Option+] and
    // Option+[ quotes are not typed then); never in another field or a dialog. On a tab, the arrows, Home, End and
    // Delete, as in any tab list. The artefact's page is a frame whose keys never reach us: its review layer
    // (review.js) passes those two on as {cpSideTab: 1 | -1}, which can only move to the next or previous tab, and
    // only while the frame holds the focus (as a real key in it implies): the page's own scripts can post it too,
    // and must never take the focus from the chat box or anywhere else.
    document.addEventListener('keydown', (e) => {
      const t = e.target;
      if (!el || el.hidden || !el.contains(t) && ($('dialog[open]') || typingIn(t) && t.id !== 'dr-text')) return;
      onKey(e);
    }, true); // ahead of the viewers' and the editor's own keys
    addEventListener('message', (e) => {
      const d = e.data?.cpSideTab, f = el && !el.hidden && $('.st-art .as-f', el), set = sets.get(shown);
      if (!f || e.source !== f.contentWindow || document.activeElement !== f || (d !== 1 && d !== -1) || !set?.tabs.length || active()?.kind !== 'art') return;
      go(stStep(set, d), true);
    });
    function onKey(e) {
      const set = sets.get(shown);
      if (!set?.tabs.length) return;
      const onTab = !!e.target.closest?.('.st-tab');
      const d = (e.ctrlKey && e.key === 'Tab') ? (e.shiftKey ? -1 : 1)
        : e.altKey && !e.ctrlKey && !e.metaKey && (e.code === 'BracketRight' || e.code === 'BracketLeft') ? (e.code === 'BracketRight' ? 1 : -1)
          : onTab && (e.key === 'ArrowRight' || e.key === 'ArrowLeft') ? (e.key === 'ArrowRight' ? 1 : -1) : 0;
      const to = d ? stStep(set, d) : onTab && e.key === 'Home' ? set.tabs[0].path : onTab && e.key === 'End' ? set.tabs.at(-1).path : '';
      if (to) { e.preventDefault(); e.stopPropagation(); return go(to, el.contains(e.target)); } // the chat box keeps its focus
      if (onTab && e.key === 'Delete') { e.preventDefault(); close(tabAt(e.target)); }
    }
    // the drag handle on the panel's left edge, as the artefact panel's (artside.js asGrip): past the edges it goes
    // full screen or tucks away; the width is kept (store 'artW') for both panels
    function grip(g) {
      const size = (w, mode) => {
        body.classList.toggle('st-max', mode === 'max');
        body.classList.toggle('st-min', mode === 'min');
        if (w) document.documentElement.style.setProperty('--art-w', w);
      };
      const done = () => { if (active()) strip(sets.get(shown), active()); };
      g.addEventListener('dblclick', () => { store.set('artW', ''); document.documentElement.style.removeProperty('--art-w'); size('', ''); done(); });
      g.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        g.setPointerCapture(e.pointerId);
        body.classList.add('art-drag'); // a frame under the pointer would eat the moves (app.css, html.css)
        const move = (ev) => {
          const w = innerWidth - ev.clientX;
          size(w > innerWidth - 120 || w < 200 ? '' : Math.round(w) + 'px', w > innerWidth - 120 ? 'max' : w < 200 ? 'min' : '');
        };
        const up = () => {
          g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up);
          body.classList.remove('art-drag');
          const v = document.documentElement.style.getPropertyValue('--art-w');
          if (v && !body.classList.contains('st-min') && !body.classList.contains('st-max')) store.set('artW', v);
          done();
        };
        g.addEventListener('pointermove', move); g.addEventListener('pointerup', up); g.addEventListener('pointercancel', up);
      });
    }

    // the chat on screen: its tabs come up (from localStorage after a reload), the last chat's hide and stay alive;
    // the live artefact's scroll is noted, for when it has to be reloaded; unsaved edits mark their tabs
    setInterval(() => {
      const key = EMBED ? '' : D.key || '';
      if (key !== shown) { shown = key; if (key) setOf(key); draw(); }
      if (live && AS.path === live.path) live.y = AS.y;
      if (!el || el.hidden) return;
      for (const w of el.querySelectorAll('.st-tw')) { const t = tabAt(w); if (t) w.classList.toggle('dirty', dirty(t)); }
    }, 250);

    window.SIDETABS = {
      // artSide's hook (artside.js): a pane chat's page as a tab; true when taken. J.A.R.V.I.S's goes the old way, and
      // gets artside.js's panel back if it is in here.
      art(path, title, ctx) {
        if (inside) return false;
        if (ctx?.kind !== 'pane' || EMBED || !ctx.key || ctx.key !== D.key) {
          const as = $('#art-side');
          if (as && el?.contains(as)) { body.append(as); live = null; }
          return false;
        }
        if (window.cpHome && /^~(\/|$)/.test(path)) path = window.cpHome + path.slice(1); // one tab, however it is spelt
        open(ctx.key, { kind: 'art', path, title: title || path.split('/').pop() });
        return true;
      },
      // cpOpenFile's hook (viewer.js): any other file of a pane chat, in the code editor (code) or the Files viewers
      file(path, { line, ctx, code } = {}) {
        if (EMBED || !D.key) return false;
        open(D.key, { kind: code ? 'code' : 'file', path, title: path.split('/').pop(), line, ctx });
        return true;
      },
      // a live element as a tab (the replay card's large view): {open, close(), remove()} like the dialog it replaces,
      // remove() taking the tab down; done() is called when the tab is closed here, to take the element back. null:
      // no pane chat on screen.
      hold(node, { id, title, icon, done }) {
        if (EMBED || !D.key) return null;
        const t = open(D.key, { kind: 'node', path: 'replay:' + id, title: title || 'Large view', icon, node, done });
        return { open: false, close() {}, remove: () => drop(t) };
      },
    };
  }
}
