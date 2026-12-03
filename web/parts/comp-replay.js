'use strict';
// comp-replay.js: the cp:replay component (its contract and the card file shapes are in docs/replay.md). It tails
// the card file a rewind tool keeps rewriting (kind "eval": one case or a benchmark, turn by turn; kind "run": many
// tasks on one time line) through /api/fs/raw, HEAD every second while the card is live and GET only when X-Mtime
// changes, and redraws the card in place: a block whose HTML did not change is left alone, so open rows, email
// frames and scroll positions survive. Every string from the file goes through esc(); the pure helpers at the top
// are tested by replay_test.js.
{
  // ---- pure helpers ----

  // own reads a table by a name from the file without reaching the prototype ("constructor", "toString", …).
  const own = (o, k) => (o != null && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined);
  // list and rows: the lists the drawing walks. A field that is not a list reads as an empty one, and a hole in a list
  // of rows as an empty row, so one malformed field can't stop the whole card from drawing.
  const list = (x) => (Array.isArray(x) ? x : []);
  const rows = (x) => list(x).map((o) => (o && typeof o === 'object' ? o : {}));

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
    if (typeof v === 'string') return clipStr(v, own(str, key) ?? STR_MAX);
    if (Array.isArray(v)) return v.slice(0, own(arr, key) ?? ARR_MAX).map((x) => clipTo(x, key, str, arr));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipTo(x, k, str, arr)]));
    return v;
  }
  // clipCard returns a copy of a parsed card with every string and list cut to its limit.
  const clipCard = (c) => (c?.kind === 'run' ? clipTo(c, '', RUN_STR, {}) : clipTo(c, '', EVAL_STR, EVAL_ARR));

  // stateOf maps any state word of the producers (eval, setup, turn, tool, task, run) to one of the six looks.
  const STATE = {
    running: 'run', run: 'run', rewinding: 'run', in_progress: 'run',
    done: 'done', pass: 'done', ok: 'done', success: 'done',
    failed: 'fail', fail: 'fail', error: 'fail',
    partly: 'part', open: 'open', waiting: 'wait', wait: 'wait', queued: 'wait',
  };
  const stateOf = (s) => own(STATE, String(s ?? '').toLowerCase()) || 'wait';
  const EVAL_LIVE = new Set(['waiting', 'rewinding', 'running']);
  const isBench = (c) => Array.isArray(c?.cases);

  // isLive: an eval is live while it waits, rewinds or runs (a benchmark while any case does); a run while live.
  function isLive(c) {
    if (!c) return false;
    if (c.kind === 'run') return c.live === true;
    return EVAL_LIVE.has(c.state) || (isBench(c) && c.cases.some((x) => EVAL_LIVE.has(x?.state)));
  }

  // nextPoll is the wait before the next HEAD, or 0 to stop: every second while the card is live, every 20 s for ten
  // minutes after it ends (grades and notes still arrive), then never. age is how long ago the file last changed, on
  // the server's clock. A card that says it is live but has not changed for STALE is treated as ended: its producer
  // was killed, and nothing will ever finish it (it is drawn stalled). A card file that is not there yet is looked
  // for every second for FIRST after the block was mounted, since a run writes it just after it starts.
  const FAST = 1000, SLOW = 20000, AFTER = 10 * 60e3, STALE = 2 * 60e3, FIRST = 60e3;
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
    const s = list(c.steps).find(isStarted), w = wallMs(s?.when);
    if (w != null && num(s.at) != null) return (wall - w) / 1000 + s.at;
    return (wall - (num(c.createdAt) ?? wall)) / 1000;
  }

  // lanesOf orders the tasks for the time line: under each step its tasks, each followed by its children (the
  // tasks after it in the file with a greater depth); tasks no step names come last, in file order.
  function lanesOf(c) {
    const tasks = rows(c.tasks);
    const at = new Map(tasks.map((t, i) => [t.id, i]));
    const placed = new Set(), out = [];
    const put = (i, step) => {
      if (placed.has(i)) return;
      placed.add(i);
      out.push({ task: tasks[i], step });
      const d = num(tasks[i].depth) ?? 0;
      for (let j = i + 1; j < tasks.length && (num(tasks[j].depth) ?? 0) > d; j++) if ((num(tasks[j].depth) ?? 0) === d + 1) put(j, step);
    };
    list(c.steps).forEach((s, si) => list(s?.tasks).forEach((id) => at.has(id) && put(at.get(id), si)));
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
      bars: list(task.runs).filter((r) => num(r?.at) != null)
        .map((r) => ({ from: +r.at, to: +r.at + (num(r.sec) ?? 0), st: stateOf(r.st) })),
    }));
    const running = lanes.flatMap((l) => l.bars.filter((b) => b.st === 'run').map((b) => b.to));
    const now = live ? Math.max(runClock(c, wall), ...running) : null;
    if (now != null) for (const l of lanes) for (const b of l.bars) if (b.st === 'run') b.to = Math.max(b.to, now);
    const steps = list(c.steps).map((s, i) => ({ n: i + 1, at: num(s?.at) }));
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
    for (const t of list(c.tasks)) n[stateOf(t?.st)]++;
    return n;
  }

  // rollup: one state for the Rewind row from its setup stages: failed if one failed, done when all are (or there
  // are none), waiting when none has started, else running.
  function rollup(states) {
    if (states.includes('fail')) return 'fail';
    if (states.every((s) => s === 'done')) return 'done';
    return states.every((s) => s === 'wait') ? 'wait' : 'run';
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
    return { turns: turns.length, tools: turns.reduce((n, t) => n + list(t?.tools).length, 0) };
  };
  const TERMINAL = new Set(['done', 'error', 'pass', 'partly', 'fail']);

  // benchSummary: the benchmark pill (done cases, turns and tools summed, the model, the overall state).
  function benchSummary(b) {
    const cs = rows(b.cases);
    const sum = cs.map(evalCounts).reduce((a, x) => ({ turns: a.turns + x.turns, tools: a.tools + x.tools }), { turns: 0, tools: 0 });
    const models = [...new Set(cs.map((c) => c?.model).filter(Boolean))];
    const sts = cs.map((c) => stateOf(c?.state));
    const state = !cs.length ? 'wait' : isLive(b) ? 'run' : sts.includes('fail') ? 'fail' : sts.includes('part') ? 'part' : 'done';
    return { done: cs.filter((c) => TERMINAL.has(c?.state)).length, total: cs.length, ...sum, model: models.join(', '), state };
  }

  // benchOrder: the cases in file order while the benchmark runs, failed ones first once it has ended.
  function benchOrder(b) {
    const cs = rows(b.cases).map((c, i) => ({ c, i }));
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
  // ICON: the run writer's icon names (mission_page.py _POINTS and _SCREENS, and its invite step) as the panel's own
  // icons (ic() in web/icons.js), so a step looks like the rest of the panel and the same on every OS.
  const ICON = {
    appfolio: 'server', gmail: 'message-text', mail: 'message-text', drive: 'folder', cal: 'history', plug: 'plug',
    spark: 'sparkle', users: 'people', voice: 'wave-pulse', home: 'grid4', file: 'file', chat: 'chat-round-dots',
    key: 'key', tool: 'puzzle', coin: 'receipt-text', phone: 'mobile', list: 'list-check', tune: 'tuning',
    q: 'help-circle', clock: 'clock-circle',
  };
  // iconOf: a step's icon name as {src} (the card's own logo, for "L:<key>" or a bare key in `logos`) or {icon}, the
  // panel icon's name, null for a name with none (drawn as a neutral dot): the raw name is never shown.
  function iconOf(c, name) {
    const k = String(name ?? '').replace(/^L:/, ''), src = own(c?.logos, k);
    if (typeof src === 'string' && /^data:image\/(png|jpeg|gif|webp|svg\+xml)[;,]/.test(src)) return { src };
    return { icon: own(ICON, k) ?? null };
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
  const icon = (c, k) => {
    const x = iconOf(c, k);
    return x.src ? `<img class="rp-logo" src="${esc(x.src)}" alt="">` : x.icon && typeof ic === 'function' ? ic(x.icon) : mark('wait');
  };
  const logo = (c, k) => (iconOf(c, k).src ? icon(c, k) : ''); // a call's source: its logo only, the name follows

  // evalPill: the line a case closes to: state mark, question, turns, tool calls, seconds, model and effort (and the
  // current step and a progress line while it runs). since is set when the card stalled (stalledSince): a case that
  // still says it runs then reads "No update since <time>" instead of its state, with no progress line.
  function evalPill(c, title, since) {
    const n = evalCounts(c), s = stateOf(c.state), live = isLive(c), stop = live && since;
    const prog = live && !stop && num(c.progress) != null ? `<span class="rp-prog" style="--p:${Math.max(0, Math.min(1, +c.progress))}"></span>` : '';
    return `<span class="rp-st s-${s}">${mark(s)}${esc(stop ? 'No update since ' + since : word(c.state))}</span>` +
      `<span class="rp-q">${esc(title || c.title || 'Untitled case')}</span>` +
      `<span class="rp-stats">${sep([live && !stop ? c.step : '', plural(n.turns, 'turn'), plural(n.tools, 'tool call'), fmtS(c.seconds), c.model, c.effort])}</span>${prog}`;
  }

  // A shell is a block whose own HTML stays put while sync updates its parts: a <summary> head, and the keyed blocks
  // in its .rp-body. A turn and a tool row are shells, so a running turn that ticks every second rebuilds only its
  // header line and its running tool's head; what it said, its reasoning and every opened Input/Output keep their
  // scroll and selection.
  const shell = (tag, cls, head) => `<${tag} class="${cls}">${head ? '<summary></summary>' : ''}<div class="rp-body"></div></${tag}>`;

  // toolBlock: one tool call, a node on its turn's side lane in the graph; it opens to its real input and output. A
  // run_tools call shows the Python, the calls it made, then what it printed.
  function toolBlock(x, rid) {
    const s = stateOf(x.state), code = x.name === 'run_tools' ? codeOf(x.input) : null;
    const head = `<span class="rp-tl" data-cg="${s} 1 s">${esc(x.label || x.name || 'tool')}</span>` +
      (x.label && x.name && x.label !== x.name ? `<code>${esc(x.name)}</code>` : '') +
      (x.note ? `<span class="rp-sub">${esc(x.note)}</span>` : '') +
      `<span class="rp-r">${sep([x.chars != null ? fmtK(x.chars) + ' chars' : '', fmtS(x.seconds)])}</span>`;
    const calls = rows(x.calls).map((k, n) => det(`${rid}.${n}`, 'rp-tool rp-inner',
      `${mark(stateOf(k.state))}<span class="rp-tl">${esc(k.name || 'call')}</span>${k.note ? `<span class="rp-sub">${esc(k.note)}</span>` : ''}` +
      `<span class="rp-r">${esc(fmtS(k.seconds))}</span>`,
      `<div class="rp-tb">${io(k.input, k.output)}</div>`)).join('');
    const inner = calls ? `<div class="rp-k">Calls</div><div class="rp-tools">${calls}</div>` : '';
    const body = code != null ? pre('Code', code, true) + inner + pre('Printed', x.output) : io(x.input, x.output) + inner;
    return { k: rid, html: shell('details', 'rp-tool', true), head,
      body: [{ k: 'b', html: `<div class="rp-tb">${body || '<p class="rp-none">No input or output recorded</p>'}</div>` }] };
  }

  // turnBlock: one model turn, a node on the graph's main lane (note, number, tokens, seconds, what it said, the
  // reasoning, a row per tool call).
  function turnBlock(t, i, pfx) {
    const s = stateOf(t.state);
    const meta = sep([`Turn ${i + 1}`, t.tokens != null ? fmtK(t.tokens) + ' tokens' : '', fmtS(t.seconds), num(t.start) != null ? 'at ' + fmtS(t.start) : '']);
    const note = t.note ? esc(t.note) : s === 'run' ? '<span class="rp-wk">Working…</span>' : '';
    const body = [{ k: 'h', html: `<div class="rp-th"><span class="rp-note" data-cg="${s} 0 t">${note}</span><span class="rp-r">${meta}</span></div>` }];
    if (t.say) body.push({ k: 's', html: `<blockquote class="rp-say">${esc(t.say)}</blockquote>` });
    body.push({ k: 'w', html: t.reasoning ? `<p class="rp-why">${esc(t.reasoning)}</p>` : '<p class="rp-why rp-none">No reasoning summary</p>' });
    body.push(...rows(t.tools).map((x, j) => toolBlock(x, toolId(pfx, i, j))));
    return { k: 't' + i, html: shell('section', `rp-turn s-${s}`), body };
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
  // MAIL_CSP opens every email frame's document: the email loads nothing at all. Without it the frame would inherit
  // the panel's own policy, which lets an <img src="/…"> fetch from the panel's origin; inline styles and data:
  // images still show.
  const MAIL_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">`;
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
        `<iframe class="rp-mf" sandbox srcdoc="${esc(MAIL_CSP + html)}" title="${esc(m.subject || 'Email')}"></iframe></div>`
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

  // evalBlocks: an open case's rows: the verdict and alerts, then the graph's main lane (comp-graph.js): Rewind,
  // Input, Context, a block per turn (its tool calls on a side lane), Messages, Hand-offs and the outcome. A
  // data-cg anchor marks each node: "<state> <lane> <kind>". pfx makes row ids unique inside a benchmark.
  function evalBlocks(c, pfx) {
    const b = [], setup = rows(c.setup), context = rows(c.context), turns = rows(c.turns), alerts = list(c.alerts);
    if (c.why || c.expected) {
      b.push({ k: 'vd', html: `<div class="rp-vd s-${stateOf(c.state)}">${c.why ? `<p><b>${esc(word(c.state))}.</b> ${esc(c.why)}</p>` : ''}` +
        `${c.expected ? `<p class="rp-exp"><span>Expected</span> ${esc(c.expected)}</p>` : ''}</div>` });
    }
    if (alerts.length) b.push({ k: 'al', html: `<ul class="rp-al">${alerts.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` });
    if (c.moment || setup.length || c.rewindSeconds != null) {
      const stages = setup.map((s) => `<div class="rp-row">${mark(stateOf(s.state))}<span>${esc(s.label)}</span>` +
        `<span class="rp-r">${sep([num(s.at) != null ? 'at ' + fmtS(s.at) : '', fmtS(s.seconds)])}</span></div>`).join('');
      const moment = c.moment ? `Rewound the twin to ${fmtMoment(c.moment)}` : '';
      const rs = c.state === 'rewinding' ? 'run' : rollup(setup.map((s) => stateOf(s.state)));
      b.push({ k: 'rw', html: det(pfx + 'rw', 'rp-sec', `<span class="rp-h" data-cg="${rs} 0 t">Rewind</span><span class="rp-sub">${esc(moment)}</span>` +
        `<span class="rp-r">${sep([setup.length ? plural(setup.length, 'step') : '', fmtS(c.rewindSeconds)])}</span>`,
        `<div class="rp-sb">${stages || '<p class="rp-none">No setup stages recorded</p>'}</div>`) });
    }
    if (c.input && typeof c.input === 'object') {
      const x = c.input, kinds = [x.kind, x.channel].filter(Boolean).map(word);
      b.push({ k: 'in', html: det(pfx + 'in', 'rp-sec', `<span class="rp-h" data-cg="done 0 t">Input</span><span class="rp-sub">${sep([...new Set([...(kinds.length ? kinds : ['Event']), sender(x), x.subject])])}</span>`,
        `<div class="rp-sb">${isMail(x) ? mailHtml(x, true) : bubble(x, true)}</div>`) });
    }
    if (context.length) {
      const total = context.reduce((n, x) => n + (num(x.chars) ?? 0), 0);
      const parts = context.map((x, i) => {
        const head = `<span>${esc(x.label)}</span><span class="rp-tag">${esc(x.tier || '')}</span><span class="rp-r">${esc(fmtK(x.chars))} chars</span>`;
        return x.text ? det(`${pfx}x${i}`, 'rp-tool', head, `<div class="rp-tb"><pre class="rp-pre">${esc(x.text)}</pre></div>`)
          : `<div class="rp-row rp-ctx">${head}</div>`;
      }).join('');
      b.push({ k: 'cx', html: det(pfx + 'cx', 'rp-sec', `<span class="rp-h" data-cg="done 0 t">Context</span><span class="rp-sub">${sep([plural(context.length, 'part'), fmtK(total) + ' chars'])}</span>`,
        `<div class="rp-sb">${parts}</div>`) });
    }
    turns.forEach((t, i) => b.push(turnBlock(t, i, pfx)));
    if (!turns.length && isLive(c)) b.push({ k: 'wt', html: `<p class="rp-msg">${esc(c.step || 'Waiting for the first turn…')}</p>` });
    const out = rows(c.output), msgs = out.filter((m) => !isHand(m)), hands = out.filter(isHand);
    if (!msgs.length && c.reply) msgs.push({ channel: 'chat', text: c.reply });
    if (msgs.length) {
      b.push({ k: 'ms', html: `<section class="rp-msgs"><div class="rp-h2" data-cg="done 0 t">Messages</div>${msgs.map((m) => (isMail(m) ? mailHtml(m) : bubble(m))).join('')}</section>` });
    }
    if (hands.length) {
      b.push({ k: 'ho', html: `<section class="rp-msgs"><div class="rp-h2" data-cg="done 0 t">Hand-offs</div>${hands.map((h) =>
        `<div class="rp-ho"><span class="rp-to">→ ${esc(h.to || 'another task')}</span><p>${esc(h.text || '')}</p></div>`).join('')}</section>` });
    }
    // the outcome closes the main lane: the grade with a check or a cross, or a hollow node while the case runs
    const live = isLive(c), end = live ? 'wait' : stateOf(c.state);
    b.push({ k: 'oc', html: `<div class="rp-oc s-${end}"><span class="rp-h" data-cg="${end} 0 o">${esc(live ? 'Outcome' : word(c.state))}</span>` +
      `<span class="rp-sub">${live ? 'pending' : esc(fmtS(c.seconds))}</span></div>` });
    return b;
  }

  // runView: the Timeline (steps, then a lane per task with its bars and the "now" line) or the Memory rows.
  function runView(c, tl, tab) {
    const end = tl.end, steps = rows(c.steps);
    if (tab === 'memory') {
      const names = new Map(rows(c.tasks).map((t) => [t.id, t.short || t.name || t.id]));
      const mem = rows(c.memory).sort((a, b) => (num(a.at) ?? 0) - (num(b.at) ?? 0)).map((m) =>
        `<tr><td class="rp-r">${esc(rel(m.at))}</td><td>${m.tag ? `<span class="rp-tag">${esc(m.tag)}</span>` : ''}` +
        `${m.q ? '<span class="rp-tag rp-tq" title="saved from a query">query</span>' : ''}</td><td>${esc(m.text)}</td>` +
        `<td>${esc(names.get(m.task) ?? m.task ?? '')}</td><td class="rp-r">${esc(fmtK(m.tok))}</td></tr>`).join('');
      return `<div class="rp-view">${mem ? `<table class="rp-mem"><thead><tr><th>Time</th><th>Tag</th><th>Memory</th><th>Task</th><th>Tokens</th></tr></thead><tbody>${mem}</tbody></table>`
        : '<p class="rp-msg">No memory rows yet.</p>'}</div>`;
    }
    // A step: its number, icon, label, answer (`detail`, kept whole: the writer joins what it sent with line breaks)
    // and its mark from the zero; a step with no time has not started (`when` is the writer's own wall-clock words,
    // shown on hover).
    const stepList = steps.map((s, i) => `<li><span class="rp-sn">${i + 1}</span><span class="rp-si">${icon(c, s.icon)}</span>` +
      `<b>${esc(s.label)}</b>${s.detail ? `<span class="rp-sd">${esc(s.detail)}</span>` : ''}` +
      `<time title="${esc(s.when || '')}">${tl.steps[i].at != null ? esc(rel(tl.steps[i].at)) : 'Not started'}</time></li>`).join('');
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => `<span style="left:${f * 100}%">${esc(fmtS(end * f))}</span>`).join('') +
      markGroups(tl.steps, end).map((g) => `<b class="rp-smk" style="left:${g.p}%">${g.ns.join('·')}</b>`).join('');
    let last;
    const lanes = tl.lanes.map(({ task: t, step, bars }, i) => {
      const group = step !== last && step != null ? `<div class="rp-lg">${step + 1}. ${esc(steps[step]?.label || '')}</div>` : step !== last && steps.length ? '<div class="rp-lg">Other tasks</div>' : '';
      last = step;
      const id = laneId(t, i), d = Math.max(0, Math.min(2, num(t.depth) ?? 0));
      const bar = bars.map((b) => `<i class="rp-bar s-${b.st}" style="left:${pct(b.from, end)}%;width:${Math.max(0.4, pct(b.to, end) - pct(b.from, end))}%"></i>`).join('');
      const runs = rows(t.runs).map((r) => `<div class="rp-r1">${mark(stateOf(r.st))}<span>${sep([r.model, fmtS(r.sec), num(r.at) != null ? 'at ' + rel(r.at) : ''])}</span>` +
        `${r.reply ? `<p>${esc(r.reply)}</p>` : ''}${r.err ? `<pre class="rp-pre rp-err">${esc(r.err)}</pre>` : ''}` +
        // a turn's `think` is its count of thinking tokens (the run writer reads it from the model's usage)
        rows(r.turns).map((u) => `<div class="rp-u"><span class="rp-r">${sep([fmtS(u.sec), num(u.think) ? fmtK(u.think) + ' thinking tokens' : ''])}</span> ${esc(u.note || '')}` +
          // the writer builds a call's detail from its input pairs, so the pairs are shown only when there is none
          rows(u.calls).map((k) => `<div class="rp-c1">${logo(c, k.sys)}<code>${esc(k.sys || '')}</code> ${esc(k.label || '')} <span class="rp-sub">${sep([
            k.detail || list(k.in).map((p) => (Array.isArray(p) ? p.join('=') : String(p))).join(', '), k.out ? '→ ' + k.out : ''])}</span>` +
            `${k.err ? ` <span class="rp-errt">${esc(k.err)}</span>` : ''}${k.size != null ? `<span class="rp-r">${esc(fmtK(k.size))} B</span>` : ''}</div>`).join('') + '</div>').join('') + '</div>').join('');
      const qs = rows(t.qs).map((q) => `<div class="rp-q1"><b>${esc(q.q)}</b> → ${esc(q.res)}</div>`).join('');
      return group + det(id, 'rp-lane', `<span class="rp-ln" style="--d:${d}">${mark(stateOf(t.st))}<span>${esc(t.short || t.name || t.id)}</span></span>` +
        `<span class="rp-tr">${bar}</span>`, `<div class="rp-lx"><b>${esc(t.name || t.id)}</b>${runs || '<p class="rp-none">Not started</p>'}${qs}</div>`);
    }).join('');
    const now = tl.now != null ? `<i class="rp-now" style="--x:${pct(tl.now, end) / 100}"><b>now</b></i>` : '';
    return `<div class="rp-view">${stepList ? `<ol class="rp-steps">${stepList}</ol>` : ''}<div class="rp-chart"><div class="rp-axis"><span></span><span class="rp-tr">${ticks}</span></div>${lanes}${now}</div></div>`;
  }

  // runBlocks: the run card (a white card as wide as the pane): header with the views and the large view, counts,
  // overview, then the chosen view. since is set when the card stalled (stalledSince).
  function runBlocks(c, st, title, now, since) {
    const tl = timeline(c, now), n = runCounts(c), live = c.live === true, tasks = rows(c.tasks);
    const s = since ? 'wait' : live ? 'run' : n.fail ? 'fail' : 'done';
    const reads = Object.create(null); // keyed by the file's source names: no prototype to collide with
    // records read from each source; the run writer files memory saves and sent messages as "save" and "send"
    for (const t of tasks) for (const r of rows(t.runs)) for (const u of rows(r.turns)) for (const k of rows(u.calls)) if (k.sys && !/^(save|send)$/.test(k.sys)) reads[k.sys] = (reads[k.sys] || 0) + 1;
    const ran = live ? tl.now : Math.max(0, ...tl.lanes.flatMap((l) => l.bars.map((b) => b.to))); // seconds
    const tab = (v, l) => `<button type="button" role="tab" data-rp-tab="${v}" aria-selected="${st.tab === v}">${l}</button>`;
    const bigIcon = typeof ic === 'function' ? ic(st.big ? 'xmark' : 'maximize') : st.big ? '×' : '+';
    return [
      { k: 'h', html: `<div class="rp-rh">${mark(s)}<b class="rp-rt">${esc(title || c.title || 'Run')}</b>` +
        `<span class="rp-rs">${esc(since ? 'No update since ' + since : live ? 'live' : 'ended')}</span>` +
        `<span class="rp-tabs" role="tablist">${tab('timeline', 'Timeline')}${tab('memory', 'Memory')}</span>` +
        `<button type="button" class="rp-x" data-rp-big title="${st.big ? 'Back to the chat' : 'Open a large view'}">${bigIcon}</button></div>` },
      ...(c.note ? [{ k: 'n', html: `<p class="rp-rn">${esc(c.note)}</p>` }] : []),
      { k: 'ct', html: `<div class="rp-counts">${[['done', 'done'], ['run', 'running'], ['open', 'open'], ['wait', 'not started'], ['fail', 'failed']]
        .filter(([k]) => k !== 'fail' || n.fail).map(([k, l]) => `<span>${mark(k)}<b>${n[k]}</b> ${l}</span>`).join('')}</div>` },
      { k: 'ov', html: `<div class="rp-ov">${sep(['Run time ' + fmtS(ran), plural(tasks.length, 'task'),
        c.base ? `${c.base.label || 'Base'}: ${fmtK(c.base.rows)} rows, ${fmtK(c.base.tokens)} tokens` : '',
        ...Object.entries(reads).map(([k, v]) => `${k} ${plural(v, 'read')}`), plural(list(c.memory).length, 'memory row')])}</div>` },
      { k: 'v:' + st.tab, html: runView(c, tl, st.tab) },
    ];
  }

  // stalledSince: the local time the card file last changed, when the card still says it is live but stopped
  // changing (st.stale, set by poll after STALE: its producer was killed); '' otherwise.
  const stalledSince = (st) => (st.stale ? new Date(Number(st.mtime) - st.skew).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

  // blocksOf: what the figure shows now, as keyed blocks for sync. A stalled card is drawn stopped: "No update since
  // <time>" in its pill or header, its running marks grey (.rp-stale), and a run card without its "now" line.
  function blocksOf(st, now) {
    const title = st.data.title, since = stalledSince(st), msg = st.err || st.bad;
    const c = since && st.card?.kind === 'run' ? { ...st.card, live: false } : st.card;
    const err = msg ? [{ k: 'er', html: `<p class="rp-msg${c ? ' rp-bad' : ''}">${esc(msg)}</p>` }] : [];
    if (!c) return err.length ? err : [{ k: 'ld', html: '<p class="rp-msg">Loading the replay card…</p>' }];
    if (c.kind === 'run') return [...err, { k: 'run', html: '<div class="rp-runc"><div class="rp-body"></div></div>', body: runBlocks(c, st, title, now, since) }];
    if (!isBench(c)) return [...err, { k: 'card', html: shell('details', 'rp-card', true), head: evalPill(c, title, since), body: evalBlocks(c, '') }];
    const sum = benchSummary(c);
    const head = `<span class="rp-st s-${sum.state}">${mark(sum.state)}${sum.done}/${sum.total} done</span><span class="rp-q">${esc(title || c.title || 'Benchmark')}</span>` +
      `<span class="rp-stats">${sep([since ? 'No update since ' + since : '', plural(sum.turns, 'turn'), plural(sum.tools, 'tool call'), sum.model])}</span>`;
    const cases = benchOrder(c).map(({ c: x, i }) => {
      const id = caseId(x, i);
      return { k: id, html: shell('details', 'rp-case', true), head: evalPill(x, '', since), body: evalBlocks(x, id + '/') };
    });
    return [...err, { k: 'card', html: shell('details', 'rp-card rp-bench', true), head, body: cases }];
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

  // graphs paints the branch graph of every eval case on screen (comp-graph.js) into an SVG at the case's top left,
  // and has st.ro repaint it when the case changes size (a row opened, an email frame sized, a narrower pane).
  function graphs(st) {
    if (!window.CG) return;
    for (const host of st.root.querySelectorAll('.rp-card:not(.rp-bench), .rp-case')) {
      window.CG.paint(host, window.CG.svgFor(host), host.querySelector(':scope > .rp-body'));
      st.ro?.observe(host);
    }
  }

  // draw redraws the figure from st (the card, its errors, the open rows, the tab).
  const draw = (st) => {
    st.drawn = Date.now();
    st.dirty = false;
    st.root.classList.toggle('rp-stale', !!st.stale);
    sync(st.root, blocksOf(st, Date.now() + st.skew), st.open);
    fitMail(st.root);
    graphs(st);
  };

  // big moves the run card into a modal dialog above the chat (the large view) and back; the figure keeps a line.
  function big(st, on) {
    if (on && !st.big) {
      const d = document.createElement('dialog');
      d.className = 'rp-dlg';
      st.fig.append(Object.assign(document.createElement('p'), { className: 'rp-msg rp-away', textContent: 'Shown in the large view.' }));
      // in a pane's chat the large view is a tab beside it (web/parts/sidetabs.js); closing the tab brings the card back
      const tab = window.SIDETABS?.hold(st.root, { id: st.url, title: st.data.title || st.card?.title, icon: 'history', done: () => big(st, false) });
      if (tab) { st.big = tab; return draw(st); }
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

  // poll is one tick of the tail: HEAD the file, GET it only when X-Mtime moved, and return the wait before the next
  // tick (nextPoll; 0 stops). It does not draw: it sets st.dirty, and tick draws. The server's Date header corrects
  // the browser's clock for ages and the "now" line. st.err is a failed read: it clears at the next good HEAD, so a
  // blip (a panel restart, a laptop waking up) leaves no banner over a correct card. st.bad is a file that does not
  // parse: it stays until the file changes, because the same file is not fetched again.
  async function poll(st) {
    const now = () => Date.now() + st.skew;
    const setErr = (msg) => { if (st.err !== msg) { st.err = msg; st.dirty = true; } };
    try {
      const h = await fetch(st.url, { method: 'HEAD', cache: 'no-store' });
      const d = Date.parse(h.headers.get('Date') || '');
      if (d) st.skew = d - Date.now();
      if (!h.ok) {
        const age = now() - st.born, wait = h.status === 404 && age < FIRST ? FAST : nextPoll(false, age);
        setErr(h.status !== 404 ? `The card file can't be read (HTTP ${h.status}).` : wait ? `Waiting for the card file ${st.data.src}` : `No card file at ${st.data.src}.`);
        return wait;
      }
      setErr('');
      const m = h.headers.get('X-Mtime');
      if (m !== st.mtime) {
        const g = await fetch(st.url, { cache: 'no-store' });
        if (!g.ok) throw new Error(`HTTP ${g.status}`);
        const text = await g.text();
        st.mtime = m; // only once read: a failed GET is tried again at the next tick, a file that does not parse is not
        try { st.card = clipCard(JSON.parse(text)); st.bad = ''; } catch (e) { st.bad = `The card file is not valid JSON: ${e.message}`; }
        st.dirty = true;
      }
      const age = now() - Number(m), live = isLive(st.card), stale = live && age >= STALE;
      if (stale !== st.stale) { st.stale = stale; st.dirty = true; }
      if (live && !stale && st.card.kind === 'run' && Date.now() - st.drawn >= 5000) st.dirty = true; // the "now" line moves with the run
      return nextPoll(live, age);
    } catch (e) {
      setErr(`The card file could not be read: ${e.message || e}`);
      return nextPoll(isLive(st.card), now() - (Number(st.mtime) || st.born));
    }
  }

  // tick runs poll on its own timer and draws what changed, skipping (not stopping) while the figure is off the page
  // or the tab is hidden. A card the drawing chokes on is dropped with a note and the tail goes on at the slow pace,
  // so a corrected file is still picked up.
  async function tick(st) {
    if (st.dead) return;
    if (st.fig.isConnected && !document.hidden) {
      try {
        st.wait = await poll(st);
        if (st.dirty) draw(st);
      } catch (e) {
        st.card = null;
        st.bad = `The card could not be drawn: ${e.message || e}`;
        st.wait = SLOW;
        draw(st);
      }
    }
    if (!st.dead && st.wait) st.timer = setTimeout(() => tick(st), st.wait);
  }

  function mount(fig, data, ctx) {
    const src = window.CPC?.abs ? window.CPC.abs(data.src, ctx) : data.src;
    const root = Object.assign(document.createElement('div'), { className: 'rp' });
    const st = { fig, data, root, url: '/api/fs/raw?path=' + encodeURIComponent(src), open: new Set(data.open ? ['card'] : []), tab: 'timeline',
      big: null, mtime: null, card: null, err: '', bad: '', stale: false, dirty: false, born: Date.now(), skew: 0, timer: 0, drawn: 0,
      wait: FAST, dead: false };
    root.addEventListener('toggle', (e) => { // remember open rows by their stable id (the event does not bubble: capture)
      const id = e.target.dataset?.rid;
      if (id) (e.target.open ? st.open.add(id) : st.open.delete(id));
      if (e.target.open) fitMail(e.target); // an email in a row that was closed gets its width only now
    }, true);
    root.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-rp-tab]');
      if (tab) { st.tab = tab.dataset.rpTab; draw(st); } else if (e.target.closest('[data-rp-big]')) big(st, !st.big);
    });
    if (typeof ResizeObserver === 'function') {
      st.ro = new ResizeObserver((es) => {
        for (const e of es) if (e.target.isConnected) window.CG?.paint(e.target, window.CG.svgFor(e.target), e.target.querySelector(':scope > .rp-body'));
      });
    }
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
    st.ro?.disconnect();
    if (st.big) big(st, false);
  }

  if (typeof module === 'object') {
    module.exports = { clipCard, stateOf, isLive, nextPoll, runClock, lanesOf, timeline, markGroups, runCounts, rollup, caseId, toolId, laneId,
      evalCounts, benchSummary, benchOrder, fmtS, rel, fmtMoment, iconOf, isHand, mailHeight, pretty, codeOf, poll, blocksOf,
      FAST, SLOW, STALE, AFTER, FIRST };
  }
  if (typeof window === 'object') (window.CPC_PARTS ||= []).push(['replay', { mount, unmount }]);
}
