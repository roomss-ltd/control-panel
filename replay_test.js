// Tests for the cp:replay component's pure helpers (web/parts/comp-replay.js) and scripts/replay-frames.mjs.
// Run: node --test replay_test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const R = require('./web/parts/comp-replay.js');

const fixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'testdata/replay', name), 'utf8'));
// frame writes one frame of a fixture with the real script and reads it back.
function frame(name, n) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-'));
  const out = path.join(dir, 'card.json');
  execFileSync(process.execPath, [path.join(__dirname, 'scripts/replay-frames.mjs'), path.join(__dirname, 'testdata/replay', name), out, '--frame', String(n)]);
  const card = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepStrictEqual(fs.readdirSync(dir), ['card.json'], 'the temporary file was renamed away');
  return card;
}

test('clipCard cuts strings and lists to the producer limits, by field name', () => {
  const long = (n) => 'x'.repeat(n);
  const many = (n, f) => Array.from({ length: n }, f);
  // an eval card: the eval writer's own table (rewind/eval_snap.py _MOST and _MOST_ITEMS)
  const c = R.clipCard({
    kind: 'eval', title: long(700), moment: long(90), step: long(300), alerts: many(50, () => long(500)),
    turns: many(90, () => ({ say: long(700), reasoning: long(5000), note: long(400),
      tools: many(45, () => ({ label: long(300), name: long(100), input: long(30000), output: long(30000), calls: many(45, () => ({ name: 'x' })) })) })),
    output: many(20, () => ({ html: long(70000), text: 'hi', subject: long(300), to: long(300), from: long(100), address: long(300) })),
    context: many(100, () => ({ label: 'p', text: long(7000) })),
    cases: many(70, () => ({ state: 'done', title: long(700) })),
    custom: long(30000),
  });
  const len = (s) => s.length;
  assert.deepStrictEqual([c.title, c.moment, c.step].map(len), [600, 60, 200]);
  assert.strictEqual(c.alerts.length, 40);
  assert.strictEqual(c.alerts[0].length, 400);
  assert.ok(c.alerts[0].endsWith('…'));
  assert.strictEqual(c.turns.length, 80);
  const t = c.turns[0];
  assert.deepStrictEqual([t.say, t.reasoning, t.note].map(len), [600, 4000, 300]);
  assert.strictEqual(t.tools.length, 40);
  assert.deepStrictEqual([t.tools[0].label, t.tools[0].name, t.tools[0].input, t.tools[0].output].map(len), [200, 80, 6000, 6000],
    'a tool output string is not the output list');
  assert.strictEqual(t.tools[0].calls.length, 40);
  assert.strictEqual(c.output.length, 12);
  const o = c.output[0];
  assert.deepStrictEqual([o.html, o.subject, o.to, o.from, o.address].map(len), [60000, 200, 200, 80, 200]);
  assert.strictEqual(o.text, 'hi');
  assert.strictEqual(c.context.length, 80);
  assert.strictEqual(c.context[0].text.length, 6000);
  assert.strictEqual(c.cases.length, 60);
  assert.strictEqual(c.cases[0].title.length, 600, 'a benchmark\'s cases take the eval table too');
  assert.strictEqual(c.custom.length, 20000, 'a field the table does not name gets the default');
  // a run card: what the run writer cuts, and the defaults; its task names and turn notes keep their length
  const r = R.clipCard({ kind: 'run', tasks: [{ name: long(110), runs: [{ err: long(20000), turns: [{ note: long(800),
    calls: many(45, () => ({ out: long(300), in: [['k', long(30000)]] })) }] }] }] });
  const run = r.tasks[0].runs[0];
  assert.strictEqual(r.tasks[0].name.length, 110);
  assert.strictEqual(run.err.length, 19000);
  assert.strictEqual(run.turns[0].note.length, 800);
  assert.strictEqual(run.turns[0].calls.length, 45);
  assert.strictEqual(run.turns[0].calls[0].out.length, 200);
  assert.strictEqual(run.turns[0].calls[0].in[0][1].length, 20000);
  assert.deepStrictEqual(R.clipCard({ n: 3, b: true, z: null }), { n: 3, b: true, z: null });
  // a field named like a prototype member gets the default, not Object's own function
  const proto = R.clipCard(JSON.parse(`{"kind":"eval","constructor":"${long(30000)}","toString":[${'1,'.repeat(1500)}1]}`));
  assert.strictEqual(proto.constructor.length, 20000);
  assert.strictEqual(proto.toString.length, 1000);
});

