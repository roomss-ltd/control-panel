// Tests for the branch graph (web/parts/comp-graph.js) and cp:pipeline's lanes (web/parts/comp-pipeline.js):
// which nodes join, the lines' shapes, their gradients, and which lane each stage of a ship is drawn on.
// Run: node --test graph_test.js
const test = require('node:test');
const assert = require('node:assert');
const G = require('./web/parts/comp-graph.js');
const P = require('./web/parts/comp-pipeline.js');

const T = { trunk: true }, S = { trunk: false };

test('edges: trunk nodes join in order; a side run forks off one and merges into the next', () => {
  assert.deepStrictEqual(G.edges([T, T, T]), [{ a: 0, b: 1, bend: 'end' }, { a: 1, b: 2, bend: 'end' }]);
  // a turn, its three tool calls, the next turn
  assert.deepStrictEqual(G.edges([T, S, S, S, T]), [
    { a: 0, b: 1, bend: 'start' }, // the fork bends just below the turn
    { a: 1, b: 2, bend: 'end' }, { a: 2, b: 3, bend: 'end' },
    { a: 0, b: 4, bend: 'end' }, // the main lane runs on past the side lane
    { a: 3, b: 4, bend: 'end' }, // the merge bends just above the next turn
  ]);
  // a side run with no trunk node after it just ends; one before any trunk node still merges into it
  assert.deepStrictEqual(G.edges([T, S, S]), [{ a: 0, b: 1, bend: 'start' }, { a: 1, b: 2, bend: 'end' }]);
  assert.deepStrictEqual(G.edges([S, T]), [{ a: 0, b: 1, bend: 'end' }]);
  assert.deepStrictEqual(G.edges([T]), []);
  assert.deepStrictEqual(G.edges([]), []);
});

// the numbers of a path's d, in order
const nums = (d) => d.match(/-?[\d.]+/g).map(Number);

test('pathOf: straight on one lane, a smooth S across lanes, at its start or its end', () => {
  assert.strictEqual(G.pathOf(10, 5, 10, 95), 'M10 5V95');
  // a merge: down the first lane, then an S of BEND px into the second, ending on its node
  const end = G.pathOf(10, 0, 26, 100, 'end');
  assert.strictEqual(end, `M10 0V${100 - G.BEND}C10 89 26 89 26 100`);
  // a fork: the S first, then down the second lane
  const start = G.pathOf(10, 0, 26, 100, 'start');
  assert.strictEqual(start, `M10 0C10 11 26 11 26 ${G.BEND}V100`);
  // the control points sit straight above and below the curve's ends: vertical at both, no kink at the joins
  const [, , , c1x, , c2x, c2y, ex, ey] = nums(end);
  assert.strictEqual(c1x, 10);
  assert.strictEqual(c2x, 26);
  assert.ok(c2y < ey && ex === 26);
  // a gap shorter than BEND takes the whole gap and has no straight part
  assert.strictEqual(G.pathOf(10, 0, 26, 12, 'end'), 'M10 0C10 6 26 6 26 12');
  // nodes that overlap get a plain line rather than a curve that doubles back
  assert.strictEqual(G.pathOf(10, 20, 26, 20, 'end'), 'M10 20L26 20');
});

const node = (x, y, s, kind = 't') => ({ x, y, r: G.R[kind], s, kind, trunk: kind === 't' || kind === 'o' });

// the stops of a gradient's markup, as [offset, colour]
const stopsOf = (g) => [...g.matchAll(/<stop offset="([\d.]+)" style="stop-color:([^"]+)"\/>/g)].map((m) => [Number(m[1]), m[2]]);

test('stops: the two end colours, and two stops between them mixed in OKLCH', () => {
  assert.deepStrictEqual(stopsOf(G.stops('done', 'run', 0)), [
    [0, 'var(--cg-done)'],
    [0.33, 'color-mix(in oklch, var(--cg-done) 67%, var(--cg-run))'],
    [0.67, 'color-mix(in oklch, var(--cg-done) 33%, var(--cg-run))'],
    [1, 'var(--cg-run)']]);
  // a lane's faint start holds its colour up to `from`, then blends over the rest
  assert.deepStrictEqual(stopsOf(G.stops('base', 'fail', 0.7)).map(([o]) => o), [0, 0.7, 0.8, 0.9, 1]);
  assert.strictEqual(stopsOf(G.stops('base', 'fail', 0.7))[1][1], 'var(--cg-base)');
});

