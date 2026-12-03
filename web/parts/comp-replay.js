'use strict';
// comp-replay.js: the cp:replay component (DESIGN.md §2.10 and §4 replay). It tails the card file a rewind tool keeps
// rewriting (kind "eval": one case or a benchmark, turn by turn; kind "run": many tasks on one time line) through
// /api/fs/raw, HEAD every second while the card is live and GET only when X-Mtime changes, and redraws the card in
// place: a block whose HTML did not change is left alone, so open rows, email frames and scroll positions survive.
// Every string from the file goes through esc(); the pure helpers at the top are tested by replay_test.js.
{
  // ---- pure helpers ----

  // The producers' limits, by field name: an eval card (and a benchmark) takes the eval writer's own table
  // (rewind/eval_snap.py _MOST and _MOST_ITEMS, copied from nyx's schema.ts; alerts 400), a run card what
  // mission_page.py cuts (err 19000, a call's out 200). Anything not named is clipped to the generous defaults, so a
  // runaway file can't stall the page. The run card keeps its own table because the eval one would cut its task
  // names (80) and turn notes (300), which the run writer keeps longer.
  const EVAL_STR = {
    title: 600, moment: 60, expected: 600, why: 600, step: 200, reply: 6000, runDir: 400, label: 200, name: 80,
    input: 6000, output: 6000, reasoning: 4000, to: 200, from: 80, channel: 40, subject: 200, text: 6000, say: 600,
    note: 300, kind: 40, address: 200, html: 60000, alerts: 400,
  };
  const EVAL_ARR = { context: 80, turns: 80, tools: 40, calls: 40, output: 12, alerts: 40, cases: 60 };
  const RUN_STR = { err: 19000, out: 200 };
  const STR_MAX = 20000, ARR_MAX = 1000;
  const clipStr = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

  function clipTo(v, key, str, arr) {
    if (typeof v === 'string') return clipStr(v, str[key] ?? STR_MAX);
    if (Array.isArray(v)) return v.slice(0, arr[key] ?? ARR_MAX).map((x) => clipTo(x, key, str, arr));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipTo(x, k, str, arr)]));
    return v;
  }
  // clipCard returns a copy of a parsed card with every string and list cut to its limit.
  const clipCard = (c) => (c?.kind === 'run' ? clipTo(c, '', RUN_STR, {}) : clipTo(c, '', EVAL_STR, EVAL_ARR));

  // stateOf maps any state word of the producers (eval, setup, turn, tool, task, run) to one of the five looks.
  const STATE = {
    running: 'run', run: 'run', rewinding: 'run', in_progress: 'run',
    done: 'done', pass: 'done', ok: 'done', success: 'done',
    failed: 'fail', fail: 'fail', error: 'fail',
    partly: 'part', open: 'open', waiting: 'wait', wait: 'wait', queued: 'wait',
  };
  const stateOf = (s) => STATE[String(s ?? '').toLowerCase()] || 'wait';
  const EVAL_LIVE = new Set(['waiting', 'rewinding', 'running']);
  const isBench = (c) => Array.isArray(c?.cases);

  // isLive: an eval is live while it waits, rewinds or runs (a benchmark while any case does); a run while live.
  function isLive(c) {
    if (!c) return false;
    if (c.kind === 'run') return c.live === true;
    return EVAL_LIVE.has(c.state) || (isBench(c) && c.cases.some((x) => EVAL_LIVE.has(x?.state)));
  }

  // nextPoll is the wait before the next HEAD, or 0 to stop (DESIGN.md §2.8). age is how long ago the file last
  // changed, on the server's clock. A card that says it is live but has not changed for STALE is treated as ended:
  // its producer was killed, and nothing will ever finish it.
  const FAST = 1000, SLOW = 20000, AFTER = 10 * 60e3, STALE = 2 * 60e3;
  function nextPoll(live, age) {
    if (!(age >= 0)) age = 0;
    if (live && age < STALE) return FAST;
    return age < AFTER ? SLOW : 0;
  }

  const num = (x) => (x !== null && x !== '' && Number.isFinite(+x) ? +x : null);
  const isStarted = (s) => /^started$/i.test(String(s?.icon ?? '')) || /^started$/i.test(String(s?.label ?? ''));
  // wallMs: a time written as epoch ms or as ISO text with its date; null for anything else, such as the run writer's
  // "24 Nov, 14:00" (no year: Date.parse would read it as 2001).
  const wallMs = (x) => (typeof x === 'number' ? x : /^\d{4}-\d\d-\d\d/.test(String(x ?? '')) ? Date.parse(x) || null : null);

  // runClock is where a run card's clock stands at wall time `wall` (epoch ms), in seconds from the run's zero:
  // every time in a run card (steps[].at, tasks[].runs[].at, memory[].at) is seconds from that zero, and only
  // createdAt is epoch ms. The zero's wall time comes from `origin` (epoch seconds) when the card has one, else from
  // a step named "started" whose `when` is a full date (its wall time less its `at`), else from createdAt (the
  // moment the writer started, close to the run's start). The run writer today writes neither of the first two.
  function runClock(c, wall) {
    if (num(c.origin) != null) return wall / 1000 - c.origin;
    const s = (c.steps || []).find(isStarted), w = wallMs(s?.when);
    if (w != null && num(s.at) != null) return (wall - w) / 1000 + s.at;
    return (wall - (num(c.createdAt) ?? wall)) / 1000;
  }

  // lanesOf orders the tasks for the time line: under each step its tasks, each followed by its children (the
  // tasks after it in the file with a greater depth); tasks no step names come last, in file order.
  function lanesOf(c) {
    const tasks = Array.isArray(c.tasks) ? c.tasks : [];
    const at = new Map(tasks.map((t, i) => [t?.id, i]));
    const placed = new Set(), out = [];
    const put = (i, step) => {
      if (placed.has(i)) return;
      placed.add(i);
      out.push({ task: tasks[i], step });
      const d = num(tasks[i]?.depth) ?? 0;
      for (let j = i + 1; j < tasks.length && (num(tasks[j]?.depth) ?? 0) > d; j++) if ((num(tasks[j]?.depth) ?? 0) === d + 1) put(j, step);
    };
    (c.steps || []).forEach((s, si) => (s?.tasks || []).forEach((id) => at.has(id) && put(at.get(id), si)));
    tasks.forEach((_, i) => put(i, null));
    return out;
  }

  // timeline is the run card's geometry in seconds from its zero: one bar per task run, the steps' marks, the
  // "now" line while live, and the axis end. wall is the server's clock in epoch ms (the browser's, corrected by the
  // Date header). The now line never sits before what the card already reports: a running run's `sec` is counted
  // up to the newest time its writer saw, so a writer started after the run (a late createdAt) can't pull it back.
  function timeline(c, wall) {
    const live = c.live === true;
    const lanes = lanesOf(c).map(({ task, step }) => ({
      task, step,
      bars: (task?.runs || []).filter((r) => num(r?.at) != null)
        .map((r) => ({ from: +r.at, to: +r.at + (num(r.sec) ?? 0), st: stateOf(r.st) })),
    }));
    const running = lanes.flatMap((l) => l.bars.filter((b) => b.st === 'run').map((b) => b.to));
    const now = live ? Math.max(runClock(c, wall), ...running) : null;
    if (now != null) for (const l of lanes) for (const b of l.bars) if (b.st === 'run') b.to = Math.max(b.to, now);
    const steps = (c.steps || []).map((s, i) => ({ n: i + 1, at: num(s?.at) }));
    const end = Math.max(1, ...lanes.flatMap((l) => l.bars.map((b) => b.to)), ...steps.map((s) => s.at ?? 0), now ?? 0);
    return { end, now, lanes, steps };
  }
  const pct = (x, end) => Math.max(0, Math.min(100, (x / end) * 100));

  // markGroups puts step marks closer than `near` percent of the axis into one mark ("1·2"), so a mark never hides
  // under its neighbour. Marks are taken in time order; a step with no time has no mark.
  function markGroups(steps, end, near = 6) {
    const out = [];
    for (const s of steps.filter((x) => x.at != null).sort((a, b) => a.at - b.at)) {
      const p = pct(s.at, end), last = out.at(-1);
      if (last && p - last.p < near) last.ns.push(s.n); else out.push({ p, ns: [s.n] });
    }
    return out;
  }

  // runCounts tallies the tasks by state: done, running, open, not started, failed.
  function runCounts(c) {
    const n = { done: 0, run: 0, open: 0, wait: 0, fail: 0, part: 0 };
    for (const t of c.tasks || []) n[stateOf(t?.st)]++;
    return n;
  }

  // Stable row ids: a case by its run folder (else its title, else its place; `run` is a rerun counter that every
  // case of a benchmark starts at 1, so it can't tell them apart), a tool call by its turn and place (the producers
  // only append), a task lane by its id. Open rows are remembered by these ids across rewrites of the file.
  const caseId = (c, i) => 'c:' + (c?.runDir || c?.title || i);
  const toolId = (pre, i, j) => `${pre}t${i}.${j}`;
  const laneId = (t, i) => 'k:' + (t?.id ?? i);

  // evalCounts: the pill's turns and tool calls.
  const evalCounts = (c) => {
    const turns = Array.isArray(c?.turns) ? c.turns : [];
    return { turns: turns.length, tools: turns.reduce((n, t) => n + (t?.tools?.length || 0), 0) };
  };
  const TERMINAL = new Set(['done', 'error', 'pass', 'partly', 'fail']);

  // benchSummary: the benchmark pill (done cases, turns and tools summed, the model, the overall state).
  function benchSummary(b) {
    const cs = b.cases || [];
    const sum = cs.map(evalCounts).reduce((a, x) => ({ turns: a.turns + x.turns, tools: a.tools + x.tools }), { turns: 0, tools: 0 });
    const models = [...new Set(cs.map((c) => c?.model).filter(Boolean))];
    const sts = cs.map((c) => stateOf(c?.state));
    const state = !cs.length ? 'wait' : isLive(b) ? 'run' : sts.includes('fail') ? 'fail' : sts.includes('part') ? 'part' : 'done';
    return { done: cs.filter((c) => TERMINAL.has(c?.state)).length, total: cs.length, ...sum, model: models.join(', '), state };
  }

  // benchOrder: the cases in file order while the benchmark runs, failed ones first once it has ended.
  function benchOrder(b) {
    const cs = (b.cases || []).map((c, i) => ({ c, i }));
    if (isLive(b)) return cs;
    const rank = (c) => (stateOf(c?.state) === 'fail' ? 0 : 1);
    return cs.sort((x, y) => rank(x.c) - rank(y.c) || x.i - y.i);
  }

  // fmtS: seconds as 0.4s, 12s, 3m 05s, 1h 02m.
  function fmtS(s) {
    s = num(s);
    if (s == null) return '';
    if (s < 10) return s.toFixed(1) + 's';
    if (s < 60) return Math.floor(s) + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${String(Math.floor(s % 60)).padStart(2, '0')}s`;
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  }
  const fmtK = (n) => ((n = num(n)) == null ? '' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n)));
  // rel: seconds from the run's zero as "+3m 05s" (a mark before the zero, such as the invite, as "−40s").
  const rel = (x) => (num(x) == null ? '' : (x < 0 ? '−' : '+') + fmtS(Math.abs(x)));
  // fmtMoment: a moment as "Nov 24, 14:00 UTC". The eval writer already writes its moments in these words; epoch
  // ms and ISO text are formatted, anything else is shown as written.
  function fmtMoment(m) {
    const w = wallMs(m);
    if (w == null) return String(m ?? '');
    return new Date(w).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }) + ' UTC';
  }
  // GLYPH: the run writer's icon names (mission_page.py _POINTS and _SCREENS, and its invite step) as glyphs.
  const GLYPH = {
    appfolio: '🏢', gmail: '✉️', mail: '✉️', drive: '📁', cal: '📅', plug: '🔌', spark: '✨', users: '👥', voice: '🎙️',
    home: '🏠', file: '📄', chat: '💬', key: '🔑', tool: '🔧', coin: '🪙', phone: '📞', list: '📋', tune: '🎚️', q: '❓',
    clock: '🕒',
  };
  // iconOf: a step's icon name as {src} (the card's own logo, for "L:<key>" or a bare key in `logos`) or {glyph}.
  // A name with no glyph gets a neutral dot: the raw name is never shown.
  function iconOf(c, name) {
    const k = String(name ?? '').replace(/^L:/, ''), src = c?.logos?.[k];
    if (/^data:image\/(png|jpeg|gif|webp|svg\+xml)[;,]/.test(src ?? '')) return { src };
    return { glyph: GLYPH[k] || '•' };
  }
  // isHand: a note the run routed to another task. The eval writer marks one by its text ("[Routed from task …")
  // and names the receiver in `to` ("task <id>"); its channel is the outbound row's own, so it is only a fallback.
  const isHand = (m) => /^\[Routed from task/.test(String(m?.text ?? '')) || /^task /i.test(String(m?.to ?? '')) ||
    /^(note|handoff|hand-off|task)$/i.test(String(m?.channel ?? ''));
  // mailHeight: an email frame can't measure itself without scripts, so its height is estimated from its text at
  // the frame's real width. The writer's HTML is plain paragraphs at the browser's 16 px (about 7.5 px a letter, an
  // 18 px line plus a 16 px margin a block); 22 px a line and a line a block or break leave a little room to spare.
  const mailHeight = (chars, breaks, width) =>
    Math.round(Math.min(640, 40 + 22 * (chars / Math.max(20, (width - 16) / 7.5) + breaks)));
  // pretty: JSON text indented, other text as it is.
  function pretty(v) {
    if (v == null) return '';
    if (typeof v !== 'string') return JSON.stringify(v, null, 2);
    try { const o = JSON.parse(v); return o && typeof o === 'object' ? JSON.stringify(o, null, 2) : v; } catch { return v; }
  }
  // codeOf: the Python a run_tools call carries, from {"code": …} or its JSON text.
  function codeOf(input) {
    let o = input;
    if (typeof o === 'string') try { o = JSON.parse(o); } catch { return null; }
    return typeof o?.code === 'string' ? o.code : null;
  }


  // ---- drawing (the browser; esc and hl are lib.js globals) ----

  const mark = (s) => `<i class="rp-m s-${s}"></i>`;
  const word = (raw) => { const s = String(raw ?? ''); return s ? s[0].toUpperCase() + s.slice(1) : 'Waiting'; };
  const sep = (xs) => xs.filter((x) => x !== '' && x != null).map(esc).join(' · ');
  // det: a row that opens. Its HTML never carries `open`: sync sets that from the remembered ids, so opening or
  // closing a row does not change the HTML and the next file change does not rebuild the block around it.
  const det = (rid, cls, head, body) => `<details class="${cls}" data-rid="${esc(rid)}"><summary>${head}</summary>${body}</details>`;
  const pre = (label, v, code) => (v == null || v === '' ? '' : `<div class="rp-k">${esc(label)}</div><pre class="rp-pre">${
    code && typeof hl === 'function' ? hl(String(v), 'py').join('\n') : esc(pretty(v))}</pre>`);
  const io = (i, o) => pre('Input', i) + pre('Output', o);
  const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const icon = (c, k) => { const x = iconOf(c, k); return x.src ? `<img class="rp-logo" src="${esc(x.src)}" alt="">` : esc(x.glyph); };
  const logo = (c, k) => (iconOf(c, k).src ? icon(c, k) : ''); // a call's source: its logo only, the name follows

  // evalPill: the line a case closes to (DESIGN.md §4: state mark, question, turns, tool calls, seconds, model, effort).
  function evalPill(c, title) {
    const n = evalCounts(c), s = stateOf(c.state), live = isLive(c);
    const prog = live && num(c.progress) != null ? `<span class="rp-prog" style="--p:${Math.max(0, Math.min(1, +c.progress))}"></span>` : '';
    return `<span class="rp-st s-${s}">${mark(s)}${esc(word(c.state))}</span><span class="rp-q">${esc(title || c.title || 'Untitled case')}</span>` +
      `<span class="rp-stats">${sep([live ? c.step : '', plural(n.turns, 'turn'), plural(n.tools, 'tool call'), fmtS(c.seconds), c.model, c.effort])}</span>${prog}`;
  }

  // toolHtml: one tool call; it opens to its real input and output. A run_tools call shows the Python, the calls it
  // made, then what it printed.
  function toolHtml(x, rid) {
    const s = stateOf(x.state), code = x.name === 'run_tools' ? codeOf(x.input) : null;
    const head = `${mark(s)}<span class="rp-tl">${esc(x.label || x.name || 'tool')}</span>` +
      (x.label && x.name && x.label !== x.name ? `<code>${esc(x.name)}</code>` : '') +
      (x.note ? `<span class="rp-sub">${esc(x.note)}</span>` : '') +
      `<span class="rp-r">${sep([x.chars != null ? fmtK(x.chars) + ' chars' : '', fmtS(x.seconds)])}</span>`;
    const calls = (x.calls || []).map((k, n) => det(`${rid}.${n}`, 'rp-tool rp-inner',
      `${mark(stateOf(k.state))}<span class="rp-tl">${esc(k.name || 'call')}</span>${k.note ? `<span class="rp-sub">${esc(k.note)}</span>` : ''}` +
      `<span class="rp-r">${esc(fmtS(k.seconds))}</span>`,
      `<div class="rp-tb">${io(k.input, k.output)}</div>`)).join('');
    const inner = calls ? `<div class="rp-k">Calls</div><div class="rp-tools">${calls}</div>` : '';
    const body = code != null ? pre('Code', code, true) + inner + pre('Printed', x.output) : io(x.input, x.output) + inner;
    return det(rid, 'rp-tool', head, `<div class="rp-tb">${body || '<p class="rp-none">No input or output recorded</p>'}</div>`);
  }

  // turnHtml: one model turn (note, number, tokens, seconds, what it said, the reasoning, a row per tool call).
  function turnHtml(t, i, pfx) {
    const s = stateOf(t.state);
    const meta = sep([`Turn ${i + 1}`, t.tokens != null ? fmtK(t.tokens) + ' tokens' : '', fmtS(t.seconds), num(t.start) != null ? 'at ' + fmtS(t.start) : '']);
    const tools = (t.tools || []).map((x, j) => toolHtml(x, toolId(pfx, i, j))).join('');
    return `<section class="rp-turn s-${s}"><div class="rp-th">${mark(s)}<span class="rp-note">${esc(t.note || (s === 'run' ? 'Working…' : ''))}</span>` +
      `<span class="rp-r">${meta}</span></div>${t.say ? `<blockquote class="rp-say">${esc(t.say)}</blockquote>` : ''}` +
      (t.reasoning ? `<p class="rp-why">${esc(t.reasoning)}</p>` : '<p class="rp-why rp-none">No reasoning summary</p>') +
      (tools ? `<div class="rp-tools">${tools}</div>` : '') + '</section>';
  }

  const who = (name, addr) => (name && addr && name !== addr ? `${name} <${addr}>` : name || addr || '');
  // The eval writer's message rows: an inbound one has name and address (the sender), from (their role, such as
  // "Tenant") and to (the agent's address); a sent one has to ("Email to …", "Sms to …"), and an email also address
  // and name (the recipient) and from (the agent's address).
  const sender = (m) => { const w = who(m.name, m.address); return w && m.from ? `${w} (${m.from})` : w || m.from || ''; };
  const recipient = (m) => (m.address ? 'To ' + who(m.name, m.address) : m.to || '');
  // bubble: a text, chat or call message; in = it came to the agent (left, grey), else the agent sent it (right).
  function bubble(m, inbound) {
    const ch = String(m.channel || m.kind || '').toLowerCase();
    const look = /sms|text/.test(ch) ? 'rp-sms' : /whatsapp/.test(ch) ? 'rp-wa' : /call|phone|voice/.test(ch) ? 'rp-call' : '';
    const meta = sep([inbound ? sender(m) : recipient(m), ch, m.at ? fmtMoment(m.at) : '']);
    return `<div class="rp-bw${inbound ? ' rp-in' : ''}"><div class="rp-bub ${look}">${esc(m.text || '')}</div><div class="rp-bm">${meta}</div></div>`;
  }
  // mailHtml: an email in its own look; its HTML in a frame sandboxed with no permissions (no scripts, an opaque
  // origin). The frame can't size itself, so fitMail sets its height (mailHeight) once its width is known; the
  // owner can drag its corner.
  function mailHtml(m, inbound) {
    const meta = sep([inbound ? 'From ' + sender(m) : recipient(m), inbound ? (m.to ? 'To ' + m.to : '') : (m.from ? 'From ' + m.from : ''),
      m.at ? fmtMoment(m.at) : '']);
    const html = String(m.html || ''), chars = html.replace(/<[^>]*>/g, '').length;
    const breaks = html.match(/<(p|div|li|tr|h\d|br)\b/gi)?.length || 0;
    const body = html
      ? `<div class="rp-mfw" data-fit data-chars="${chars}" data-breaks="${breaks}" style="height:${mailHeight(chars, breaks, 600)}px">` +
        `<iframe class="rp-mf" sandbox srcdoc="${esc(html)}" title="${esc(m.subject || 'Email')}"></iframe></div>`
      : `<div class="rp-mt">${esc(m.text || '')}</div>`;
    return `<div class="rp-mail"><div class="rp-mh"><b>${esc(m.subject || '(no subject)')}</b><span>${meta}</span></div>${body}</div>`;
  }
  // fitMail sizes each email frame not sized yet from its real width; a frame in a closed row has none, and is
  // sized when its row opens.
  function fitMail(root) {
    for (const w of root.querySelectorAll('.rp-mfw[data-fit]')) {
      if (!w.clientWidth) continue;
      w.style.height = mailHeight(+w.dataset.chars, +w.dataset.breaks, w.clientWidth) + 'px';
      delete w.dataset.fit;
    }
  }
  const isMail = (m) => /mail/i.test(String(m.channel || m.kind || ''));

  // evalBlocks: an open case's rows in the order of ref/run-cards.md. pfx makes row ids unique inside a benchmark.
  function evalBlocks(c, pfx) {
    const b = [];
    if (c.why || c.expected) {
      b.push({ k: 'vd', html: `<div class="rp-vd s-${stateOf(c.state)}">${c.why ? `<p><b>${esc(word(c.state))}.</b> ${esc(c.why)}</p>` : ''}` +
        `${c.expected ? `<p class="rp-exp"><span>Expected</span> ${esc(c.expected)}</p>` : ''}</div>` });
    }
    if (c.alerts?.length) b.push({ k: 'al', html: `<ul class="rp-al">${c.alerts.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` });
    if (c.moment || c.setup?.length || c.rewindSeconds != null) {
      const rows = (c.setup || []).map((s) => `<div class="rp-row">${mark(stateOf(s.state))}<span>${esc(s.label)}</span>` +
        `<span class="rp-r">${sep([num(s.at) != null ? 'at ' + fmtS(s.at) : '', fmtS(s.seconds)])}</span></div>`).join('');
      const moment = c.moment ? `Rewound the twin to ${fmtMoment(c.moment)}` : '';
      b.push({ k: 'rw', html: det(pfx + 'rw', 'rp-sec', `<span class="rp-h">Rewind</span><span class="rp-sub">${esc(moment)}</span>` +
        `<span class="rp-r">${sep([c.setup?.length ? plural(c.setup.length, 'step') : '', fmtS(c.rewindSeconds)])}</span>`,
        `<div class="rp-sb">${rows || '<p class="rp-none">No setup stages recorded</p>'}</div>`) });
    }
    if (c.input) {
      const x = c.input, kinds = [x.kind, x.channel].filter(Boolean).map(word);
      b.push({ k: 'in', html: det(pfx + 'in', 'rp-sec', `<span class="rp-h">Input</span><span class="rp-sub">${sep([...new Set([...(kinds.length ? kinds : ['Event']), sender(x), x.subject])])}</span>`,
        `<div class="rp-sb">${isMail(x) ? mailHtml(x, true) : bubble(x, true)}</div>`) });
    }
    if (c.context?.length) {
      const total = c.context.reduce((n, x) => n + (num(x.chars) ?? 0), 0);
      const rows = c.context.map((x, i) => {
        const head = `<span>${esc(x.label)}</span><span class="rp-tag">${esc(x.tier || '')}</span><span class="rp-r">${esc(fmtK(x.chars))} chars</span>`;
        return x.text ? det(`${pfx}x${i}`, 'rp-tool', head, `<div class="rp-tb"><pre class="rp-pre">${esc(x.text)}</pre></div>`)
          : `<div class="rp-row rp-ctx">${head}</div>`;
      }).join('');
      b.push({ k: 'cx', html: det(pfx + 'cx', 'rp-sec', `<span class="rp-h">Context</span><span class="rp-sub">${sep([plural(c.context.length, 'part'), fmtK(total) + ' chars'])}</span>`,
        `<div class="rp-sb">${rows}</div>`) });
    }
    (c.turns || []).forEach((t, i) => b.push({ k: 't' + i, html: turnHtml(t, i, pfx) }));
    if (!c.turns?.length && isLive(c)) b.push({ k: 'wt', html: `<p class="rp-msg">${esc(c.step || 'Waiting for the first turn…')}</p>` });
    const out = c.output || [], msgs = out.filter((m) => !isHand(m)), hands = out.filter(isHand);
    if (!msgs.length && c.reply) msgs.push({ channel: 'chat', text: c.reply });
    if (msgs.length) {
      b.push({ k: 'ms', html: `<section class="rp-msgs"><div class="rp-h2">Messages</div>${msgs.map((m) => (isMail(m) ? mailHtml(m) : bubble(m))).join('')}</section>` });
    }
    if (hands.length) {
      b.push({ k: 'ho', html: `<section class="rp-msgs"><div class="rp-h2">Hand-offs</div>${hands.map((h) =>
        `<div class="rp-ho"><span class="rp-to">→ ${esc(h.to || 'another task')}</span><p>${esc(h.text || '')}</p></div>`).join('')}</section>` });
    }
    return b;
  }

  // runView: the Timeline (steps, then a lane per task with its bars and the "now" line) or the Memory rows.
  function runView(c, tl, tab) {
    const end = tl.end;
    if (tab === 'memory') {
      const names = new Map((c.tasks || []).map((t) => [t.id, t.short || t.name || t.id]));
      const rows = [...(c.memory || [])].sort((a, b) => (num(a.at) ?? 0) - (num(b.at) ?? 0)).map((m) =>
        `<tr><td class="rp-r">${esc(rel(m.at))}</td><td>${m.tag ? `<span class="rp-tag">${esc(m.tag)}</span>` : ''}` +
        `${m.q ? '<span class="rp-tag rp-tq" title="saved from a query">query</span>' : ''}</td><td>${esc(m.text)}</td>` +
        `<td>${esc(names.get(m.task) ?? m.task ?? '')}</td><td class="rp-r">${esc(fmtK(m.tok))}</td></tr>`).join('');
      return `<div class="rp-view">${rows ? `<table class="rp-mem"><thead><tr><th>Time</th><th>Tag</th><th>Memory</th><th>Task</th><th>Tokens</th></tr></thead><tbody>${rows}</tbody></table>`
        : '<p class="rp-msg">No memory rows yet.</p>'}</div>`;
    }
    // A step's time is its mark from the zero; a step with no time has not started (`when` is the writer's own
    // wall-clock words, shown on hover).
    const steps = (c.steps || []).map((s, i) => `<li><span class="rp-sn">${i + 1}</span><span class="rp-si">${icon(c, s.icon)}</span>` +
      `<b>${esc(s.label)}</b><span class="rp-sd">${esc(s.detail || '')}</span><time title="${esc(s.when || '')}">${tl.steps[i].at != null ? esc(rel(tl.steps[i].at)) : 'Not started'}</time></li>`).join('');
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => `<span style="left:${f * 100}%">${esc(fmtS(end * f))}</span>`).join('') +
      markGroups(tl.steps, end).map((g) => `<b class="rp-smk" style="left:${g.p}%">${g.ns.join('·')}</b>`).join('');
    let last;
    const lanes = tl.lanes.map(({ task: t, step, bars }, i) => {
      const group = step !== last && step != null ? `<div class="rp-lg">${step + 1}. ${esc(c.steps[step]?.label || '')}</div>` : step !== last && c.steps?.length ? '<div class="rp-lg">Other tasks</div>' : '';
      last = step;
      const id = laneId(t, i), d = Math.max(0, Math.min(2, num(t.depth) ?? 0));
      const bar = bars.map((b) => `<i class="rp-bar s-${b.st}" style="left:${pct(b.from, end)}%;width:${Math.max(0.4, pct(b.to, end) - pct(b.from, end))}%"></i>`).join('');
      const runs = (t.runs || []).map((r) => `<div class="rp-r1">${mark(stateOf(r.st))}<span>${sep([r.model, fmtS(r.sec), num(r.at) != null ? 'at ' + rel(r.at) : ''])}</span>` +
        `${r.reply ? `<p>${esc(r.reply)}</p>` : ''}${r.err ? `<pre class="rp-pre rp-err">${esc(r.err)}</pre>` : ''}` +
        // a turn's `think` is its count of thinking tokens (the run writer reads it from the model's usage)
        (r.turns || []).map((u) => `<div class="rp-u"><span class="rp-r">${sep([fmtS(u.sec), num(u.think) ? fmtK(u.think) + ' thinking tokens' : ''])}</span> ${esc(u.note || '')}` +
          // the writer builds a call's detail from its input pairs, so the pairs are shown only when there is none
          (u.calls || []).map((k) => `<div class="rp-c1">${logo(c, k.sys)}<code>${esc(k.sys || '')}</code> ${esc(k.label || '')} <span class="rp-sub">${sep([
            k.detail || (k.in || []).map((p) => (Array.isArray(p) ? p.join('=') : String(p))).join(', '), k.out ? '→ ' + k.out : ''])}</span>` +
            `${k.err ? ` <span class="rp-errt">${esc(k.err)}</span>` : ''}${k.size != null ? `<span class="rp-r">${esc(fmtK(k.size))} B</span>` : ''}</div>`).join('') + '</div>').join('') + '</div>').join('');
      const qs = (t.qs || []).map((q) => `<div class="rp-q1"><b>${esc(q.q)}</b> → ${esc(q.res)}</div>`).join('');
      return group + det(id, 'rp-lane', `<span class="rp-ln" style="--d:${d}">${mark(stateOf(t.st))}<span>${esc(t.short || t.name || t.id)}</span></span>` +
        `<span class="rp-tr">${bar}</span>`, `<div class="rp-lx"><b>${esc(t.name || t.id)}</b>${runs || '<p class="rp-none">Not started</p>'}${qs}</div>`);
    }).join('');
    const now = tl.now != null ? `<i class="rp-now" style="--x:${pct(tl.now, end) / 100}"><b>now</b></i>` : '';
    return `<div class="rp-view">${steps ? `<ol class="rp-steps">${steps}</ol>` : ''}<div class="rp-chart"><div class="rp-axis"><span></span><span class="rp-tr">${ticks}</span></div>${lanes}${now}</div></div>`;
  }

  // runBlocks: the run card (a white card as wide as the pane): header with the views and the large view, counts,
  // overview, then the chosen view.
  function runBlocks(c, st, title, now) {
    const tl = timeline(c, now), n = runCounts(c), live = c.live === true;
    const s = live ? 'run' : n.fail ? 'fail' : 'done';
    const reads = {};
    // records read from each source; the run writer files memory saves and sent messages as "save" and "send"
    for (const t of c.tasks || []) for (const r of t.runs || []) for (const u of r.turns || []) for (const k of u.calls || []) if (k.sys && !/^(save|send)$/.test(k.sys)) reads[k.sys] = (reads[k.sys] || 0) + 1;
    const ran = live ? tl.now : Math.max(0, ...tl.lanes.flatMap((l) => l.bars.map((b) => b.to))); // seconds
    const tab = (v, l) => `<button type="button" role="tab" data-rp-tab="${v}" aria-selected="${st.tab === v}">${l}</button>`;
    return [
      { k: 'h', html: `<div class="rp-rh">${mark(s)}<b class="rp-rt">${esc(title || c.title || 'Run')}</b><span class="rp-rs">${live ? 'live' : 'ended'}</span>` +
        `<span class="rp-tabs" role="tablist">${tab('timeline', 'Timeline')}${tab('memory', 'Memory')}</span>` +
        `<button type="button" class="rp-x" data-rp-big title="${st.big ? 'Back to the chat' : 'Open a large view'}">${st.big ? '✕' : '⤢'}</button></div>` },
      ...(c.note ? [{ k: 'n', html: `<p class="rp-rn">${esc(c.note)}</p>` }] : []),
      { k: 'ct', html: `<div class="rp-counts">${[['done', 'done'], ['run', 'running'], ['open', 'open'], ['wait', 'not started'], ['fail', 'failed']]
        .filter(([k]) => k !== 'fail' || n.fail).map(([k, l]) => `<span>${mark(k)}<b>${n[k]}</b> ${l}</span>`).join('')}</div>` },
      { k: 'ov', html: `<div class="rp-ov">${sep(['Run time ' + fmtS(ran), plural((c.tasks || []).length, 'task'),
        c.base ? `${c.base.label || 'Base'}: ${fmtK(c.base.rows)} rows, ${fmtK(c.base.tokens)} tokens` : '',
        ...Object.entries(reads).map(([k, v]) => `${k} ${plural(v, 'read')}`), plural((c.memory || []).length, 'memory row')])}</div>` },
      { k: 'v:' + st.tab, html: runView(c, tl, st.tab) },
    ];
  }

  // blocksOf: what the figure shows now, as keyed blocks for sync.
  function blocksOf(st, now) {
    const c = st.card, title = st.data.title;
    const err = st.err ? [{ k: 'er', html: `<p class="rp-msg${c ? ' rp-bad' : ''}">${esc(st.err)}</p>` }] : [];
    if (!c) return err.length ? err : [{ k: 'ld', html: '<p class="rp-msg">Loading the replay card…</p>' }];
    if (c.kind === 'run') return [...err, { k: 'run', html: '<div class="rp-runc"><div class="rp-body"></div></div>', body: runBlocks(c, st, title, now) }];
    const shell = (cls) => `<details class="${cls}"><summary></summary><div class="rp-body"></div></details>`;
    if (!isBench(c)) return [...err, { k: 'card', html: shell('rp-card'), head: evalPill(c, title), body: evalBlocks(c, '') }];
    const sum = benchSummary(c);
    const head = `<span class="rp-st s-${sum.state}">${mark(sum.state)}${sum.done}/${sum.total} done</span><span class="rp-q">${esc(title || c.title || 'Benchmark')}</span>` +
      `<span class="rp-stats">${sep([plural(sum.turns, 'turn'), plural(sum.tools, 'tool call'), sum.model])}</span>`;
    const cases = benchOrder(c).map(({ c: x, i }) => {
      const id = caseId(x, i);
      return { k: id, html: shell('rp-case'), head: evalPill(x), body: evalBlocks(x, id + '/') };
    });
    return [...err, { k: 'card', html: shell('rp-card rp-bench'), head, body: cases }];
  }

  // sync makes host's children match blocks without touching a child whose HTML did not change, so an email frame
  // is not reloaded and a selection is not lost while the rest of the card ticks. A block is {k, html} or a shell
  // {k, html, head, body}: its <summary> gets head and its .rp-body is synced with body; a shell's row id is its key.
  // The HTML never says which rows are open (det): a kept node keeps what the owner opened, and a rebuilt one takes
  // its rows' state from `open`, the ids remembered by the toggle listener.
  function sync(host, blocks, open) {
    const old = new Map([...host.children].map((n) => [n.dataset.k, n]));
    blocks.forEach((b, i) => {
      let n = old.get(b.k);
      old.delete(b.k);
      if (!n || n.__rp !== b.html) {
        const t = document.createElement('template');
        t.innerHTML = b.html;
        const m = t.content.firstElementChild;
        m.dataset.k = b.k;
        m.__rp = b.html;
        if (b.head != null) m.dataset.rid = b.k;
        for (const d of [m, ...m.querySelectorAll('details[data-rid]')]) if (d.dataset.rid && open.has(d.dataset.rid)) d.open = true;
        n?.remove();
        n = m;
      }
      if (host.children[i] !== n) host.insertBefore(n, host.children[i] || null);
      const sum = b.head != null && n.querySelector(':scope > summary');
      if (sum && sum.__rp !== b.head) { sum.innerHTML = b.head; sum.__rp = b.head; }
      if (b.body) sync(n.querySelector(':scope > .rp-body'), b.body, open);
    });
    old.forEach((n) => n.remove());
  }

  const draw = (st) => { st.drawn = Date.now(); sync(st.root, blocksOf(st, Date.now() + st.skew), st.open); fitMail(st.root); };

  // big moves the run card into a modal dialog above the chat (the large view) and back; the figure keeps a line.
  function big(st, on) {
    if (on && !st.big) {
      const d = document.createElement('dialog');
      d.className = 'rp-dlg';
      st.fig.append(Object.assign(document.createElement('p'), { className: 'rp-msg rp-away', textContent: 'Shown in the large view.' }));
      d.append(st.root);
      document.body.append(d);
      d.addEventListener('close', () => big(st, false));
      d.addEventListener('click', (e) => e.target === d && d.close()); // a press on the backdrop
      st.big = d;
      d.showModal();
    } else if (!on && st.big) {
      const d = st.big;
      st.big = null;
      st.fig.querySelector(':scope > .rp-away')?.remove();
      st.fig.append(st.root);
      if (d.open) d.close();
      d.remove();
    }
    draw(st);
  }

  // poll is one tick of DESIGN.md §2.8: HEAD the file, GET it only when X-Mtime moved, redraw, and say how long
  // to wait (nextPoll). The server's Date header corrects the browser's clock for ages and the "now" line.
  async function poll(st) {
    const now = () => Date.now() + st.skew;
    try {
      const h = await fetch(st.url, { method: 'HEAD', cache: 'no-store' });
      const d = Date.parse(h.headers.get('Date') || '');
      if (d) st.skew = d - Date.now();
      if (!h.ok) {
        const wait = nextPoll(false, now() - st.born);
        st.err = h.status !== 404 ? `The card file can't be read (HTTP ${h.status}).` : wait ? `Waiting for the card file ${st.data.src}` : `No card file at ${st.data.src}.`;
        draw(st);
        return wait;
      }
      const m = h.headers.get('X-Mtime');
      let changed = false;
      if (m !== st.mtime) {
        st.mtime = m; // set first: a file that does not parse is not fetched again until it changes
        const g = await fetch(st.url, { cache: 'no-store' });
        if (!g.ok) throw new Error(`HTTP ${g.status}`);
        st.card = clipCard(JSON.parse(await g.text()));
        st.err = '';
        changed = true;
      }
      if (changed || (st.card?.kind === 'run' && isLive(st.card) && Date.now() - st.drawn >= 5000)) draw(st); // the "now" line moves with the run
      return nextPoll(isLive(st.card), now() - Number(m));
    } catch (e) {
      st.err = `The card file could not be read: ${e.message || e}`;
      draw(st);
      return nextPoll(false, now() - (Number(st.mtime) || st.born));
    }
  }

  // tick runs poll on its own timer, skipping (not stopping) while the figure is off the page or the tab is hidden.
  async function tick(st) {
    if (st.dead) return;
    if (st.fig.isConnected && !document.hidden) st.wait = await poll(st);
    if (!st.dead && st.wait) st.timer = setTimeout(() => tick(st), st.wait);
  }

  function mount(fig, data, ctx) {
    const src = window.CPC?.abs ? window.CPC.abs(data.src, ctx) : data.src;
    const root = Object.assign(document.createElement('div'), { className: 'rp' });
    const st = { fig, data, root, url: '/api/fs/raw?path=' + encodeURIComponent(src), open: new Set(data.open ? ['card'] : []), tab: 'timeline',
      big: null, mtime: null, card: null, err: '', born: Date.now(), skew: 0, timer: 0, drawn: 0, wait: FAST, dead: false };
    root.addEventListener('toggle', (e) => { // remember open rows by their stable id (the event does not bubble: capture)
      const id = e.target.dataset?.rid;
      if (id) (e.target.open ? st.open.add(id) : st.open.delete(id));
      if (e.target.open) fitMail(e.target); // an email in a row that was closed gets its width only now
    }, true);
    root.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-rp-tab]');
      if (tab) { st.tab = tab.dataset.rpTab; draw(st); } else if (e.target.closest('[data-rp-big]')) big(st, !st.big);
    });
    fig.querySelector(':scope > .cpc-ph')?.remove();
    fig.append(root);
    fig.__rp = st;
    draw(st);
    tick(st);
  }

  function unmount(fig) {
    const st = fig.__rp;
    if (!st) return;
    st.dead = true;
    clearTimeout(st.timer);
    if (st.big) big(st, false);
  }

  if (typeof module === 'object') {
    module.exports = { clipCard, stateOf, isLive, nextPoll, runClock, lanesOf, timeline, markGroups, runCounts, caseId, toolId, laneId,
      evalCounts, benchSummary, benchOrder, fmtS, rel, fmtMoment, iconOf, isHand, mailHeight, pretty, codeOf, FAST, SLOW, STALE, AFTER };
  }
  if (typeof window === 'object') (window.CPC_PARTS ||= []).push(['replay', { mount, unmount }]);
}
