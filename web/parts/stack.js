'use strict';
// stack.js: the local Docker stack behind the open chat's checkout (docker.go). A chip after the chat header's state
// pill says whether there is one (an orb, its compose project and "2/3 up"), none ("no stack") or whether Docker could
// not be asked ("docker off", the reason on hover). With a stack, the chip opens a sheet above the chat: each
// container's image, state and health, uptime, CPU, memory, ports and restarts, and a container's logs (tail, follow,
// filter, copy).
// It only reads: the panel never starts or stops a container.
// It needs no hook in app.js: it reads the drawer's pane from app.js's D once a second and watches #drawer's hidden
// attribute, so the chip appears the moment a chat opens and every poll stops when it closes.
{
  const CHIP_EVERY = 5, OPEN_EVERY = 3, FOLLOW_EVERY = 2, KEEP = 2000; // seconds between reads; log lines kept
  const ST = { key: '', session: '', pane: -1, data: null, at: 0, busy: false, seq: 0, open: false, openFor: '', logs: null };
  const drawer = $('#drawer');

  const chip = Object.assign(document.createElement('button'), { type: 'button', id: 'dr-stack', className: 'stk-chip', hidden: true });
  const sheet = Object.assign(document.createElement('section'), { id: 'dr-stack-sheet', className: 'stk-sheet', hidden: true });
  sheet.setAttribute('aria-label', 'Local Docker stack');
  sheet.innerHTML = '<div class="stk-in"><header class="stk-sum"><span class="stk-id"></span><span class="stk-fig"></span>' +
    `<button type="button" class="icon-btn ghost stk-x" data-stk-hide aria-label="Hide the stack" title="Hide the stack">${ic('angle-up')}</button></header>` +
    '<div class="stk-tw"><table class="stk-t"><thead><tr><th>Service</th><th>Image</th><th>State</th><th>Uptime</th><th class="num">CPU</th><th class="num">Memory</th><th>Ports</th><th class="num">Restarts</th></tr></thead><tbody></tbody></table></div>' +
    '<div class="stk-logs" hidden></div></div>';
  $('#dr-pill').after(chip);
  $('#dr-body').before(sheet);
  const sumId = $('.stk-id', sheet), sumFig = $('.stk-fig', sheet), tw = $('.stk-tw', sheet), tb = $('tbody', tw), logsEl = $('.stk-logs', sheet);

  // put sets an element's HTML only when it changed. A poll then leaves a focused row or link, a text selection and a
  // drawing orb alone: the uptime moves at every poll, so rewriting the whole sheet would reset all three every 3 s.
  const put = (el, html) => { if (el.dataset.sig !== html) { el.innerHTML = html; el.dataset.sig = html; } };

  // an orb from orbs.js (it draws every canvas.orbc it finds), labelled in our words rather than the orb state's
  const orb = (o, label) => `<canvas class="orbc o13" data-o="${o}" role="img" aria-label="${esc(label)}" title="${esc(label)}"></canvas>`;
  const rowOrb = (c) => (c.health === 'unhealthy' ? 'error' : c.state === 'running' ? (c.health === 'starting' ? 'input' : 'done')
    : c.state === 'restarting' ? 'slow' : c.state === 'paused' ? 'idle' : 'stopped');
  const openKey = (root) => 'stack.open:' + root;

  // reset: the drawer shows another pane (or none): forget the last one's stack, its sheet and its logs
  const reset = (key) => {
    Object.assign(ST, { key, session: D.session, pane: D.pane, data: null, at: 0, busy: false, seq: ST.seq + 1, open: false, openFor: '' });
    closeLogs();
    render();
  };

  // load reads the pane's stack; an answer for a pane the drawer has since left (or an older read) is dropped
  const load = async () => {
    const seq = ++ST.seq;
    Object.assign(ST, { busy: true, at: now() });
    const r = await api(`/api/pane/docker?session=${encodeURIComponent(ST.session)}&pane=${ST.pane}`).catch(() => null);
    if (seq !== ST.seq) return;
    ST.busy = false;
    if (!r) return; // the network: keep what is shown, try again at the next poll
    ST.data = r.status === 200 ? r : null; // 404: the panel hasn't sampled this pane yet; no chip rather than a wrong one
    // the saved open state applies the first time this pane shows a stack for the root, also when the stack came up later
    if (ST.data?.found && ST.openFor !== ST.data.root) Object.assign(ST, { openFor: ST.data.root, open: store.get(openKey(ST.data.root)) === '1' });
    render();
  };

  const tick = () => {
    const key = !drawer.hidden && D.key ? D.key : '';
    if (key !== ST.key) reset(key);
    if (!key || document.hidden) return;
    if (!ST.busy && now() - ST.at >= (ST.open ? OPEN_EVERY : CHIP_EVERY)) load();
    const L = ST.logs;
    if (L?.follow && !L.busy && now() - L.at >= FOLLOW_EVERY) loadLogs();
  };
  setInterval(tick, 1000);
  new MutationObserver(tick).observe(drawer, { attributes: true, attributeFilter: ['hidden'] });

  // ---- the chip ----
  const render = () => {
    const d = ST.data;
    chip.hidden = !d;
    sheet.hidden = !(d?.found && ST.open);
    // the stack went down or its container was recreated under a new id: stop following a log nobody sees
    if (ST.logs && (sheet.hidden || !d.containers.some((c) => c.id === ST.logs.id))) closeLogs();
    if (!d) return;
    let cls, html, tip;
    if (d.err) [cls, html, tip] = ['off', 'docker off', 'Docker could not be reached: ' + d.err];
    else if (!d.found) [cls, html, tip] = ['none', 'no stack', `No Docker compose stack runs from ${tilde(d.root) || 'this folder'}`];
    else {
      const all = d.running === d.total;
      const word = all ? 'All running' : d.running ? 'Partly running' : 'Down';
      cls = 'up';
      // the name in its own span, so a long one is cut short and the counts always show
      html = orb(all ? 'done' : d.running ? 'input' : 'stopped', word) + `<span class="stk-n">${esc(d.project || 'stack')}</span> <span>· ${d.running}/${d.total} up</span>`;
      tip = `${d.project || 'stack'} · ${word.toLowerCase()} · ${ST.open ? 'hide' : 'show'} its containers`;
    }
    put(chip, html); // the orb keeps drawing undisturbed
    chip.className = 'stk-chip ' + cls;
    chip.title = tip;
    if (cls === 'up') { chip.setAttribute('aria-expanded', String(ST.open)); chip.removeAttribute('aria-disabled'); }
    else { chip.removeAttribute('aria-expanded'); chip.setAttribute('aria-disabled', 'true'); }
    if (!sheet.hidden) renderSheet(d);
  };

  const toggle = (open) => {
    ST.open = open;
    if (ST.data?.root) store.set(openKey(ST.data.root), open ? '1' : '0');
    if (!open) closeLogs();
    render();
    if (open) { ST.at = 0; tick(); } // fresh figures at once, then every 3 s
  };
  chip.addEventListener('click', () => { if (ST.data?.found) toggle(!ST.open); });

  // ---- the sheet: a summary and one row per container ----
  const uptime = (c) => (c.state === 'running' && Date.parse(c.startedAt) > 0 ? fmtDur(now() - Date.parse(c.startedAt) / 1000) : c.status || c.state);
  const ports = (c) => (c.ports || []).map((p) => (p.public
    ? `<a href="http://localhost:${p.public}" target="_blank" rel="noopener" data-stk-port="${p.public}" title="Open in the panel's Browser (⌘-click: a new tab)">localhost:${p.public}</a><span class="stk-faint">→${p.private}</span>`
    : `<span class="stk-faint">${p.private}/${esc(p.type)}</span>`)).join(' ') || '<span class="stk-faint">–</span>';

  // a row's cells as [class, html]; renderSheet patches them one by one, so an unchanged cell (a port link, the
  // service's orb) stays the same element
  const cells = (c) => {
    const run = c.state === 'running', state = c.state + (c.health ? ' · ' + c.health : '');
    return [
      ['', `<span class="stk-svc">${orb(rowOrb(c), state)}${esc(c.service || c.name)}</span>`],
      ['stk-img', `<span title="${esc(c.image)}">${esc(c.image)}</span>`],
      ['stk-st stk-' + rowOrb(c), esc(state)],
      ['stk-up', `<span title="${esc(c.status)}">${esc(uptime(c))}</span>`], // a fixed width: a stop's long status doesn't shift the table
      ['num', run ? fmtPct(c.cpu) : '–'],
      ['num', run ? `<span title="of ${fmtB(c.memLimit)}">${fmtB(c.memUsage)}</span>` : '–'],
      ['', ports(c)],
      ['num' + (c.restarts ? ' stk-warn' : ''), String(c.restarts)],
    ];
  };

  function renderSheet(d) {
    const s = getSelection();
    if (!s.isCollapsed && s.containsNode(tw, true)) return; // someone is selecting a port or a name: the next poll catches up
    put(sumId, `<b>${esc(d.project || 'stack')}</b><span class="stk-root" title="${esc(d.root)}">${esc(tilde(d.root))}</span>`);
    put(sumFig, `<span>${d.running}/${d.total} running</span><span>CPU ${fmtPct(d.cpu)}</span><span>Memory ${fmtB(d.mem)}</span>`);
    if ($$('tr', tb).map((r) => r.dataset.stkId).join() !== d.containers.map((c) => c.id).join()) { // a container came or went
      tb.innerHTML = d.containers.map((c) => `<tr data-stk-id="${esc(c.id)}" tabindex="0" title="${esc(c.name)} · ${esc(c.image)} · logs">${'<td></td>'.repeat(8)}</tr>`).join('');
      mark(ST.logs?.id);
    }
    tw.classList.toggle('stk-norestart', !d.containers.some((c) => c.restarts)); // a phone hides an all-zero Restarts column
    const rows = $$('tr', tb);
    d.containers.forEach((c, i) => cells(c).forEach(([cls, html], j) => {
      const td = rows[i].cells[j];
      if (td.className !== cls) td.className = cls;
      put(td, html);
    }));
  }

  // mark flags the row whose logs are open
  const mark = (id) => { for (const r of $$('tr', tb)) if (r.dataset.stkId === id) r.setAttribute('aria-current', 'true'); else r.removeAttribute('aria-current'); };

  // openPort: the panel's Browser runs on this machine, where localhost is the stack (a new tab would ask the laptop's
  // own localhost). Right after the panel starts, the Browser drops a new tab asked for while Chromium starts, and a
  // state sent before the new tab is listed selects another tab. So wait until Chromium is up (BR.starting stays true
  // until a state says so), then select the created tab again once it is listed. Without the Browser, or when it
  // already failed to start, a new tab (still inside the click, so no popup blocker stops it).
  const openPort = (port) => {
    const url = 'http://localhost:' + port;
    if (typeof brOpen !== 'function' || typeof BR === 'undefined' || BR.error) return window.open(url, '_blank', 'noopener');
    setView('browser');
    // a cold start can take a minute: the panel waits up to 30 s on each of Chromium's first answers. A start error
    // (BR.error) ends the wait at once; the cap only covers a Browser that never answers at all
    const t0 = Date.now(), late = () => Date.now() - t0 > 120000;
    // by now a new tab would be blocked as a popup: say what happened instead of leaving the Browser empty
    const fail = () => toast(`localhost:${port} is not open: the Browser ${BR.error ? "didn't start" : 'is still not up'}. ⌘- or Ctrl-click the port for a new tab.`, true);
    const go = () => {
      const ws = BR.ws;
      if (BR.error) return fail();
      if (ws?.readyState !== 1 || BR.starting) return late() ? fail() : setTimeout(go, 150);
      const created = (e) => {
        const m = typeof e.data === 'string' ? JSON.parse(e.data) : null;
        if (m?.t !== 'created') return;
        ws.removeEventListener('message', created);
        const pick = () => {
          if (!brTabOf(m.tab)) return late() || setTimeout(pick, 150);
          if (BR.tab !== m.tab) { BR.tab = m.tab; BR.mode = 'windows'; brSave(); brRender(); brWatch(); } // as browser.js does on 'created'
        };
        pick();
      };
      ws.addEventListener('message', created);
      setTimeout(() => ws.removeEventListener('message', created), 15000);
      brOpen(url, true);
    };
    go();
  };

  sheet.addEventListener('click', (e) => {
    const port = e.target.closest('[data-stk-port]');
    if (port) { if (!e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); openPort(port.dataset.stkPort); } return; }
    if (e.target.closest('[data-stk-hide]')) return toggle(false);
    if (e.target.closest('[data-stk-follow]')) return setFollow(!ST.logs.follow);
    if (e.target.closest('[data-stk-copy]')) return copyLogs();
    if (e.target.closest('[data-stk-close]')) return closeLogs();
    const row = e.target.closest('tr[data-stk-id]');
    if (row) openLogs(row.dataset.stkId);
  });
  sheet.addEventListener('keydown', (e) => {
    const row = e.target.closest('tr[data-stk-id]');
    if (row && !e.target.closest('a') && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openLogs(row.dataset.stkId); } // a port link keeps its own Enter
    if (e.key !== 'Escape') return;
    e.stopPropagation(); // Escape here folds the sheet a step at a time instead of closing the whole chat
    const q = $('.stk-q', logsEl);
    if (q && q.value && e.target === q) { q.value = ''; ST.logs.q = ''; paintLogs(); } else if (ST.logs) closeLogs(); else toggle(false);
  });

  // ---- a container's logs ----
  function openLogs(id) {
    if (ST.logs?.id === id) return closeLogs();
    const c = ST.data?.containers.find((x) => x.id === id);
    if (!c) return;
    ST.logs = { id, lines: [], until: '', follow: true, busy: false, at: 0, q: '', err: '', got: false };
    logsEl.innerHTML = `<div class="stk-lh"><b>${esc(c.service || c.name)}</b><span class="stk-faint">logs</span>` +
      '<input class="stk-q" type="search" placeholder="Filter" aria-label="Filter the log" autocomplete="off" spellcheck="false">' +
      '<button type="button" class="hbtn stk-b" data-stk-follow aria-pressed="true" title="Follow: read new lines every 2 s">Follow</button>' +
      `<button type="button" class="hbtn stk-b" data-stk-copy title="Copy the lines shown">${ic('copy')}</button>` +
      `<button type="button" class="icon-btn ghost stk-b" data-stk-close aria-label="Close the logs" title="Close the logs">${ic('xmark')}</button></div>` +
      '<div class="stk-lb" role="log" aria-live="off"></div>';
    $('.stk-q', logsEl).addEventListener('input', (e) => { ST.logs.q = e.target.value; paintLogs(); });
    logsEl.hidden = false;
    mark(id);
    paintLogs();
    loadLogs();
  }

  function closeLogs() {
    ST.logs = null;
    logsEl.hidden = true;
    logsEl.textContent = '';
    mark('');
  }

  function setFollow(on) {
    ST.logs.follow = on;
    $('[data-stk-follow]', logsEl).setAttribute('aria-pressed', String(on));
    if (on) { ST.logs.at = 0; tick(); }
  }

  // loadLogs reads the last 200 lines, then (following) only what came after the last one read
  async function loadLogs() {
    const L = ST.logs;
    if (!L) return;
    Object.assign(L, { busy: true, at: now() });
    const q = new URLSearchParams({ id: L.id, tail: '200' });
    if (L.until) q.set('since', L.until);
    const r = await api('/api/docker/logs?' + q).catch(() => null);
    if (ST.logs !== L) return;
    L.busy = false;
    if (r?.status === 404) { closeLogs(); ST.at = 0; return; } // the container is gone: stop asking, re-read the stack now
    if (!r || r.status !== 200) { L.err = r?.error || 'The logs could not be read'; return paintLogs(); }
    const fresh = !L.got || L.err || r.lines?.length;
    Object.assign(L, { err: '', got: true, until: r.until || L.until });
    if (r.lines?.length) { L.lines.push(...r.lines); if (L.lines.length > KEEP) L.lines.splice(0, L.lines.length - KEEP); }
    if (fresh) paintLogs();
  }

  const shown = (L) => { const q = L.q.toLowerCase(); return q ? L.lines.filter((l) => l.text.toLowerCase().includes(q)) : L.lines; };
  const hms = (t) => { const d = new Date(t); return isNaN(d) ? '' : d.toLocaleTimeString([], { hour12: false }); };

  function paintLogs() {
    const L = ST.logs, box = $('.stk-lb', logsEl);
    if (!L || !box) return;
    const end = box.scrollHeight - box.scrollTop - box.clientHeight < 40; // at the end: stay there as lines arrive
    const lines = shown(L);
    box.innerHTML = L.err ? `<div class="stk-lempty stk-warn">${esc(L.err)}</div>`
      : !L.got ? '<div class="stk-lempty">Reading the log…</div>'
      : !lines.length ? `<div class="stk-lempty">${L.lines.length ? 'No line matches the filter' : 'Nothing in the log yet'}</div>`
      : lines.map((l) => `<div class="stk-ln${l.stream === 'err' ? ' stk-err' : ''}"><time title="${esc(l.t)}">${esc(hms(l.t))}</time>${esc(l.text)}</div>`).join('');
    if (end) box.scrollTop = box.scrollHeight;
  }

  function copyLogs() {
    const lines = shown(ST.logs);
    navigator.clipboard.writeText(lines.map((l) => `${l.t} ${l.stream === 'err' ? '[stderr] ' : ''}${l.text}`).join('\n'))
      .then(() => toast(`Copied ${lines.length} line${lines.length === 1 ? '' : 's'}`), () => toast('Could not copy', true));
  }
}
