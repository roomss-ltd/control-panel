// Unit tests for the J.A.R.V.I.S component parts (web/parts/comp-rich.js) and their nine specs
// (web/components/*.json). Run: node --test rich_test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// The parts file runs in the page and calls these page globals at render time; give node stand-ins.
globalThis.window = globalThis;
globalThis.esc = require('./web/lib.js').esc;
globalThis.mdInline = require('./web/lib.js').mdInline;
globalThis.ic = (n) => `<svg class="i"><use href="#i-${n}"/></svg>`;
globalThis.ago = () => '5m ago';
globalThis.richPill = (v) => (/^(ok|failed)$/.test(v) ? `<span class="pill">${v}</span>` : null);
globalThis.RICH_COLORS = ['#7aa2ff', '#2dd4bf', '#bc8cff', '#fb923c', '#f472b6', '#fbbf24', '#a3e635', '#fb7185'];
const { deepMerge, alpha, chartConfig, mermaidErr } = require('./web/parts/comp-rich.js');
const PARTS = new Map(globalThis.CPC_PARTS);

const NAMES = ['buttons', 'table', 'params', 'ratemodel', 'rates', 'asset', 'chart', 'mermaid', 'card'];
const spec = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'web/components', n + '.json'), 'utf8'));

test('a model legend in options keeps the theme scales, tooltip and legend labels', () => {
  const c = chartConfig({ labels: ['a', 'b'], datasets: [{ data: [1, 2] }, { data: [2, 3] }], options: { plugins: { legend: { position: 'top' } } } });
  assert.strictEqual(c.type, 'line');
  assert.strictEqual(c.options.plugins.legend.position, 'top');
  assert.strictEqual(c.options.plugins.legend.labels.color, '#c9ced6');
  assert.strictEqual(c.options.plugins.legend.display, true);
  assert.ok(c.options.plugins.tooltip.backgroundColor);
  assert.strictEqual(c.options.scales.x.grid.color, 'rgba(255,255,255,.05)');
  assert.strictEqual(c.options.scales.y.ticks.color, '#8b94a1');
});

test('deepMerge: objects merge, arrays and scalars replace, prototype keys are dropped', () => {
  const over = JSON.parse('{"a":{"c":[2],"d":null},"e":1,"__proto__":{"polluted":1},"constructor":{"x":1}}');
  assert.deepStrictEqual(deepMerge({ a: { b: 1, c: [1], d: { z: 1 } } }, over), { a: { b: 1, c: [2], d: null }, e: 1 });
  assert.strictEqual({}.polluted, undefined);
  const base = { a: { b: 1 } };
  deepMerge(base, { a: { b: 2 } });
  assert.deepStrictEqual(base, { a: { b: 1 } }, 'the theme is never changed in place');
  assert.strictEqual(deepMerge(base, undefined), base);
});

test('stacked sets stacked on both axes, and options can still override one', () => {
  const c = chartConfig({ type: 'bar', stacked: true, labels: ['a'], datasets: [{ data: [1] }] });
  assert.strictEqual(c.options.scales.x.stacked, true);
  assert.strictEqual(c.options.scales.y.stacked, true);
  assert.strictEqual(c.options.scales.y.beginAtZero, true);
  const o = chartConfig({ type: 'bar', stacked: true, datasets: [{ data: [1] }], options: { scales: { y: { stacked: false } } } });
  assert.strictEqual(o.options.scales.x.stacked, true);
  assert.strictEqual(o.options.scales.y.stacked, false);
  assert.strictEqual(chartConfig({ type: 'pie', stacked: true, datasets: [{ data: [1] }] }).options.scales.x, undefined, 'round charts have no axes to stack');
  assert.strictEqual(c.data.datasets[0].borderSkipped, 'middle', 'a stack rounds only its ends');
  assert.strictEqual(chartConfig({ type: 'bar', datasets: [{ data: [1] }] }).data.datasets[0].borderSkipped, false);
});