test('markup: each line is a gradient from the colour it leaves to the colour it reaches, rim to rim', () => {
  const svg = G.markup([node(10, 20, 'done'), node(10, 60, 'run'), node(10, 100, 'wait')], [], 'u1');
  const grads = [...svg.matchAll(/<linearGradient id="([^"]+)" gradientUnits="userSpaceOnUse" x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)">(.*?)<\/linearGradient>/g)];
  assert.strictEqual(grads.length, 2);
  assert.deepStrictEqual(grads.map((g) => g[1]), ['u1-0', 'u1-1'], 'ids carry the card\'s uid');
  // the gradient runs exactly along its line: from the first node's rim to the second's
  assert.deepStrictEqual(grads[0].slice(2, 6).map(Number), [10, 25, 10, 55]);
  assert.strictEqual(grads[0][6], G.stops('done', 'run', 0));
  assert.strictEqual(grads[1][6], G.stops('run', 'wait', 0));
  assert.match(svg, /<path d="M10 25V55" style="stroke:url\(#u1-0\)"\/>/);
  // the line into the running node carries the moving dashes; the running node its halo
  assert.match(svg, /<path class="cg-flow" d="M10 25V55"\/>/);
  assert.match(svg, /<circle class="cg-ring" cx="10" cy="60" r="5"\/>/);
  assert.strictEqual((svg.match(/cg-flow/g) || []).length, 1);
  // a hollow node's ring sits inside its radius
  assert.match(svg, /<circle class="cg-n s-wait" cx="10" cy="100" r="4.25"\/>/);
  // lines first, then the dashes, then the nodes on top
  assert.ok(svg.indexOf('<path d=') < svg.indexOf('cg-flow') && svg.indexOf('cg-flow') < svg.indexOf('<circle'));
});