test('stateOf maps every producer state word to one of the looks', () => {
  const cases = { running: 'run', rewinding: 'run', run: 'run', waiting: 'wait', wait: 'wait', done: 'done', pass: 'done',
    error: 'fail', fail: 'fail', failed: 'fail', partly: 'part', open: 'open', '': 'wait', undefined: 'wait', nonsense: 'wait', RUNNING: 'run',
    constructor: 'wait', toString: 'wait', __proto__: 'wait' };
  for (const [k, v] of Object.entries(cases)) assert.strictEqual(R.stateOf(k === 'undefined' ? undefined : k), v, k);
});

test('isLive follows the card kind', () => {
  for (const s of ['waiting', 'rewinding', 'running']) assert.ok(R.isLive({ kind: 'eval', state: s }), s);
  for (const s of ['done', 'error', 'pass', 'partly', 'fail']) assert.ok(!R.isLive({ kind: 'eval', state: s }), s);
  assert.ok(R.isLive({ kind: 'eval', cases: [{ state: 'pass' }, { state: 'running' }] }));
  assert.ok(!R.isLive({ kind: 'eval', cases: [{ state: 'pass' }, { state: 'fail' }] }));
  assert.ok(R.isLive({ kind: 'run', live: true }));
  assert.ok(!R.isLive({ kind: 'run', live: 'yes' }));
  assert.ok(!R.isLive(null));
});

test('nextPoll: fast while live, slow for ten minutes after the last change, then stop', () => {
  assert.strictEqual(R.nextPoll(true, 500), R.FAST);
  assert.strictEqual(R.nextPoll(true, R.STALE + 1), R.SLOW, 'a live card nobody rewrites is stale');
  assert.strictEqual(R.nextPoll(false, 0), R.SLOW);
  assert.strictEqual(R.nextPoll(false, R.AFTER - 1), R.SLOW);
  assert.strictEqual(R.nextPoll(false, R.AFTER), 0);
  assert.strictEqual(R.nextPoll(true, NaN), R.FAST);
  assert.deepStrictEqual([R.FAST, R.SLOW, R.AFTER], [1000, 20000, 600000]);
});

test('runClock: seconds from the run\'s zero, by origin, else a dated started mark, else createdAt', () => {
  const wall = 1795528800000 + 90e3; // 90 s after a zero at 1795528800 s
  assert.strictEqual(R.runClock({ origin: 1795528800, createdAt: 1, steps: [] }, wall), 90, 'origin is epoch seconds');
  const started = { createdAt: 1, steps: [{ label: 'Read', at: 2 }, { icon: 'started', at: 10, when: '2026-11-24T14:00:10Z' }] };
  assert.strictEqual(R.runClock(started, Date.parse('2026-11-24T14:01:40Z')), 100, 'the mark\'s wall time less its at');
  const undated = { createdAt: 1795528800000 - 5e3, steps: [{ label: 'Started', at: 0, when: '24 Nov, 14:00' }] };
  assert.strictEqual(R.runClock(undated, wall), 95, 'a mark without a full date falls back to createdAt');
  assert.strictEqual(R.runClock({ createdAt: wall }, wall), 0);
});