test('datasets[].color is the border and the fill (20% for line and radar); other keys pass through', () => {
  const line = chartConfig({ datasets: [{ data: [1, 2], color: '#ff0000', borderDash: [4, 2], fill: true }] }).data.datasets[0];
  assert.strictEqual(line.borderColor, '#ff0000');
  assert.strictEqual(line.backgroundColor, '#ff000033');
  assert.strictEqual(line.pointBackgroundColor, '#ff0000');
  assert.deepStrictEqual(line.borderDash, [4, 2]);
  assert.strictEqual(line.fill, true, 'the block wins over the theme');
  assert.ok(!('color' in line), 'color is ours, not a Chart.js key');
  const radar = chartConfig({ type: 'radar', datasets: [{ data: [1, 2], color: 'rgb(10, 20, 30)' }] }).data.datasets[0];
  assert.strictEqual(radar.backgroundColor, 'rgba(10, 20, 30, 0.2)');
  const bar = chartConfig({ type: 'bar', datasets: [{ data: [1], color: '#0f0' }] }).data.datasets[0];
  assert.deepStrictEqual([bar.borderColor, bar.backgroundColor, bar.hoverBackgroundColor], ['#0f0', '#0f0', '#0f0']);
  const plain = chartConfig({ datasets: [{ data: [1] }, { data: [2] }] }).data.datasets;
  assert.strictEqual(plain[1].borderColor, RICH_COLORS[1], 'without color the theme palette is used');
  const pie = chartConfig({ type: 'pie', datasets: [{ data: [1, 2], color: '#ff0000' }] }).data.datasets[0];
  assert.deepStrictEqual([pie.borderColor, pie.backgroundColor], ['#0a0c0f', [RICH_COLORS[0] + 'dd', RICH_COLORS[1] + 'dd']], 'a round chart ignores color');
  assert.strictEqual(alpha('#abc', 0.2), '#aabbcc33');
  assert.strictEqual(alpha('teal', 0.2), 'teal', 'under node a named colour has nothing to normalise it');
});

test('in the page a named colour is normalised by a canvas, so radar and line still fill at 20%', () => {
  const css = { tomato: '#ff6347', 'hsl(0 100% 50% / .5)': 'rgba(255, 0, 0, 0.5)' }; // what a canvas's fillStyle reads back
  globalThis.document = { createElement: () => ({ getContext: () => { let v = '#000000'; return { set fillStyle(x) { v = css[x] ?? v; }, get fillStyle() { return v; } }; } }) };
  try {
    const radar = chartConfig({ type: 'radar', datasets: [{ data: [1, 2], color: 'tomato' }] }).data.datasets[0];
    assert.deepStrictEqual([radar.borderColor, radar.backgroundColor], ['tomato', '#ff634733']);
    assert.strictEqual(alpha('hsl(0 100% 50% / .5)', 0.2), 'rgba(255, 0, 0, 0.2)');
  } finally { delete globalThis.document; }
});

test('a chart without datasets (venn fields on a line) throws for the error card', () => {
  assert.throws(() => chartConfig({ type: 'line', sets: [] }), /needs "datasets"/);
});

test('chart: a dataset needs one value per label (the error card, not a silent gap); a word for a number fails the spec', () => {
  assert.throws(() => chartConfig({ type: 'bar', labels: ['North', 'South', 'West'], datasets: [{ data: [120, 95] }] }), /^Error: datasets\[0\]\.data has 2 values but labels has 3$/);
  assert.throws(() => chartConfig({ type: 'pie', labels: ['a', 'b'], datasets: [{ data: [1, 2] }, { data: [1, 2, 3] }] }), /datasets\[1\]\.data has 3 values but labels has 2/);
  assert.throws(() => chartConfig({ type: 'line', labels: ['a', 'b'], datasets: [{ data: [] }] }), /has 0 values/);
  chartConfig({ labels: ['a', 'b', 'c'], datasets: [{ data: [1, null, 3] }] }); // null is a gap, and still a slot
  chartConfig({ type: 'scatter', labels: ['a'], datasets: [{ data: [{ x: 1, y: 2 }, { x: 2, y: 3 }] }] }); // points, not labels
  chartConfig({ type: 'bubble', labels: ['a'], datasets: [{ data: [] }] });
  chartConfig({ labels: ['a', 'b', 'c'], datasets: [{ data: [{ x: 'a', y: 1 }] }] }); // objects carry their own x
  chartConfig({ datasets: [{ data: [1, 2] }] }); // no labels: nothing to count against
  const { validate } = require('./web/components.js');
  const s = spec('chart').schema;
  assert.deepStrictEqual(validate(s, { labels: ['a', 'b'], datasets: [{ data: [1, null] }, { data: [{ x: 1, y: 2 }, [3, 4]] }] }), []);
  assert.deepStrictEqual(validate(s, { labels: ['a', 'b'], datasets: [{ data: [1, 'one hundred'] }] }).map((e) => e.path), ['datasets[0].data[1]']);
});

