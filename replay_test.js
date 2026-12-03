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
  const c = R.clipCard({
    kind: 'eval', alerts: Array.from({ length: 50 }, () => long(500)),
    turns: Array.from({ length: 90 }, () => ({ tools: [{ input: long(30000), output: long(30000) }] })),
    output: Array.from({ length: 20 }, () => ({ html: long(70000), text: 'hi' })),
    context: Array.from({ length: 100 }, () => ({ label: 'p' })),
    cases: Array.from({ length: 70 }, () => ({ state: 'done' })),
  });
  assert.strictEqual(c.alerts.length, 40);
  assert.strictEqual(c.alerts[0].length, 400);
  assert.ok(c.alerts[0].endsWith('…'));
  assert.strictEqual(c.turns.length, 80);
  assert.strictEqual(c.turns[0].tools[0].output.length, 20000, 'a tool output string is not the output list');
  assert.strictEqual(c.output.length, 12);
  assert.strictEqual(c.output[0].html.length, 60000);
  assert.strictEqual(c.output[0].text, 'hi');
  assert.strictEqual(c.context.length, 80);
  assert.strictEqual(c.cases.length, 60);
  const r = R.clipCard({ kind: 'run', tasks: [{ runs: [{ err: long(20000), turns: [{ calls: [{ out: long(300), in: [['k', long(30000)]] }] }] }] }] });
  assert.strictEqual(r.tasks[0].runs[0].err.length, 19000);
  assert.strictEqual(r.tasks[0].runs[0].turns[0].calls[0].out.length, 200);
  assert.strictEqual(r.tasks[0].runs[0].turns[0].calls[0].in[0][1].length, 20000);
  assert.deepStrictEqual(R.clipCard({ n: 3, b: true, z: null }), { n: 3, b: true, z: null });
});

