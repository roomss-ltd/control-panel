// Unit tests for the btw side-thread wiring (btw-wire): which threads the code editor's gutter marks, how a selection
// action starts a thread (web/parts/code.js), and the artefact pins' thread states (web/artside.js).
// Run: node --test btw-wire_test.js
const test = require('node:test');
const assert = require('node:assert');
const C = require('./web/parts/code.js');
const { asThreadMarks } = require('./web/artside.js');

test('codeThreads marks one thread per first line, on this file and pane, newest first', () => {
  const th = (id, path, from, key = 's:0', kind = 'lines') => ({ id, key, anchor: { path, kind, from, to: from + 2 } });
  const list = [th('n', '/r/a.py', 3), th('o', '/r/a.py', 3), th('x', '/r/b.py', 3), th('y', '/r/a.py', 9, 's:1'),
    th('m', '/r/a.py', 1, 's:0', 'mark'), th('z', '/r/a.py', 0), th('w', '/r/a.py', 12)];
  assert.deepStrictEqual(C.codeThreads(list, '/r/a.py', 's:0').map((x) => [x.line, x.t.id]), [[3, 'n'], [12, 'w']]);
  assert.deepStrictEqual(C.codeThreads(list, '/r/a.py', '').map((x) => x.t.id), ['n', 'y', 'w']);
  assert.deepStrictEqual(C.codeThreads(undefined, '/r/a.py', 's:0'), []);
});

test('codeBtw: a long selection still starts a thread, and Ask carries the lines as selected', () => {
  const quote = Array.from({ length: 120 }, (_, i) => `    total += line_${i}.price * line_${i}.qty  # é`).join('\n');
  const sel = { path: '/r/app.py', from: 10, to: 129, quote };
  const ask = C.codeBtw('ask', sel, ' Why? ', '/r', '/home/o');
  // btw.go answers 400 "bad anchor" to a quote over 4,000 bytes: the anchor carries none
  assert.deepStrictEqual(ask.anchor, { path: '/r/app.py', kind: 'lines', from: 10, to: 129 });
  assert.ok(Buffer.byteLength(JSON.stringify(ask.anchor)) < 4000);
  // the thread reads the disk; the editor may hold unsaved lines, so the message quotes them
  assert.strictEqual(ask.text, C.codeAskPrompt(sel, 'Why?', '/r', '/home/o'));
  assert.ok(ask.text.includes(quote) && ask.text.startsWith('```python app.py:L10-129\n') && ask.text.endsWith('\nWhy?'));
  assert.strictEqual(C.codeBtw('edit', sel, 'use sum()', '/r', '').text, 'Edit only lines 10-129 of app.py: use sum(). Change nothing else.');
  assert.deepStrictEqual(C.codeBtw('comment', sel, '', '/r', ''), { anchor: ask.anchor, text: '' });
  // lines too long to quote within btw.go's 64 KB message are named instead
  const huge = C.codeBtw('ask', { ...sel, quote: 'x'.repeat(300).concat('\n').repeat(120) }, 'Why?', '/r', '');
  assert.strictEqual(huge.text, 'About lines 10-129 of app.py: Why?');
});

test('threaded marks: pin states, and done following the thread (resolved since last seen; reopened by a reply)', () => {
  const mark = (id, more) => ({ id, kind: 'pin', at: '2026-01-01T10:00:00Z', x: 0.5, y: 100, target: '<p>', text: 'note ' + id, ...more });
  const marks = [mark('a', { thread: 't1' }), mark('b', { thread: 't2', done: true }), mark('c', { thread: 't3' }), mark('d', { thread: 'gone' }), mark('e')];
  const threads = { t1: { state: 'idle' }, t2: { state: 'running' }, t3: { state: 'resolved' } };
  const first = asThreadMarks(marks, threads, {});
  assert.deepStrictEqual(first.states, { a: 'replied', b: 'running', c: 'resolved' });
  assert.deepStrictEqual(first.done, { c: true }); // b is done (sent to the chat), not reopened: it was never resolved
  // b was resolved last time and a reply reopened it; c stays resolved (no change); a resolved meanwhile
  const seen = { a: 'replied', b: 'resolved', c: 'resolved' };
  const next = asThreadMarks(marks, { ...threads, t1: { state: 'resolved' } }, seen);
  assert.deepStrictEqual(next.done, { a: true, b: false });
  assert.deepStrictEqual(asThreadMarks(null, threads, {}), { states: {}, done: {} });
});