test('markup: one colour needs no gradient; a lane starts faint at its name; the outcome carries its glyph', () => {
  const same = G.markup([node(10, 20, 'done'), node(10, 60, 'done')], [], 'u');
  assert.doesNotMatch(same, /linearGradient/);
  assert.match(same, /<path d="M10 25V55" style="stroke:var\(--cg-done\)"\/>/);
  // the top of a lane: from its name down to its first trunk node, faint until its last BEND px, then that node's colour
  const top = G.markup([node(26, 30, 'done'), node(10, 70, 'fail')], [{ x: 10, y: 4 }, { x: 26, y: 18 }], 'u');
  assert.ok(top.includes(`x1="10" y1="4" x2="10" y2="65">${G.stops('base', 'fail', 1 - G.BEND / 61)}</linearGradient>`), top);
  // a lane that starts closer than BEND above its node blends all the way
  assert.ok(top.includes(`x1="26" y1="18" x2="26" y2="25">${G.stops('base', 'done', 0)}</linearGradient>`), top);
  // the merge from lane 26 into lane 10 bends just above the failed node
  assert.match(top, new RegExp(`<path d="M26 35V${65 - G.BEND}C26 54 10 54 10 65"`));
  const out = G.markup([node(10, 20, 'done', 'o')], [], 'u'), fail = G.markup([node(10, 20, 'fail', 'o')], [], 'u');
  assert.match(out, /<circle class="cg-n s-done" cx="10" cy="20" r="7"\/><path class="cg-gl" d="M10 20m-3 0l2 2.2l4-4.4"\/>/);
  assert.match(fail, /class="cg-gl" d="M10 20m-2.4/);
  assert.doesNotMatch(G.markup([node(10, 20, 'wait', 'o')], [], 'u'), /cg-gl/, 'a pending outcome is hollow and empty');
});

test('markup: a side lane forks off a node and merges into the next with matching colours', () => {
  const svg = G.markup([node(26, 20, 'done'), node(41, 80, 'done', 's'), node(41, 110, 'fail', 's'), node(26, 150, 'wait')], [], 'u');
  assert.match(svg, /<path d="M26 25C26 36 41 36 41 47V76" style="stroke:var\(--cg-done\)"\/>/, 'the fork leaves the node, then runs down the side lane');
  assert.match(svg, /<path d="M41 114V123C41 134 26 134 26 145" style="stroke:url\(#u-2\)"\/>/, 'the merge runs down, then bends into the next node');
  assert.ok(svg.includes(`id="u-2" gradientUnits="userSpaceOnUse" x1="41" y1="114" x2="26" y2="145">${G.stops('fail', 'wait', 0)}`),
    'the merge runs from the failed tool call\'s colour into the next node\'s');
  assert.match(svg, /<path d="M26 25V145"/, 'the main lane runs on past the side lane');
});

test('stageLanes: a ship\'s stages fall on the feature, stage and main lanes by their words', () => {
  const ship = ['Preflight', 'PR into stage: checks', 'Merge into stage: CI and aws-image', 'release-stage',
    'Merge into main: publish-production', 'release-production', 'Prove it live'].map((label) => ({ label, runs: [] }));
  assert.deepStrictEqual(P.stageLanes(ship), ['feature', 'feature', 'stage', 'stage', 'main', 'main', 'main']);
  // ids count as much as labels; a stage with no clue stays on the lane before it
  assert.deepStrictEqual(P.stageLanes([{ id: 'preflight', label: 'Checks' }, { id: 'rc-tag', label: 'Candidate tag' }]), ['feature', 'feature']);
  assert.deepStrictEqual(P.stageLanes([{ label: 'Merge into stage' }, { label: 'Candidate tag' }, { label: 'Release run' }]), ['stage', 'stage', 'stage']);
  // a run started by a pull request is the feature branch's
  assert.deepStrictEqual(P.stageLanes([{ label: 'Checks', runs: [{ event: 'pull_request' }] }]), ['feature']);
  // an inferred lane never goes back along the ship; the spec's own lane goes anywhere
  assert.deepStrictEqual(P.stageLanes([{ label: 'Release to production' }, { label: 'PR review' }]), ['main', 'main']);
  assert.deepStrictEqual(P.stageLanes([{ label: 'Release to production' }, { label: 'Hotfix', lane: 'feature' }, { label: 'x' }]), ['main', 'feature', 'feature']);
  assert.deepStrictEqual(P.stageLanes([{ label: 'x', lane: 'nonsense' }]), ['feature'], 'an unknown lane is inferred');
});

test('layout: lanes in use, main leftmost; an opened stage forks to the first lane that has ended', () => {
  const st = (label, runs = 0) => ({ label, runs: Array.from({ length: runs }, () => ({})) });
  const ship = [st('Preflight'), st('PR checks', 1), st('Merge into stage', 1), st('Release to stage'), st('Merge into main', 1), st('Prove it live')];
  const l = P.layout(ship);
  assert.deepStrictEqual(l.used, ['main', 'stage', 'feature']);
  assert.deepStrictEqual(l.slot, [2, 2, 1, 1, 0, 0]);
  // PR checks (feature, the rightmost) forks right of every lane; Merge into stage onto the feature lane, which
  // ended at the merge; Merge into main onto the stage lane, which ended there too
  assert.strictEqual(l.side[1], 3);
  assert.strictEqual(l.side[2], 2);
  assert.strictEqual(l.side[4], 1);
  assert.strictEqual(l.n, 4, 'the column holds the side lane a stage that can open needs, open or not');
  // a lane still in use further down is not a side lane: Release to stage would fork past the feature lane
  const odd = P.layout([st('Merge into stage', 1), st('Preflight'), st('Prove it live')]);
  assert.deepStrictEqual(odd.names, ['stage', 'stage', 'main']);
  assert.deepStrictEqual(odd.used, ['main', 'stage']);
  assert.strictEqual(odd.side[0], 2);
  // two lanes only: compact, no gap for the missing one
  const two = P.layout([st('Merge into stage'), st('Release to production')]);
  assert.deepStrictEqual([two.used, two.slot, two.n], [['main', 'stage'], [1, 0], 2]);
});

test('rows: a stage sits on its lane, its runs, jobs and steps on its side lane', () => {
  const step = (state) => ({ name: 'step', state, startedAt: '', endedAt: '' });
  const card = { stages: [
    { id: 'pre', label: 'Preflight', state: 'done', runs: [] },
    { id: 'merge', label: 'Merge into stage', state: 'fail', runs: [{ id: 1, name: 'CI', state: 'fail',
      jobs: [{ id: 2, name: 'test', state: 'fail', steps: [step('done'), step('fail')] }] }] },
  ] };
  const rs = P.rows(card, { open: new Set(), shut: new Set() });
  // a failed step opens its stage, run and job by themselves
  assert.deepStrictEqual(rs.map((r) => [r.depth, r.lane]), [[0, 1], [0, 0], [1, 1], [2, 1], [3, 1], [3, 1]]);
});
