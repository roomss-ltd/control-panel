'use strict';
// ci.js: the CI page (ci.go). viewCI(c) turns the CI view from /api/stream into the page, top to bottom: the AWS
// accounts and their runner hosts; the runner fleets, each busy runner with its job and step progress; the jobs
// waiting for a runner; the last jobs that finished; totals by period and by workflow; and, in small print, how much
// of its GitHub budget the page used this hour. app.js's VIEWS calls it at draw time, so it can live here.
{
  const RESULT = { Succeeded: 'ok', Failed: 'bad', Canceled: 'warn' };
  const SSM = { Online: 'ok', ConnectionLost: 'bad', Inactive: 'warn' };
  const HOST = { running: 'ok', pending: 'busy', stopping: 'warn', stopped: '', 'shutting-down': 'warn', terminated: 'bad' };
  const EXAMPLE = `{
  "repos": ["example-org/app", "example-org/infra"],
  "fleets": [{"label": "Stage host", "match": "^aws-ec2-"},
             {"label": "Production · build", "match": "^aws-production-build-"}],
  "aws": [{"label": "Stage", "profile": "example-stage", "region": "us-east-2",
           "filters": [{"Name": "tag:Purpose", "Values": ["github-runner"]}]}],
  "notify": {"actors": ["example-user"]}
}`;

  // a GitHub page of the repo a job ran in; repo and ids come from the settings and GitHub's numbers
  const gh = (m, path) => `https://github.com/${m.repo}/${path}`;
  const link = (href, html, cls = '') => `<a class="${cls}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${html}</a>`;
  const repoShort = (repo) => esc(String(repo || '').split('/').pop());
  // where a job ran from: its pull request (linked) or its branch
  const where = (m) => {
    if (!m) return '';
    if (m.pr) return link(gh(m, 'pull/' + m.pr), '#' + m.pr, 'ci-pr') + (m.base ? `<span class="faint"> → ${esc(m.base)}</span>` : '');
    return m.branch ? `<span class="mono">${esc(m.branch)}</span>` : '';
  };
  const jobLink = (m, id, name) => (m?.runId ? link(gh(m, `actions/runs/${m.runId}` + (id ? `/job/${id}` : '')), esc(name)) : esc(name));
  const utc = (t) => new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  // ---- not set up ----
  function howTo(c) {
    const msg = c.config
      ? `Write the CI settings to <code>${esc(c.config)}</code>: the repos whose runners to show, the fleets to group them by name, the AWS accounts that host them, and whose failed runs raise a note. The page picks the file up within seconds; docs/ci.md says more.`
      : 'This panel runs with <code>-insecure-no-access</code>, so it does not read the default CI settings file (a test panel must not ask GitHub or AWS on the owner\'s behalf). Start it with <code>-ci-config &lt;file&gt;</code> to show one.';
    return `<div class="card ci-how"><div class="ci-how-h">${ic('info-circle')}<b>CI is not set up here</b></div><p class="muted">${msg}</p><pre class="mono">${esc(EXAMPLE)}</pre></div>`;
  }

  // ---- AWS ----
  function host(h) {
    const cpu = h.cpu == null ? '<span class="faint">no CPU data</span>' : `<span class="ci-cpu"><span class="num">${fmtPct(h.cpu)}</span>${bar(h.cpu, h.cpu >= 90 ? 'bad' : h.cpu >= 70 ? 'warn' : '')}</span>`;
    const exp = h.expired
      ? `<div class="ci-warn">${ic('alert-triangle')}ExpiresAt ${esc(utc(h.expires))} passed ${esc(ago(h.expires))}: the host is past the date it was meant to be gone by</div>`
      : h.expires ? `<div class="faint ci-exp">expires ${esc(utc(h.expires))}</div>` : '';
    return `<div class="ci-host">
      <div class="ci-host-n"><b title="${esc(h.name || h.id)}">${esc(h.name || h.id)}</b><span class="mono faint">${esc(h.id)} · ${esc(h.type)}</span></div>
      <span class="pill ${HOST[h.state] ?? ''}">${esc(h.state)}</span>
      <span class="pill ${SSM[h.ssm] || 'warn'}" title="The SSM agent's last ping">SSM ${esc(h.ssm || 'not registered')}</span>
      ${cpu}
      <span class="faint ci-up"${h.launched ? ` title="${esc('launched ' + utc(h.launched))}"` : ''}>${h.launched ? 'launched ' + esc(ago(h.launched)) : ''}</span>${exp}</div>`;
  }

  function account(a) {
    const id = a.account ? `<span class="mono">${esc(a.account)}</span> · ` : '';
    const hosts = (a.hosts || []).map(host).join('');
    const body = a.err && !hosts ? '' : hosts || (a.checkedAt ? '<div class="empty">No instance matches the filters.</div>' : '<div class="empty">Asking AWS…</div>');
    return `<div class="card ci-acct${a.err ? ' has-err' : ''}">
      <div class="ci-acct-h"><b>${ic('server')}${esc(a.label)}</b><span class="faint">${id}${esc(a.region)}</span><span class="spacer"></span>
        <span class="faint" title="aws CLI profile">${esc(a.profile)}${a.checkedAt ? ' · ' + esc(ago(a.checkedAt)) : ''}</span></div>
      ${a.err ? `<div class="ci-err">${ic('alert-triangle')}<span>${esc(a.err)}</span></div>` : ''}${body}</div>`;
  }

  // ---- runners ----
  function busyRow(r, st = '') {
    const m = r.meta, p = r.progress;
    const step = p?.steps?.find((s) => s.status === 'in_progress');
    const steps = (p?.steps || []).map((s) => `<div class="ci-stp"><span class="pill ${s.status === 'in_progress' ? 'busy' : s.conclusion === 'failure' ? 'bad' : s.conclusion === 'success' ? 'ok' : ''}">${esc((s.conclusion || s.status).replaceAll('_', ' '))}</span><span>${esc(s.name)}</span></div>`).join('');
    return `<div class="ci-run">
      <div class="ci-run-h"><b class="mono" title="${esc(r.name)}">${esc(r.name.slice(st.length))}</b><span class="faint">${repoShort(r.repo)}</span>
        <span class="ci-run-job">${m?.workflow ? `<span class="faint">${esc(m.workflow)} · </span>` : ''}${r.since ? jobLink(m, r.jobId, r.job) : shim(r.job)}</span>
        <span class="ci-run-w">${where(m)}</span><span class="num" title="${r.since ? esc('started ' + utc(r.since)) : ''}">${r.since ? fmtDur(now() - r.since) : ''}</span></div>
      ${p?.total ? `<div class="ci-run-p"><progress max="${p.total}" value="${p.completed}" aria-label="Steps finished"></progress>
        <span class="faint">${p.completed} / ${p.total} steps</span>${step ? `<span class="ci-now">${shim(step.name)}</span>` : ''}</div>` : ''}
      ${steps ? `<details data-ci-steps="${esc(r.repo + '/' + r.name)}"><summary class="faint">Steps</summary>${steps}</details>` : ''}</div>`;
  }

  // the stem a fleet's runner names share, up to a dash: said once in its header, left off its chips
  const stem = (names) => {
    let p = names.length > 1 ? names[0] : '';
    for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1);
    return p.slice(0, p.lastIndexOf('-') + 1);
  };

  function fleets(c) {
    const runners = c.runners || [];
    if (!runners.length) return `<div class="card empty">${c.ghAt ? 'GitHub lists no runners for these repos.' : 'Asking GitHub…'}</div>`;
    return '<div class="ci-fleets">' + (c.fleets || []).map((f) => {
      const mine = runners.filter((r) => r.fleet === f.label);
      const rest = mine.filter((r) => r.state !== 'busy'), st = stem(mine.map((r) => r.name));
      const said = (r) => (r.state === 'stale' ? 'GitHub last answered ' + ago(r.seen) : r.state);
      const chips = rest.map((r) => `<span class="ci-chip${r.state === 'offline' ? ' off' : r.state === 'stale' ? ' stale' : ''}" title="${esc(r.name + ' · ' + r.repo + ' · ' + said(r))}">${esc(r.name.slice(st.length))}</span>`).join('');
      // a repo GitHub has stopped answering for: its runners' last state is old news, so the page does not repeat it
      const seen = Math.min(...mine.filter((r) => r.state === 'stale').map((r) => r.seen));
      return `<div class="card ci-fleet">
        <div class="ci-fleet-h"><b>${esc(f.label)}</b><span class="pill ${f.busy ? 'busy' : ''}">${f.busy} busy</span><span class="muted">${f.idle} idle</span>${f.offline ? `<span class="bad">${f.offline} offline</span>` : ''}${f.stale ? `<span class="ci-stale">${f.stale} stale · GitHub last answered ${esc(ago(seen))}</span>` : ''}${st ? `<span class="spacer"></span><span class="mono faint">${esc(st)}…</span>` : ''}</div>
        ${mine.filter((r) => r.state === 'busy').map((r) => busyRow(r, st)).join('')}${chips ? `<div class="ci-chips">${chips}</div>` : ''}</div>`;
    }).join('') + '</div>';
  }

  // ---- queue ----
  function queue(c) {
    const q = c.queue || [];
    if (!q.length) return '<div class="card empty">No job is waiting for a runner.</div>';
    return '<div class="card flush"><div class="list">' + q.map((j) => `<div class="li">
      <div class="main"><div class="t">${jobLink(j.meta, j.id, j.job)}</div>
        <div class="d">${repoShort(j.meta?.repo)}${j.meta?.workflow ? ' · ' + esc(j.meta.workflow) : ''} ${where(j.meta)}</div></div>
      <div class="ci-labels">${(j.labels || []).map((l) => `<span class="ci-chip">${esc(l)}</span>`).join('')}</div>
      <div class="side"><b class="${now() - j.since > 600 ? 'ci-late' : ''}">${fmtDur(now() - j.since)}</b><div>waiting</div></div></div>`).join('') + '</div></div>';
  }

  // ---- recent ----
  let pick = ''; // the repo Recent shows ('': every repo)
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-ci-repo]');
    if (b) { pick = b.dataset.ciRepo; render(); }
  });

  // a chip per repo (with when its last job ended) that narrows Recent to it
  function picks(c) {
    const all = c.recent || [];
    const repos = [...new Set([...(c.runners || []).map((r) => r.repo), ...all.map((j) => j.meta?.repo)])].filter(Boolean);
    const chip = (repo, label) => `<button type="button" class="ci-pick${pick === repo ? ' on' : ''}" data-ci-repo="${esc(repo)}">${label}</button>`;
    return '<div class="ci-picks">' + chip('', 'All') + repos.map((r) => {
      const last = all.find((j) => j.meta?.repo === r);
      return chip(r, `${repoShort(r)}${last ? `<span class="faint"> · ${esc(ago(last.end))}</span>` : ''}`);
    }).join('') + '</div>';
  }

  function recent(c) {
    const jobs = (c.recent || []).filter((j) => !pick || j.meta?.repo === pick).slice(0, 30);
    if (!jobs.length) return `<div class="empty">${c.ghAt ? 'No finished jobs yet.' : 'Asking GitHub…'}</div>`;
    return '<div class="list ci-recent">' + jobs.map((j) => {
      const m = j.meta || {};
      return `<div class="li"><span class="pill ci-res ${RESULT[j.result] || ''}" title="${esc(j.result)}">${esc(j.result.toLowerCase())}</span>
        <div class="main"><div class="t">${m.workflow ? `<span class="muted">${esc(m.workflow)} · </span>` : ''}${jobLink(m, j.id, j.name)}</div>
          <div class="d">${repoShort(m.repo)} · ${where(m) || '–'}${j.runner ? ` · <span class="mono">${esc(j.runner)}</span>` : ''}${m.actor ? ' · ' + esc(m.actor) : ''}</div></div>
        <div class="side"><div class="num">${fmtDur(j.end - j.start)}</div><div>${esc(ago(j.end))}</div></div></div>`;
    }).join('') + '</div>';
  }

  // ---- totals ----
  // c.totalsFrom: while the panel is still fetching the week's finished runs (after a start), the time from which it
  // has them all. A window it does not cover yet is named "since <then>" instead of by its length.
  const since = (t) => 'since ' + new Date(t * 1000).toLocaleString([], now() - t < 86400 ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  function totals(c) {
    const t = (x) => x || { jobs: 0, failed: 0, minutes: 0, success: 0 };
    const day = t(c.day), week = t(c.week), all = t(c.all), from = c.totalsFrom || 0;
    const early = from > now() - 86400; // not even the day is in: the week's figures would only repeat the day's
    const d = early ? since(from) : '24 h', w = from ? `${since(from)} (filling in)` : 'in 7 d';
    const sub = (s) => (early ? 'filling in 24 h and 7 d' : s);
    return '<div class="grid">' +
      tile(`Jobs · ${d}`, day.jobs, sub(`${week.jobs} ${w} · ${all.jobs} kept`), '', '', 'layers') +
      tile(`Runner time · ${d}`, fmtDur(day.minutes * 60), sub(`${fmtDur(week.minutes * 60)} ${w}`), '', '', 'stopwatch') +
      tile(`Success · ${d}`, day.jobs ? fmtPct(day.success) : '–', sub(`${week.jobs ? fmtPct(week.success) : '–'} ${from ? w : 'over 7 d'}`), '', day.success < 90 && day.jobs ? 'warn' : 'ok', 'check-circle') +
      tile(`Failed · ${d}`, day.failed, sub(`${week.failed} ${w}`), '', day.failed ? 'bad' : '', 'x-circle') + '</div>';
  }

  function byWorkflow(c) {
    const rows = (c.byWorkflow || []).map((w) => `<div class="wf-h"><b>${esc(w.name)}</b><span class="muted">${plural(w.count, 'job')}</span><span class="spacer"></span><span class="${w.success < 90 ? 'warn' : 'okc'}">${fmtPct(w.success)} ok</span></div>` +
      (w.jobs || []).map((n) => `<div class="li"><div class="main"><div class="t">${esc(n.name)}</div><div class="d">avg ${fmtDur(n.avgSec)}</div></div>
        <div class="side"><div>${plural(n.count, 'run')}</div><div class="${n.success < 90 ? 'warn' : ''}">${fmtPct(n.success)} ok</div></div></div>`).join('')).join('');
    return rows || '<div class="empty">No jobs yet</div>';
  }

  window.viewCI = (c) => {
    if (!c.configured) return (c.err ? `<div class="card ci-err">${ic('alert-triangle')}<span>${esc(c.err)}</span></div>` : '') + howTo(c);
    const runners = c.runners || [];
    const count = (st) => runners.filter((r) => r.state === st).length;
    const busy = count('busy'), off = count('offline'), stale = count('stale');
    const accts = c.accounts || [];
    return (c.err ? `<div class="card ci-err">${ic('alert-triangle')}<span>${esc(c.err)}</span></div>` : '') +
      (accts.length ? `<div>${sec('Accounts', `${plural(accts.length, 'AWS account')} · runner hosts`, '', 'server')}<div class="ci-accts">${accts.map(account).join('')}</div></div>` : '') +
      `<div>${sec('Runner fleets', `${busy} busy · ${count('idle')} idle${off ? ` · <span class="bad">${off} offline</span>` : ''}${stale ? ` · <span class="ci-stale">${stale} stale</span>` : ''}`, '', 'layers-alt')}${fleets(c)}</div>` +
      `<div>${sec('Queue', (c.queue || []).length ? `${(c.queue || []).length} waiting for a runner` : 'nothing waiting', '', 'clock-circle')}${queue(c)}</div>` +
      `<div>${sec('Recent', `the last 30 finished jobs${pick ? ' of ' + repoShort(pick) : ''}`, '', 'history')}${picks(c)}<div class="card flush scroll" data-keep-scroll="ci-recent">${recent(c)}</div></div>` +
      `<div>${sec('Totals', 'finished jobs', '', 'activity')}${totals(c)}</div>` +
      `<div>${sec('By workflow', c.totalsFrom ? `finished jobs ${since(c.totalsFrom)} (filling in the week)` : 'finished jobs, last 7 d', '', 'layers')}<div class="card flush scroll" data-keep-scroll="ci-types">${byWorkflow(c)}</div></div>` +
      `<p class="faint ci-foot">GitHub: ${c.ghCallsHour || 0} of 1,200 calls this hour${c.ghAt ? ' · last answered ' + esc(ago(c.ghAt)) : ''} · settings <span class="mono">${esc(c.config || '')}</span></p>`;
  };
}