test('timeline: bars, steps, the now line and the axis end, in seconds from the zero', () => {
  // the run writer's shape: every at is seconds from the zero, sec is seconds, only createdAt is epoch ms
  const created = 1795528800000;
  const card = { kind: 'run', live: true, createdAt: created,
    steps: [{ label: 'a', at: 1, tasks: [1] }, { label: 'b', at: null, tasks: [] }],
    tasks: [{ id: 1, depth: 0, st: 'done', runs: [{ st: 'done', at: 2, sec: 3 }] },
      { id: 2, depth: 0, st: 'run', runs: [{ st: 'run', at: 4, sec: 1 }] }] };
  const t = R.timeline(card, created + 20e3);
  assert.strictEqual(t.now, 20, 'clocked from createdAt');
  assert.deepStrictEqual(t.lanes[0].bars, [{ from: 2, to: 5, st: 'done' }]);
  assert.deepStrictEqual(t.lanes[1].bars, [{ from: 4, to: 20, st: 'run' }], 'a running bar reaches the now line');
  assert.deepStrictEqual(t.steps, [{ n: 1, at: 1 }, { n: 2, at: null }]);
  assert.strictEqual(t.end, 20);
  const late = R.timeline({ ...card, createdAt: created + 18e3, tasks: [{ id: 2, st: 'run', runs: [{ st: 'run', at: 4, sec: 30 }] }] }, created + 20e3);
  assert.strictEqual(late.now, 34, 'a writer started after the run never puts the now line before a running bar\'s end');
  const ended = R.timeline({ ...card, live: false }, created + 20e3);
  assert.strictEqual(ended.now, null);
  assert.deepStrictEqual(ended.lanes[1].bars, [{ from: 4, to: 5, st: 'run' }]);
  assert.strictEqual(ended.end, 5);
  // the fixture, as the run writer writes it: the axis spans its runs, not epoch time
  const run = fixture('run.json'), f = R.timeline(run, Date.now());
  assert.strictEqual(f.end, 2000);
  assert.ok(f.lanes.every((l) => l.bars.every((b) => b.from >= 0 && b.to <= 2000)));
  assert.deepStrictEqual(R.rel(-40), '−40s');
  assert.deepStrictEqual(R.rel(185), '+3m 05s');
});

test('markGroups: step marks too close to tell apart share one mark', () => {
  const steps = [{ n: 1, at: 0 }, { n: 2, at: 2 }, { n: 3, at: 50 }, { n: 4, at: null }, { n: 5, at: 100 }];
  assert.deepStrictEqual(R.markGroups(steps, 100), [{ p: 0, ns: [1, 2] }, { p: 50, ns: [3] }, { p: 100, ns: [5] }]);
});

test('iconOf: the run writer\'s icon names become a logo or a panel icon, never the raw name', () => {
  const sprite = fs.readFileSync(path.join(__dirname, 'web/icons.js'), 'utf8');
  const c = { logos: { appfolio: 'data:image/svg+xml;base64,PHN2Zy8+' } };
  assert.deepStrictEqual(R.iconOf(c, 'L:appfolio'), { src: c.logos.appfolio });
  assert.deepStrictEqual(R.iconOf(c, 'L:gmail'), { icon: 'message-text' }, 'a logo the card does not carry');
  for (const name of ['appfolio', 'gmail', 'plug', 'spark', 'users', 'mail', 'clock', 'drive', 'cal', 'voice', 'home', 'file', 'chat', 'key', 'tool', 'coin', 'phone', 'list', 'tune', 'q']) {
    const { icon } = R.iconOf({}, name);
    assert.ok(icon && sprite.includes(`'${icon}':`), `${name} → ${icon} is in the panel's icon set`);
  }
  assert.deepStrictEqual(R.iconOf(c, 'nonsense'), { icon: null });
  for (const name of ['constructor', 'toString', '__proto__', 'L:hasOwnProperty']) assert.deepStrictEqual(R.iconOf(c, name), { icon: null }, name);
  assert.deepStrictEqual(R.iconOf({ logos: { x: 'javascript:alert(1)' } }, 'L:x'), { icon: null }, 'only data: images');
  const run = fixture('run.json');
  assert.ok(run.steps.every((s) => R.iconOf(run, s.icon).src || R.iconOf(run, s.icon).icon), 'every fixture icon resolves');
});

test('isHand: a routed note, by its text or its receiver; the channel is a fallback', () => {
  assert.ok(R.isHand({ text: '[Routed from task 4120] booked', to: 'Email to x' }));
  assert.ok(R.isHand({ text: 'booked', to: 'task 4127', channel: 'email' }));
  assert.ok(R.isHand({ text: 'booked', channel: 'note' }));
  assert.ok(!R.isHand({ text: 'Your engineer is booked.', to: 'Sms to +1 555 0100', channel: 'sms' }));
  const out = fixture('eval-case.json').output;
  assert.deepStrictEqual(out.map(R.isHand), [false, false, true], 'the fixture\'s routed note is a hand-off');
});

test('mailHeight: a narrower frame is taller, within bounds', () => {
  const wide = R.mailHeight(300, 6, 1000), chat = R.mailHeight(300, 6, 600), phone = R.mailHeight(300, 6, 320);
  assert.ok(wide < chat && chat < phone, `${wide} ${chat} ${phone}`);
  assert.ok(R.mailHeight(1e6, 0, 600) <= 640);
});

