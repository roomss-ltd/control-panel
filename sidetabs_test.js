// Unit tests for the side panel's tab sets (web/parts/sidetabs.js): open focuses a tab already open, close hands over
// to a neighbour, the keys cycle round the ends, and what localStorage keeps. Run: node --test sidetabs_test.js
const test = require('node:test');
const assert = require('node:assert');
const T = require('./web/parts/sidetabs.js');

const set = (...paths) => ({ tabs: paths.map((p) => ({ kind: 'file', path: p, title: p })), on: paths[0] || '' });
const paths = (s) => s.tabs.map((t) => t.path);

test('stOpen adds a new tab at the end and makes it active; an open one is focused, not doubled', () => {
  const s = set('a', 'b');
  const c = T.stOpen(s, { kind: 'code', path: 'c', title: 'c' });
  assert.deepStrictEqual(paths(s), ['a', 'b', 'c']);
  assert.strictEqual(s.on, 'c');
  const again = T.stOpen(s, { kind: 'file', path: 'a', title: 'other' });
  assert.deepStrictEqual(paths(s), ['a', 'b', 'c']);
  assert.strictEqual(s.on, 'a');
  assert.strictEqual(again, s.tabs[0]);
  assert.strictEqual(again.title, 'a');
  assert.strictEqual(c, s.tabs[2]);
});

test('stClose hands the active tab over to its right neighbour, else its left, else none', () => {
  const s = set('a', 'b', 'c');
  s.on = 'b';
  T.stClose(s, 'b');
  assert.deepStrictEqual(paths(s), ['a', 'c']);
  assert.strictEqual(s.on, 'c');
  T.stClose(s, 'c');
  assert.strictEqual(s.on, 'a');
  T.stClose(s, 'a');
  assert.deepStrictEqual(paths(s), []);
  assert.strictEqual(s.on, '');
});

test('stClose of a tab in the background keeps the active one; an unknown path changes nothing', () => {
  const s = set('a', 'b', 'c');
  s.on = 'c';
  T.stClose(s, 'a');
  assert.strictEqual(s.on, 'c');
  T.stClose(s, 'zzz');
  assert.deepStrictEqual(paths(s), ['b', 'c']);
});

test('stStep cycles both ways round the ends', () => {
  const s = set('a', 'b', 'c');
  s.on = 'c';
  assert.strictEqual(T.stStep(s, 1), 'a');
  assert.strictEqual(T.stStep(s, -1), 'b');
  s.on = 'a';
  assert.strictEqual(T.stStep(s, -1), 'c');
  assert.strictEqual(T.stStep(set(), 1), '');
});

test('stSaved keeps kind, path and title, newest chat first, at most 40 chats, and no live card', () => {
  const s = { tabs: [{ kind: 'art', path: '/p.html', title: 'Page', y: 400, el: {} }, { kind: 'node', path: 'replay:x', title: 'Run' }], on: '/p.html' };
  const all = T.stSaved([['k1', { tabs: [], on: '' }], ['k2', { tabs: [], on: '' }]], 'k2', s);
  assert.deepStrictEqual(all, [['k2', { tabs: [{ kind: 'art', path: '/p.html', title: 'Page' }], on: '/p.html' }], ['k1', { tabs: [], on: '' }]]);
  assert.deepStrictEqual(T.stSaved(all, 'k2', set()), [['k1', { tabs: [], on: '' }]], 'a chat with no tabs left is dropped');
  let many = [];
  for (let i = 0; i < 50; i++) many = T.stSaved(many, 'k' + i, set('/f'));
  assert.strictEqual(many.length, 40);
  assert.strictEqual(many[0][0], 'k49');
  assert.deepStrictEqual(T.stSaved('junk', 'k', set('/f')).length, 1);
});

test('stRestore brings a chat back, leaving out what is malformed', () => {
  const all = [['k', { tabs: [{ kind: 'code', path: '/a.py', title: 'a.py' }, { kind: 'node', path: 'replay:x' }, { kind: 'file', path: '' }, null,
    { kind: 'file', path: '/r/report.pdf' }], on: '/r/report.pdf' }]];
  assert.deepStrictEqual(T.stRestore(all, 'k'), { tabs: [{ kind: 'code', path: '/a.py', title: 'a.py' }, { kind: 'file', path: '/r/report.pdf', title: 'report.pdf' }], on: '/r/report.pdf' });
  assert.deepStrictEqual(T.stRestore([['k', { tabs: [{ kind: 'art', path: '/p.html', title: 'P' }], on: 'gone' }]], 'k').on, '/p.html');
  for (const bad of [null, 'x', [], [['other', {}]], [['k', null]], [['k', { tabs: 'x' }]]]) assert.deepStrictEqual(T.stRestore(bad, 'k'), { tabs: [], on: '' });
});

test('stShown: no chat on screen (shown is \'\') or a chat with no tabs shows no panel, and never throws', () => {
  const a = set('/a'), sets = new Map([['k', a], ['empty', set()], ['', set('/stray')]]);
  assert.strictEqual(T.stShown(sets, ''), null, 'closing a chat leaves shown at \'\': draw() read \'\'.tabs.length and threw');
  assert.strictEqual(T.stShown(sets, 'empty'), null);
  assert.strictEqual(T.stShown(sets, 'unknown'), null);
  assert.strictEqual(T.stShown(sets, 'k'), a);
});
