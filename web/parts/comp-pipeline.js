// cp:pipeline (DESIGN.md 2.10, docs/pipeline.md): a live view of a ship from feature branch through stage to main.
// The block names a spec file that the agent keeps rewriting (src), or carries its stages inline; the panel
// resolves the GitHub stages (GET or POST /api/pipeline) and this part draws them: a row per stage on one shared
// time axis, opening into each workflow run, its jobs and their steps. It polls every 5 s while the ship is live,
// every 60 s for 10 minutes after it ends (late notes), then stops; a tick is skipped while the card is off the
// page or the tab is hidden. Registered through window.CPC_PARTS, with or without the registry on the page.
'use strict';
{
  const FAST = 5000, SLOW = 60000, TAIL = 600000;
  const ORB = { wait: 'idle', run: 'working', done: 'done', fail: 'error', skip: 'stopped' };
  const WORD = { wait: 'Waiting', run: 'Running', done: 'Done', fail: 'Failed', skip: 'Skipped' };
  const ICON = { wait: 'clock-circle', done: 'check-circle-f', fail: 'x-circle-f', skip: 'slash-square' };
  const svg = (n) => (typeof ic === 'function' ? ic(n) : '');
  const ms = (s) => (s ? Date.parse(s) : NaN);
  const two = (n) => String(n).padStart(2, '0');

  // dur: a duration as 12s, 4m 03s, 1h 02m or 4d 06h
  function dur(d) {
    const s = Math.max(0, Math.round(d / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60);
    return s < 60 ? s + 's' : m < 60 ? m + 'm ' + two(s % 60) + 's' : h < 24 ? h + 'h ' + two(m % 60) + 'm' : Math.floor(h / 24) + 'd ' + two(h % 24) + 'h';
  }
  // hms: a local time of day, 24-hour; clock: the same with the date in front when it is not today (date: always)
  const hms = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  function clock(t, date) {
    const d = new Date(t);
    return (date || d.toDateString() !== new Date().toDateString() ? d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' : '') + hms(t);
  }
  const stateIcon = (k) => (k === 'run' ? '<i class="pl-spin" aria-hidden="true"></i>' : svg(ICON[k] || ICON.wait));
  const abs = (p, ctx) => (window.CPC?.abs ? window.CPC.abs(p, ctx) : p);

  // rows flattens the card into the rows on screen: stages, and under an open one its runs, jobs and steps. A row
  // opens when the owner opened it, or by itself when a failed step is below it and the owner has not closed it.
  // A row's id carries its parents' ids, since two stages can show the same run (two commits' listings).
  function rows(card, st) {
    const out = [];
    const open = (id, auto) => st.open.has(id) || (auto && !st.shut.has(id));
    const failedJob = (j) => j.steps.some((s) => s.state === 'fail');
    const failedRun = (r) => r.jobs.some(failedJob);
    for (const s of card.stages) {
      const sid = 's:' + s.id, sOpen = s.runs.length > 0 && open(sid, s.runs.some(failedRun));
      out.push({ id: sid, depth: 0, kids: s.runs.length > 0, open: sOpen, state: s.state, label: s.label, sub: s.note, url: s.url,
        start: ms(s.startedAt), end: ms(s.endedAt), err: s.error });
      if (!sOpen) continue;
      for (const r of s.runs) {
        const rid = sid + '/r:' + r.id, rOpen = r.jobs.length > 0 && open(rid, failedRun(r));
        out.push({ id: rid, depth: 1, kids: r.jobs.length > 0, open: rOpen, state: r.state, label: r.name || r.workflow,
          sub: [r.workflow, r.event].filter(Boolean).join(' · '), url: r.url, start: ms(r.startedAt), end: ms(r.endedAt) });
        if (!rOpen) continue;
        for (const j of r.jobs) {
          const jid = rid + '/j:' + j.id, jOpen = j.steps.length > 0 && open(jid, failedJob(j));
          out.push({ id: jid, depth: 2, kids: j.steps.length > 0, open: jOpen, state: j.state, label: j.name, sub: j.runner,
            url: j.url, start: ms(j.startedAt), end: ms(j.endedAt) });
          if (jOpen) for (const p of j.steps) out.push({ depth: 3, state: p.state, label: p.name, start: ms(p.startedAt), end: ms(p.endedAt), nobar: true });
        }
      }
    }
    return out;
  }

  // rowHTML draws one row: state, label, a link icon when it has a page (on GitHub), start, duration and its bar
  // on the axis [t0, t1]. The whole row opens on a click; for the keyboard and screen readers the toggle is the
  // caret, state and label (.pl-tg), with the link beside it rather than inside a button.
  // A running row's duration carries its start, so the ticker can count it up.
  function rowHTML(r, t0, t1, now) {
    const busy = r.state === 'run' || (r.state === 'wait' && r.start);
    const end = r.end || (busy ? now : NaN);
    const go = r.url && /^https:\/\//.test(r.url)
      ? `<a class="pl-go" href="${esc(r.url)}" target="_blank" rel="noopener" title="Open in a new tab" aria-label="Open ${esc(r.label)} in a new tab">${svg('arrow-up-right')}</a>` : '';
    let bar = '';
    if (!r.nobar && r.start && end >= r.start && t1 > t0) {
      const l = ((r.start - t0) / (t1 - t0)) * 100, w = ((end - r.start) / (t1 - t0)) * 100;
      bar = `<i style="left:${l.toFixed(2)}%;width:${Math.max(w, 0.4).toFixed(2)}%"></i>`;
    }
    const tick = busy && !r.end && r.start ? ` data-pl-since="${r.start}"` : '';
    const tg = r.kids ? ` role="button" tabindex="0" aria-expanded="${r.open}"` : '';
    return `<div class="pl-row pl-d${r.depth} pl-${esc(r.state)}${r.kids ? ' pl-kids' : ''}${r.open ? ' pl-open' : ''}"${r.id ? ` data-pl-row="${esc(r.id)}"` : ''}>` +
      `<span class="pl-lab"><span class="pl-tg"${tg}><span class="pl-car">${r.kids ? svg('angle-right') : ''}</span><span class="pl-st" title="${WORD[r.state] || ''}">${stateIcon(r.state)}</span>` +
      `<span class="pl-name">${esc(r.label)}</span></span>${go}${r.sub ? `<span class="pl-sub">${esc(r.sub)}</span>` : ''}</span>` +
      `<span class="pl-t"${r.start ? ` title="${esc(clock(r.start, true))}"` : ''}>${r.start ? esc(hms(r.start)) : ''}</span>` +
      `<span class="pl-du"${tick}>${r.start && end >= r.start ? dur(end - r.start) : ''}</span>` +
      `<span class="pl-bar">${bar}</span></div>` +
      (r.err ? `<div class="pl-err pl-d${r.depth}">${esc(r.err)}</div>` : '');
  }

  // overall: the card's own state: failed, running (live), done, or waiting when nothing has started
  function overall(card) {
    const ks = card.stages.map((s) => s.state);
    if (ks.includes('fail')) return 'fail';
    if (card.live) return ks.some((k) => k === 'run' || k === 'done') ? 'run' : 'wait';
    return ks.includes('done') ? 'done' : 'skip';
  }

  function draw(el) {
    const st = el.__pl, card = st.card;
    const warn = el.querySelector('.pl-warn');
    warn.textContent = st.err || card?.error || '';
    warn.hidden = !warn.textContent;
    if (!card) return;
    const now = Date.now(), k = overall(card);
    if (st.orb !== k) {
      st.orb = k;
      el.querySelector('.pl-orb').innerHTML = typeof orbHTML === 'function' ? orbHTML(ORB[k], 20, WORD[k]) : stateIcon(k);
    }
    el.querySelector('.pl-title').textContent = card.title || 'Deploy pipeline';
    const list = rows(card, st);
    // one time axis for every row: from the first start to the last end (now while live)
    let t0 = Infinity, t1 = -Infinity;
    const each = (s) => { for (const r of s.runs) for (const j of r.jobs) { t0 = Math.min(t0, ms(j.startedAt) || Infinity); t1 = Math.max(t1, ms(j.endedAt) || -Infinity); } };
    for (const s of card.stages) {
      t0 = Math.min(t0, ms(s.startedAt) || Infinity);
      t1 = Math.max(t1, ms(s.endedAt) || -Infinity, ms(s.startedAt) || -Infinity);
      each(s);
    }
    if (card.live) t1 = Math.max(t1, now);
    const started = Number.isFinite(t0);
    el.querySelector('.pl-meta').innerHTML = (WORD[k] + (started ? ` · started ${esc(clock(t0))} · ` +
      `<span${card.live ? ` data-pl-since="${t0}"` : ''}>${dur(t1 - t0)}</span>` : ' · nothing has started yet'));
    const axis = started ? `<b>${esc(hms(t0))}</b><b>${card.live ? 'now' : esc(hms(t1))}</b>` : '';
    const html = `<div class="pl-row pl-axis"><span>Stage</span><span class="pl-t">Start</span><span class="pl-du">Took</span><span class="pl-bar">${axis}</span></div>` +
      list.map((r) => rowHTML(r, t0, t1, now)).join('');
    // an unchanged card (a finished ship's slow polls) keeps its rows, so hover, a selection and the focus stay
    if (html !== st.html) {
      st.html = html;
      const a = document.activeElement, fr = el.contains(a) && a.closest('[data-pl-row]');
      const focus = fr && { id: fr.dataset.plRow, link: a.matches('a') };
      el.querySelector('.pl-b').innerHTML = html;
      // put the focus back on the same row or link, without scrolling: the owner may be reading elsewhere in the chat
      if (focus && !el.contains(document.activeElement)) {
        const row = el.querySelector(`[data-pl-row="${CSS.escape(focus.id)}"]`);
        row?.querySelector(focus.link ? 'a' : '.pl-tg')?.focus({ preventScroll: true });
      }
    }
    // count the running durations up every second, only while something runs
    if (card.live && !st.tick) st.tick = setInterval(() => { if (el.isConnected && !document.hidden) tickNow(el); }, 1000);
    if (!card.live && st.tick) { clearInterval(st.tick); st.tick = 0; }
  }

  function tickNow(el) {
    const now = Date.now();
    for (const s of el.querySelectorAll('[data-pl-since]')) s.textContent = dur(now - Number(s.dataset.plSince));
  }

  // next: the wait before the next poll, or 0 to stop. Live: 5 s. Ended: 60 s for 10 min. No card yet (the file
  // is not written, which the panel answers as a waiting card, or is broken): 5 s for 10 min, since the agent is
  // about to write it.
  function next(st) {
    if (st.card?.live) { st.quiet = 0; return FAST; }
    st.quiet ||= Date.now();
    return Date.now() - st.quiet < TAIL ? (st.card ? SLOW : FAST) : 0;
  }

  async function poll(el, data, ctx) {
    const st = el.__pl;
    st.timer = 0;
    if (el.isConnected && !document.hidden) {
      try {
        const res = data.src
          ? await fetch('/api/pipeline?path=' + encodeURIComponent(abs(data.src, ctx)), { credentials: 'same-origin' })
          : await fetch('/api/pipeline', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: data.title, stages: data.stages }) });
        const j = await res.json().catch(() => ({}));
        if (res.ok && !j.waiting) [st.card, st.err] = [j, ''];
        else st.err = res.ok ? 'Waiting for the spec file ' + data.src : j.error || 'The panel answered ' + res.status;
      } catch {
        st.err = 'The panel did not answer';
      }
      if (st.gone) return;
      draw(el);
    }
    const wait = next(st);
    if (wait && !st.gone) st.timer = setTimeout(() => poll(el, data, ctx), wait);
  }

  function toggle(el, row) {
    const st = el.__pl, id = row.dataset.plRow;
    if (row.classList.contains('pl-open')) { st.open.delete(id); st.shut.add(id); } else { st.open.add(id); st.shut.delete(id); }
    draw(el);
  }

  (window.CPC_PARTS ||= []).push(['pipeline', {
    mount(el, data, ctx) {
      el.__pl = { card: null, err: '', open: new Set(), shut: new Set(), timer: 0, tick: 0, quiet: 0, orb: '', html: '', gone: false };
      el.innerHTML = '<div class="pl"><div class="pl-h"><span class="pl-orb"></span><div class="pl-ht"><div class="pl-title"></div>' +
        '<div class="pl-meta">Reading the pipeline…</div></div></div><div class="pl-warn" hidden></div><div class="pl-b"></div></div>';
      el.querySelector('.pl-title').textContent = data.title || 'Deploy pipeline';
      // a row with children opens on a click anywhere on it, or Enter or Space on its toggle; its link icon keeps the
      // browser's own behaviour
      el.addEventListener('click', (e) => {
        const row = e.target.closest('.pl-kids');
        if (row && !e.target.closest('a') && el.contains(row)) toggle(el, row);
      });
      el.addEventListener('keydown', (e) => {
        const row = e.target.closest?.('.pl-tg[role=button]') && e.target.closest('.pl-kids');
        if (row && el.contains(row) && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(el, row); }
      });
      poll(el, data, ctx);
    },
    unmount(el) {
      const st = el.__pl;
      if (!st) return;
      st.gone = true;
      clearTimeout(st.timer);
      clearInterval(st.tick);
    },
  }]);
}