test('lanesOf puts each step\'s tasks, with their children, under it; the rest last', () => {
  const card = { steps: [{ tasks: ['b'] }, { tasks: ['a', 'missing'] }],
    tasks: [{ id: 'a', depth: 0 }, { id: 'a1', depth: 1 }, { id: 'a11', depth: 2 }, { id: 'b', depth: 0 }, { id: 'b1', depth: 1 }, { id: 'c', depth: 0 }] };
  assert.deepStrictEqual(R.lanesOf(card).map((l) => `${l.task.id}@${l.step}`), ['b@0', 'b1@0', 'a@1', 'a1@1', 'a11@1', 'c@null']);
  const run = fixture('run.json');
  assert.strictEqual(R.lanesOf(run).length, run.tasks.length, 'every task gets one lane');
  assert.deepStrictEqual(R.runCounts(run), { done: 11, run: 0, open: 1, wait: 1, fail: 1, part: 0 });
});

test('benchmark: summary, and failed cases first once it has ended', () => {
  const b = fixture('eval-bench.json');
  const s = R.benchSummary(b);
  assert.deepStrictEqual([s.done, s.total, s.turns, s.tools, s.model, s.state], [4, 4, 7, 9, 'example-model-large', 'fail']);
  const dirs = (xs) => xs.map((x) => x.c.runDir.split('/').pop());
  assert.deepStrictEqual(dirs(R.benchOrder(b)), ['bench-02', 'bench-01', 'bench-03', 'bench-04']);
  const live = frame('eval-bench.json', 3);
  assert.ok(R.isLive(live));
  assert.deepStrictEqual(dirs(R.benchOrder(live)), ['bench-01', 'bench-02', 'bench-03', 'bench-04'], 'file order while it runs');
});

test('row ids stay the same rows from frame to frame', () => {
  const ids = (card, pre = '') => new Map((card.turns || []).flatMap((t, i) => (t.tools || []).map((x, j) => [R.toolId(pre, i, j), x.label + x.input])));
  const early = frame('eval-case.json', 2), done = frame('eval-case.json', -1);
  assert.strictEqual(early.state, 'running');
  assert.strictEqual(done.state, 'pass');
  assert.ok(early.turns.length < done.turns.length, 'the later frame has more turns');
  const a = ids(early), b = ids(done);
  for (const [id, what] of a) assert.strictEqual(b.get(id), what, id);
  const bench = [frame('eval-bench.json', 2), frame('eval-bench.json', -1)];
  const byTitle = (card) => new Map(card.cases.map((c, i) => [c.title, R.caseId(c, i)]));
  assert.deepStrictEqual(byTitle(bench[0]), byTitle(bench[1]));
  assert.strictEqual(new Set(byTitle(bench[1]).values()).size, bench[1].cases.length, 'every case of a benchmark has its own id (each one\'s run is 1)');
  const lanes = (card) => R.lanesOf(card).map((l, i) => R.laneId(l.task, i));
  assert.deepStrictEqual(lanes(frame('run.json', 0)).sort(), lanes(frame('run.json', -1)).sort());
});

test('replay-frames moves only createdAt to now; a run card\'s times stay seconds from its zero', () => {
  const run = fixture('run.json');
  const before = Date.now(), mid = frame('run.json', 4), after = Date.now();
  assert.strictEqual(mid.live, true);
  assert.ok(!('__at' in mid) && !('origin' in mid));
  const T = 0.45 * 2000; // frame 4 of 10 over the fixture's 2,000 s
  assert.ok(mid.createdAt >= before - T * 1000 && mid.createdAt <= after - T * 1000, 'createdAt is T seconds ago');
  const t = R.timeline(mid, Date.now());
  assert.ok(Math.abs(t.now - T) < 5, `the now line is at the frame's moment (${t.now})`);
  assert.ok(t.now <= t.end);
  assert.ok(mid.tasks.some((x) => x.st === 'wait'), 'later tasks have not started');
  assert.ok(mid.tasks.some((x) => x.st === 'run'), 'a task is running');
  assert.deepStrictEqual(mid.steps.map((s) => s.label), run.steps.map((s) => s.label), 'steps keep their numbers');
  assert.ok(mid.steps.some((s, i) => s.at == null && run.steps[i].at != null), 'a step not reached yet has no time');
  for (const [i, s] of mid.steps.entries()) if (s.at != null) assert.strictEqual(s.at, run.steps[i].at, 'relative times stay as written');
  const last = frame('run.json', -1);
  assert.strictEqual(last.live, false);
  assert.deepStrictEqual(last.tasks, run.tasks);
  assert.deepStrictEqual(last.memory, run.memory);
  assert.deepStrictEqual(last.steps, run.steps);
});