test('each of the nine specs parses and has the DESIGN 2.3 fields', () => {
  for (const n of NAMES) {
    const s = spec(n);
    assert.strictEqual(s.name, n);
    assert.deepStrictEqual(s.aliases, [n]);
    for (const k of ['title', 'summary']) assert.ok(typeof s[k] === 'string' && s[k], `${n}.${k}`);
    assert.ok(['json', 'html', 'text'].includes(s.body), `${n}.body`);
    assert.ok(typeof (s.body === 'json' ? s.schema : s.attrs) === 'object', `${n}: schema or attrs`);
    assert.ok(Array.isArray(s.when) && s.when.length >= 2 && s.when.length <= 5, `${n}.when`);
    assert.ok(Array.isArray(s.avoid) && s.avoid.length >= 1 && s.avoid.length <= 3, `${n}.avoid`);
    assert.strictEqual(typeof s.live, 'boolean');
    assert.strictEqual(typeof s.wide, 'boolean');
    assert.deepStrictEqual(s.chats, ['claude', 'jarvis']);
    assert.ok(Number.isInteger(s.maxBytes) && s.maxBytes > 0, `${n}.maxBytes`);
    assert.ok(s.examples.length >= 1 && s.examples.length <= ({ card: 5, chart: 4 }[n] ?? 3), `${n}.examples`);
    for (const ex of s.examples) assert.ok(Buffer.byteLength(s.body === 'json' ? JSON.stringify(ex) : ex.body) <= s.maxBytes, `${n}: an example over maxBytes`);
    assert.ok(PARTS.has(n), `${n}: no part registered`);
  }
  assert.deepStrictEqual(spec('card').examples.map((e) => e.card).sort(), ['breakdown-card', 'list-card', 'metric-card', 'rings-card', 'tasks-card']);
});

test('buttons use the data-cpc actions; only ctx.reply spends them', () => {
  const { render } = PARTS.get('buttons');
  const btns = [{ label: 'Merge it', send: 'Merge it' }, { label: 'Docs', url: 'https://example.com/a?b=1&c=2' }, { label: 'Chat', open: 'pane:s:2' }, { label: 'Other' }];
  const h = render({ title: 'Pick', buttons: btns }, { chat: 'claude' });
  assert.match(h, /data-cpc-send="Merge it"/);
  assert.match(h, /data-cpc-open="url:https:\/\/example.com\/a\?b=1&amp;c=2"/);
  assert.match(h, /data-cpc-open="pane:s:2"/);
  assert.match(h, /data-cpc-focus/);
  assert.doesNotMatch(h, /disabled|chosen/);
  const spent = render(btns, { chat: 'jarvis', reply: 'Merge it' });
  assert.match(spent, /class="ai-btn chosen" data-cpc-send="Merge it" disabled/);
  assert.match(spent, /data-cpc-focus disabled/);
  assert.doesNotMatch(render([{ label: 'x', send: 'x', icon: '"><b>' }], {}), /<b>/, 'an icon name never reaches the markup raw');
});

test('every example of the render parts draws with no data-ai attribute', () => {
  for (const n of ['buttons', 'table', 'params', 'ratemodel', 'rates', 'asset']) {
    for (const ex of spec(n).examples) {
      const h = PARTS.get(n).render(ex, { chat: 'claude' });
      assert.ok(h.length > 50, n);
      assert.doesNotMatch(h, /data-ai/, n);
    }
  }
  const t = PARTS.get('table').render(spec('table').examples[0], {});
  assert.match(t, /data-cpc-open="pane:example-session:2"/);
  assert.match(t, /<i style="width:63%">/);
});