test('stateOf maps every producer state word to one of the looks', () => {
  const cases = { running: 'run', rewinding: 'run', run: 'run', waiting: 'wait', wait: 'wait', done: 'done', pass: 'done',
    error: 'fail', fail: 'fail', failed: 'fail', partly: 'part', open: 'open', '': 'wait', undefined: 'wait', nonsense: 'wait', RUNNING: 'run' };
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

test('runZero: origin, else the started mark, else createdAt', () => {
  assert.strictEqual(R.runZero({ origin: 5, createdAt: 1, steps: [{ label: 'Started', at: 3 }] }), 5);
  assert.strictEqual(R.runZero({ createdAt: 1, steps: [{ label: 'Read', at: 2 }, { icon: 'started', at: 3 }] }), 3);
  assert.strictEqual(R.runZero({ createdAt: 1, steps: [{ label: 'Read', at: 2 }] }), 1);
});

test('timeline: bars, steps, the now line and the axis end, in ms from the zero', () => {
  const card = { kind: 'run', live: true, origin: 10000, createdAt: 0,
    steps: [{ label: 'a', at: 11000, tasks: ['t1'] }],
    tasks: [{ id: 't1', depth: 0, st: 'done', runs: [{ st: 'done', at: 12000, sec: 3 }] },
      { id: 't2', depth: 0, st: 'run', runs: [{ st: 'run', at: 14000, sec: 1 }] }] };
  const t = R.timeline(card, 30000);
  assert.strictEqual(t.zero, 10000);
  assert.strictEqual(t.now, 20000);
  assert.deepStrictEqual(t.lanes[0].bars, [{ from: 2000, to: 5000, st: 'done' }]);
  assert.deepStrictEqual(t.lanes[1].bars, [{ from: 4000, to: 20000, st: 'run' }], 'a running bar reaches the now line');
  assert.deepStrictEqual(t.steps, [{ n: 1, at: 1000 }]);
  assert.strictEqual(t.end, 20000);
  const ended = R.timeline({ ...card, live: false }, 30000);
  assert.strictEqual(ended.now, null);
  assert.deepStrictEqual(ended.lanes[1].bars, [{ from: 4000, to: 5000, st: 'run' }]);
  assert.strictEqual(ended.end, 5000);
});

test('lanesOf puts each step\'s tasks, with their children, under it; the rest last', () => {
  const card = { steps: [{ tasks: ['b'] }, { tasks: ['a', 'missing'] }],
    tasks: [{ id: 'a', depth: 0 }, { id: 'a1', depth: 1 }, { id: 'a11', depth: 2 }, { id: 'b', depth: 0 }, { id: 'b1', depth: 1 }, { id: 'c', depth: 0 }] };
  assert.deepStrictEqual(R.lanesOf(card).map((l) => `${l.task.id}@${l.step}`), ['b@0', 'b1@0', 'a@1', 'a1@1', 'a11@1', 'c@null']);
  const run = fixture('run.json');
  assert.strictEqual(R.lanesOf(run).length, run.tasks.length, 'every task gets one lane');
  assert.deepStrictEqual(R.runCounts(run), { done: 9, run: 0, open: 1, wait: 1, fail: 1, part: 0 });
});

test('benchmark: summary, and failed cases first once it has ended', () => {
  const b = fixture('eval-bench.json');
  const s = R.benchSummary(b);
  assert.deepStrictEqual([s.done, s.total, s.turns, s.tools, s.model, s.state], [4, 4, 7, 9, 'example-model-large', 'fail']);
  assert.deepStrictEqual(R.benchOrder(b).map((x) => x.c.run), ['bench-02', 'bench-01', 'bench-03', 'bench-04']);
  const live = frame('eval-bench.json', 3);
  assert.ok(R.isLive(live));
  assert.deepStrictEqual(R.benchOrder(live).map((x) => x.c.run), ['bench-01', 'bench-02', 'bench-03', 'bench-04'], 'file order while it runs');
});

test('row ids stay the same rows from frame to frame', () => {
  const ids = (card, pre = '') => new Map((card.turns || []).flatMap((t, i) => [[R.turnId(pre, i), t.start],
    ...(t.tools || []).map((x, j) => [R.toolId(pre, i, j), x.label + x.input])]));
  const early = frame('eval-case.json', 2), done = frame('eval-case.json', -1);
  assert.strictEqual(early.state, 'running');
  assert.strictEqual(done.state, 'pass');
  assert.ok(early.turns.length < done.turns.length, 'the later frame has more turns');
  const a = ids(early), b = ids(done);
  for (const [id, what] of a) assert.strictEqual(b.get(id), what, id);
  const bench = [frame('eval-bench.json', 2), frame('eval-bench.json', -1)];
  const byTitle = (card) => new Map(card.cases.map((c, i) => [c.title, R.caseId(c, i)]));
  assert.deepStrictEqual(byTitle(bench[0]), byTitle(bench[1]));
  const lanes = (card) => R.lanesOf(card).map((l, i) => R.laneId(l.task, i));
  assert.deepStrictEqual(lanes(frame('run.json', 0)).sort(), lanes(frame('run.json', -1)).sort());
});

test('replay-frames rebases a run so its moment is now, and finishes with the card as written', () => {
  const run = fixture('run.json');
  const mid = frame('run.json', 4);
  assert.strictEqual(mid.live, true);
  assert.ok(!('__at' in mid));
  const t = R.timeline(mid, Date.now());
  assert.ok(t.now >= 0 && t.now <= t.end, 'the now line sits on the axis');
  assert.ok(mid.tasks.some((x) => x.st === 'wait'), 'later tasks have not started');
  const last = frame('run.json', -1);
  assert.strictEqual(last.live, false);
  assert.deepStrictEqual(last.tasks.map((x) => x.st), run.tasks.map((x) => x.st));
  assert.strictEqual(last.steps[1].at - last.origin, run.steps[1].at - run.origin, 'times keep their distance from the origin');
});

test('formatting helpers', () => {
  assert.deepStrictEqual([0.4, 12.7, 185, 3725, null].map(R.fmtS), ['0.4s', '12s', '3m 05s', '1h 02m', '']);
  assert.strictEqual(R.fmtMoment('2026-11-24T14:00:00Z'), 'Nov 24, 14:00 UTC');
  assert.strictEqual(R.fmtMoment('last Tuesday'), 'last Tuesday');
  assert.strictEqual(R.pretty('{"a":1}'), '{\n  "a": 1\n}');
  assert.strictEqual(R.pretty('not json'), 'not json');
  assert.strictEqual(R.codeOf('{"code":"print(1)"}'), 'print(1)');
  assert.strictEqual(R.codeOf({ code: 'x = 1' }), 'x = 1');
  assert.strictEqual(R.codeOf('print(1)'), null);
});

test('the spec has the DESIGN.md 2.3 fields and its examples fit the schema', () => {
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