test('formatting helpers', () => {
  assert.deepStrictEqual([0.4, 12.7, 185, 3725, null].map(R.fmtS), ['0.4s', '12s', '3m 05s', '1h 02m', '']);
  assert.strictEqual(R.fmtMoment('2026-11-24T14:00:00Z'), 'Nov 24, 14:00 UTC');
  assert.strictEqual(R.fmtMoment(Date.parse('2026-11-24T14:00:00Z')), 'Nov 24, 14:00 UTC');
  assert.strictEqual(R.fmtMoment('Nov 24, 14:00 UTC'), 'Nov 24, 14:00 UTC', 'the eval writer\'s own words, as written');
  assert.strictEqual(R.fmtMoment('24 Nov, 14:00'), '24 Nov, 14:00', 'no year: not read as 2001');
  assert.strictEqual(R.fmtMoment('last Tuesday'), 'last Tuesday');
  assert.strictEqual(R.pretty('{"a":1}'), '{\n  "a": 1\n}');
  assert.strictEqual(R.pretty('not json'), 'not json');
  assert.strictEqual(R.codeOf('{"code":"print(1)"}'), 'print(1)');
  assert.strictEqual(R.codeOf({ code: 'x = 1' }), 'x = 1');
  assert.strictEqual(R.codeOf('print(1)'), null);
});

test('the spec has the fields the component registry reads and its examples fit the schema', () => {
  const s = JSON.parse(fs.readFileSync(path.join(__dirname, 'web/components/replay.json'), 'utf8'));
  assert.strictEqual(s.name, 'replay');
  assert.strictEqual(s.body, 'json');
  assert.ok(s.live && s.wide && s.summary && s.title);
  assert.ok(s.when.length >= 2 && s.when.length <= 5 && s.avoid.length >= 1 && s.avoid.length <= 3);
  assert.ok(s.examples.length >= 1);
  const re = new RegExp(s.schema.properties.src.pattern);
  for (const ex of s.examples) {
    assert.ok(re.test(ex.src), ex.src);
    assert.ok(Object.keys(ex).every((k) => k in s.schema.properties), 'no extra fields');
    assert.ok(JSON.stringify(ex).length <= s.maxBytes);
  }
});

test('the fixtures carry no real-looking contact data', () => {
  const all = ['eval-case.json', 'eval-bench.json', 'run.json'].map((n) => fs.readFileSync(path.join(__dirname, 'testdata/replay', n), 'utf8')).join('\n');
  for (const m of all.matchAll(/[\w.+-]+@([\w-]+\.)+\w+/g)) assert.match(m[0], /@example\.com$/, m[0]);
  for (const m of all.matchAll(/\+1 \d{3} \d{4}/g)) assert.match(m[0], /^\+1 555 01\d\d$/, m[0]);
});

// The drawing needs lib.js's esc; poll and blocksOf touch no DOM, so node drives them.
globalThis.esc = require('./web/lib.js').esc;
const flat = (bs) => bs.map((b) => b.html + (b.head || '') + flat(b.body || [])).join('');
const card = (st) => flat(R.blocksOf({ data: {}, err: '', bad: '', stale: false, tab: 'timeline', big: null, skew: 0, mtime: '0', ...st }, Date.now()));