test('model data never injects an attribute or a javascript: target (buttons and asset)', () => {
  const style = 'x" onmouseover="alert(1)';
  const buttons = PARTS.get('buttons').render([
    { label: 'a', style, url: 'javascript:alert(1)', open: 'javascript:alert(1)' }, { label: 'b', style, open: 'javascript:alert(1)' },
    { label: 'c', open: 'url:javascript:x' }, { label: 'd', url: '//host' }, { label: 'e', open: 'url://host' },
  ], {});
  const asset = PARTS.get('asset').render({ name: 'n', actions: [
    { label: 'a', url: 'javascript:alert(1)', send: 'leak' }, { label: 'b', open: 'javascript:alert(1)' },
    { label: 'c', open: 'url:javascript:x' }, { label: 'd', url: '//host', send: 'leak' },
  ] }, {});
  for (const h of [buttons, asset]) {
    assert.doesNotMatch(h, /\son\w+=/, 'no injected attribute');
    assert.doesNotMatch(h, /javascript:/i);
    assert.doesNotMatch(h, /data-cpc-open="[^"]*\/\/host/);
    assert.doesNotMatch(h, /data-cpc-(open|send)/, 'a refused target is a disabled button, never a fall-through to send');
  }
  const tags = [...buttons.matchAll(/<button[^>]*>/g)].map((m) => m[0]);
  assert.strictEqual(tags.length, 5);
  for (const t of tags) assert.strictEqual(t, '<button type="button" class="ai-btn" disabled>');
  // the targets the registry opens still get through
  const ok = PARTS.get('buttons').render([{ label: 'h', url: '/hermes/x' }, { label: 'p', open: 'ci' }, { label: 'f', open: 'file:~/a.go#L1-2' }, { label: 'u', open: 'url:https://example.com' }], {});
  for (const t of ['url:/hermes/x', 'ci', 'file:~/a.go#L1-2', 'url:https://example.com']) assert.ok(ok.includes(`data-cpc-open="${t}"`), t);
  // /hermes/ never climbs out to another route, written plainly or encoded
  const up = PARTS.get('buttons').render([{ label: 'a', url: '/hermes/../api/x' }, { label: 'b', open: 'url:/hermes/a/..' }, { label: 'c', url: '/hermes/%2E%2e/api' }], {});
  assert.doesNotMatch(up, /data-cpc/);
  for (const n of ['buttons', 'asset']) {
    const json = JSON.stringify(spec(n).schema);
    for (const p of json.match(/"pattern":"(\\.|[^"])*"/g).map((m) => JSON.parse(m.slice(10))).filter((p) => p.includes('hermes'))) {
      const re = new RegExp(p), u = p.includes('url:') ? 'url:' : '';
      assert.ok(re.test(u + '/hermes/x/y.html') && !re.test(u + '/hermes/../api') && !re.test(u + '/hermes/%2e%2e/api'), `${n}: ${p}`);
    }
  }
  const a = PARTS.get('asset').render({ name: 'n', actions: [{ label: 'w', url: 'https://example.com' }, { label: 'p', open: 'pane:s:1' }] }, {});
  assert.match(a, /data-cpc-open="url:https:\/\/example.com"/);
  assert.match(a, /data-cpc-open="pane:s:1"/);
});

test('polarArea gets the themed radial scale with its tick labels off (no light boxes over the wedges); pie none', () => {
  const r = chartConfig({ type: 'polarArea', labels: ['a', 'b', 'c'], datasets: [{ data: [3, 2, 1] }] }).options.scales.r;
  assert.strictEqual(r.ticks.display, false);
  assert.strictEqual(r.grid.color, 'rgba(255,255,255,.07)');
  assert.deepStrictEqual(chartConfig({ type: 'pie', labels: ['a'], datasets: [{ data: [1] }] }).options.scales, {});
});

test('mermaidErr: one line with where it stopped and what it expected, no pointer line, no trailing colon', () => {
  const e = new Error("Parse error on line 2:\ngraph TD    A-->B-->-\n-----------------^\nExpecting 'SEMI', 'NEWLINE', got 'MINUS'");
  assert.strictEqual(mermaidErr(e), "Parse error on line 2: near “graph TD    A-->B-->-”: Expecting 'SEMI', 'NEWLINE', got 'MINUS'");
  assert.strictEqual(mermaidErr(new Error('No diagram type detected')), 'No diagram type detected');
  assert.ok(mermaidErr(new Error('x\n' + 'y'.repeat(500))).length <= 300);
});

test('table: an empty cell in a number column sits right like the numbers; in a text column left', () => {
  const h = PARTS.get('table').render({ columns: ['Week', 'Change', { key: 'n', type: 'number' }], rows: [['W1', null, null], ['W2', '+12%', 3], ['', '−4%', 5]] }, {});
  const tds = [...h.matchAll(/<td class="([^"]*)" data-v="([^"]*)">/g)].map((m) => m[1]);
  assert.deepStrictEqual(tds, ['', 'num', 'num', '', 'num', 'num', '', 'num', 'num']);
});

test('ratemodel: the current point is a dot on the curve (with a drop line), its label beside it', () => {
  const h = PARTS.get('ratemodel').render({ points: [[0, 0], [50, 10], [100, 20]], current: { x: 50, label: 'Now' } }, {});
  const [, cx, cy] = /<circle cx="([\d.]+)" cy="([\d.]+)"/.exec(h);
  assert.strictEqual(+cx, 300);
  assert.strictEqual(+cy, 170); // halfway up a straight line: y 0..20 maps to 310..30
  assert.match(h, new RegExp(`<line x1="300" y1="170" x2="300" y2="310"`));
  assert.match(h, /<text x="290" y="160"[^>]*text-anchor="end">Now<\/text>/);
});
