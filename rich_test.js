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
globalThis.RICH_COLORS = ['#7aa2ff', '#2dd4bf', '#bc8cff', '#34d399', '#f472b6', '#fbbf24', '#60a5fa', '#fb7185'];
const { deepMerge, alpha, chartConfig } = require('./web/parts/comp-rich.js');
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
  assert.strictEqual(alpha('#abc', 0.2), '#aabbcc33');
  assert.strictEqual(alpha('teal', 0.2), 'teal');
});

test('a chart without datasets (venn fields on a line) throws for the error card', () => {
  assert.throws(() => chartConfig({ type: 'line', sets: [] }), /needs "datasets"/);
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
    assert.ok(s.examples.length >= 1 && s.examples.length <= (n === 'card' ? 5 : 3), `${n}.examples`);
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