test('blocksOf draws malformed cards instead of throwing, and prints no prototype member', () => {
  const bad = [
    { kind: 'eval', state: 'running', setup: {}, alerts: 'x', context: [null, 3], input: 'hi', output: 'x', turns: [null, { tools: 'x' }, { tools: [null, { calls: 'y' }] }] },
    { kind: 'eval', cases: [null, { turns: 'x', state: 'constructor' }, 7] },
    { kind: 'run', live: true, createdAt: 'x', steps: 'x', tasks: [null, { runs: 'x', qs: 3 }, { runs: [null, { turns: [null, { calls: [null, { sys: 'toString', in: 'x' }] }] }] }], memory: {} },
    { kind: 'run', steps: [null, { icon: 'constructor', tasks: 'x' }, { icon: 'L:toString' }], logos: 'x', base: 'x' },
  ];
  for (const c of bad) {
    const html = card({ card: R.clipCard(c) });
    assert.ok(html.length > 0);
    assert.doesNotMatch(html, /native code|\[object /, JSON.stringify(c));
  }
  const memory = card({ card: R.clipCard(bad[2]), tab: 'memory' });
  assert.match(memory, /No memory rows yet/);
});

test('every fixture draws, in both run views, with a step answer and no raw icon name', () => {
  for (const n of ['eval-case.json', 'eval-bench.json']) assert.match(card({ card: R.clipCard(fixture(n)) }), /rp-card/);
  const run = R.clipCard(fixture('run.json')), html = card({ card: run });
  assert.match(html, /<span class="rp-sd">41 threads read\.\n6 need an answer/, 'a step\'s answer is kept whole, line breaks included');
  for (const s of run.steps) assert.ok(!html.includes(`>${s.icon}<`), s.icon);
  assert.match(card({ card: run, tab: 'memory' }), /<table class="rp-mem">/);
});

test('an eval case is a branch graph: a main lane through its rows, a side lane per turn\'s tool calls', () => {
  const html = card({ card: R.clipCard(fixture('eval-case.json')) });
  const nodes = [...html.matchAll(/data-cg="([a-z]+) (\d) ([a-z])"/g)].map((m) => m.slice(1).join(' '));
  // Rewind, Input, Context, four turns (2, 1, 3 and 1 tool calls), Messages, Hand-offs, and the graded outcome last
  assert.deepStrictEqual(nodes, [
    'done 0 t', 'done 0 t', 'done 0 t',
    'done 0 t', 'done 1 s', 'done 1 s', 'done 0 t', 'done 1 s', 'done 0 t', 'done 1 s', 'done 1 s', 'done 1 s', 'done 0 t', 'done 1 s',
    'done 0 t', 'done 0 t', 'done 0 o']);
  assert.match(html, /<div class="rp-oc s-done"><span class="rp-h" data-cg="done 0 o">Pass<\/span><span class="rp-sub">47s<\/span><\/div>/);
  // a running case: its running turn and tool call, and a hollow outcome still to come
  const live = card({ card: R.clipCard({ kind: 'eval', state: 'running', setup: [{ state: 'done' }, { state: 'running' }],
    turns: [{ state: 'done', tools: [{ state: 'done' }] }, { state: 'running', tools: [{ state: 'fail' }, { state: 'running' }] }] }) });
  assert.deepStrictEqual([...live.matchAll(/data-cg="([^"]+)"/g)].map((m) => m[1]),
    ['run 0 t', 'done 0 t', 'done 1 s', 'run 0 t', 'fail 1 s', 'run 1 s', 'wait 0 o']);
  assert.match(live, /data-cg="wait 0 o">Outcome<\/span><span class="rp-sub">pending/);
  assert.deepStrictEqual([R.rollup([]), R.rollup(['wait', 'wait']), R.rollup(['done', 'wait']), R.rollup(['done', 'fail', 'run'])], ['done', 'wait', 'run', 'fail']);
});

test('a live card nobody rewrites is drawn stalled: no "Running", no now line', () => {
  const t0 = Date.parse('2026-11-24T14:00:00Z');
  const ev = R.clipCard({ kind: 'eval', state: 'running', progress: 0.5, step: 'Turn 2', turns: [{ state: 'running', tools: [] }] });
  const live = card({ card: ev, mtime: String(t0) });
  assert.match(live, /Running/);
  assert.match(live, /rp-prog/);
  const stalled = card({ card: ev, mtime: String(t0), stale: true });
  assert.match(stalled, /No update since/);
  assert.doesNotMatch(stalled, /Running|rp-prog/);
  const run = R.clipCard({ kind: 'run', live: true, createdAt: t0, tasks: [{ id: 1, st: 'run', runs: [{ st: 'run', at: 0, sec: 5 }] }] });
  assert.match(card({ card: run, mtime: String(t0) }), /rp-now/);
  const sr = card({ card: run, mtime: String(t0), stale: true });
  assert.doesNotMatch(sr, /rp-now|>live</);
  assert.match(sr, /No update since/);
  const bench = R.clipCard({ kind: 'eval', cases: [{ state: 'pass' }, { state: 'running' }] });
  assert.match(card({ card: bench, mtime: String(t0), stale: true }), /No update since/);
});

// fakeFetch answers HEAD with the file's mtime (or a failure from `fail`) and GET with its text; it counts GETs.
function fakeFetch(file) {
  return async (url, o) => {
    if (o?.method === 'HEAD') {
      const f = file.fail?.shift();
      if (f === 'reject') throw new TypeError('Failed to fetch');
      if (f) return { ok: false, status: f, headers: new Headers() };
      return { ok: true, status: 200, headers: new Headers({ 'X-Mtime': String(file.mtime) }) };
    }
    file.gets++;
    const g = file.getFail?.shift();
    if (g) return { ok: false, status: g, headers: new Headers(), text: async () => '' };
    return { ok: true, status: 200, headers: new Headers(), text: async () => file.text };
  };
}
const newSt = (born = Date.now()) => ({ url: '/api/fs/raw?path=x', data: { src: '~/x.json' }, skew: 0, born, mtime: null, card: null, err: '', bad: '', stale: false, drawn: 0 });

test('poll: a failed read clears at the next good HEAD, even when the file did not change', async () => {
  const real = globalThis.fetch;
  const file = { mtime: Date.now() - 1000, text: JSON.stringify({ kind: 'eval', state: 'pass', turns: [] }), gets: 0, fail: [] };
  globalThis.fetch = fakeFetch(file);
  try {
    const st = newSt();
    await R.poll(st);
    assert.strictEqual(st.card.state, 'pass');
    assert.strictEqual(st.err, '');
    for (const f of ['reject', 502, 401]) {
      file.fail = [f];
      st.dirty = false;
      await R.poll(st);
      assert.ok(st.err && st.dirty, `${f}: the failure is shown`);
      st.dirty = false;
      await R.poll(st);
      assert.strictEqual(st.err, '', `${f}: the next good HEAD clears it`);
      assert.ok(st.dirty, `${f}: and redraws`);
    }
    assert.strictEqual(file.gets, 1, 'the unchanged file is not fetched again');
    // a GET that fails is tried again at the next tick
    file.mtime += 1000;
    file.getFail = [500];
    await R.poll(st);
    assert.match(st.err, /HTTP 500/);
    await R.poll(st);
    assert.strictEqual(st.err, '');
    assert.strictEqual(file.gets, 3);
    // a file that does not parse keeps its note until the file changes, and is not fetched again meanwhile
    file.mtime += 1000;
    file.text = '{"kind":';
    await R.poll(st);
    await R.poll(st);
    assert.match(st.bad, /not valid JSON/);
    assert.strictEqual(file.gets, 4);
    assert.strictEqual(st.card.state, 'pass', 'the last good card stays under the note');
    file.mtime += 1000;
    file.text = JSON.stringify({ kind: 'eval', state: 'fail', turns: [] });
    await R.poll(st);
    assert.strictEqual(st.bad, '');
    assert.strictEqual(st.card.state, 'fail');
  } finally {
    globalThis.fetch = real;
  }
});

test('poll: a missing card file is looked for every second for a minute, then every 20 s', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = fakeFetch({ fail: [404, 404, 404] });
  try {
    const fresh = newSt();
    assert.strictEqual(await R.poll(fresh), R.FAST);
    assert.match(fresh.err, /Waiting for the card file/);
    assert.strictEqual(await R.poll(newSt(Date.now() - R.FIRST - 1000)), R.SLOW);
    const old = newSt(Date.now() - R.AFTER - 1000);
    assert.strictEqual(await R.poll(old), 0);
    assert.match(old.err, /No card file/);
  } finally {
    globalThis.fetch = real;
  }
});

test('poll: a live card that stops changing turns stalled, and polls slowly', async () => {
  const real = globalThis.fetch;
  const file = { mtime: Date.now() - R.STALE - 5000, text: JSON.stringify({ kind: 'eval', state: 'running', turns: [] }), gets: 0 };
  globalThis.fetch = fakeFetch(file);
  try {
    const st = newSt();
    assert.strictEqual(await R.poll(st), R.SLOW);
    assert.strictEqual(st.stale, true);
    file.mtime = Date.now();
    st.dirty = false;
    assert.strictEqual(await R.poll(st), R.FAST);
    assert.strictEqual(st.stale, false);
    assert.ok(st.dirty, 'a producer that comes back redraws the card live');
  } finally {
    globalThis.fetch = real;
  }
});
