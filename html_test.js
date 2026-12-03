// Unit tests for the artefact panel's three-way merge of comment marks (web/artside.js) and the snap's height
// reporter placement (web/parts/comp-snap.js). Run: node --test html_test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { mergeMarks, asText, AS } = require('./web/artside.js');

global.window = {}; // comp-snap.js registers its part on window.CPC_PARTS
const { snapDoc } = require('./web/parts/comp-snap.js');

const mark = (id, more) => ({ id, kind: 'pin', at: '2026-01-01T10:00:00Z', x: 0.5, y: 100, target: '<p>', text: 'note ' + id, ...more });
const reply = (by, text, at) => ({ by, text, at });
const ids = (list) => list.map((m) => m.id);

test('disjoint additions on both sides are both kept', () => {
  const base = [mark('a')];
  const got = mergeMarks(base, [mark('a'), mark('l')], [mark('a'), mark('d')]);
  assert.deepStrictEqual(ids(got), ['a', 'l', 'd']);
});

test('both sides adding replies to one mark: the union, in time order, each once', () => {
  const r1 = reply('owner', 'why this?', '2026-01-01T10:05:00Z');
  const r2 = reply('agent', 'because of X', '2026-01-01T10:03:00Z');
  const r0 = reply('agent', 'first', '2026-01-01T10:01:00Z');
  const base = [mark('a', { replies: [r0] })];
  const got = mergeMarks(base, [mark('a', { replies: [r0, r1] })], [mark('a', { replies: [r0, r2] })]);
  assert.deepStrictEqual(got[0].replies, [r0, r2, r1]);
});

test('both changing done: the changed value wins; an edit on both sides goes to local', () => {
  const base = [mark('a', { done: false })];
  let got = mergeMarks(base, [mark('a', { done: true })], [mark('a', { done: false, text: 'agent edit' })]);
  assert.strictEqual(got[0].done, true);
  assert.strictEqual(got[0].text, 'agent edit');
  got = mergeMarks(base, [mark('a', { done: true, text: 'mine' })], [mark('a', { done: true, text: 'theirs' })]);
  assert.strictEqual(got[0].done, true);
  assert.strictEqual(got[0].text, 'mine');
  got = mergeMarks([mark('a', { done: true })], [mark('a', { done: true })], [mark('a', { done: false })]);
  assert.strictEqual(got[0].done, false, 'reopened on disk, untouched here');
});

test('local delete against an unchanged disk copy: dropped', () => {
  const base = [mark('a'), mark('b')];
  assert.deepStrictEqual(ids(mergeMarks(base, [mark('b')], [mark('a'), mark('b')])), ['b']);
});

test('local delete against a new disk reply: kept, with the reply', () => {
  const base = [mark('a'), mark('b')];
  const r = reply('agent', 'done, see the new header', '2026-01-01T11:00:00Z');
  const got = mergeMarks(base, [mark('b')], [mark('a', { replies: [r] }), mark('b')]);
  assert.deepStrictEqual(ids(got), ['b', 'a']);
  assert.deepStrictEqual(got[1].replies, [r]);
});

test('disk delete against a local edit: kept, as edited', () => {
  const base = [mark('a'), mark('b')];
  const got = mergeMarks(base, [mark('a', { text: 'reworded' }), mark('b')], [mark('b')]);
  assert.deepStrictEqual(ids(got), ['a', 'b']);
  assert.strictEqual(got[0].text, 'reworded');
});

test('a disk delete against an unchanged local copy drops it; deleted on both sides stays gone', () => {
  const base = [mark('a'), mark('b')];
  assert.deepStrictEqual(ids(mergeMarks(base, [mark('a'), mark('b')], [mark('b')])), ['b']);
  assert.deepStrictEqual(ids(mergeMarks(base, [mark('b')], [mark('b')])), ['b']);
});

test('fields only one side has survive, and the inputs are not changed', () => {
  const base = [mark('a')], local = [mark('a', { done: true })], disk = [mark('a', { thread: 't1' })];
  const before = JSON.stringify([base, local, disk]);
  const got = mergeMarks(base, local, disk);
  assert.strictEqual(got[0].done, true);
  assert.strictEqual(got[0].thread, 't1');
  assert.strictEqual(JSON.stringify([base, local, disk]), before);
});

test('junk from the file (not an array, non-objects) is ignored', () => {
  assert.deepStrictEqual(ids(mergeMarks(null, [mark('a')], { comments: 1 })), ['a']);
  assert.deepStrictEqual(ids(mergeMarks([], [null, 3, mark('a')], ['x'])), ['a']);
});

test('saves never force: artside.js writes against a version', () => {
  assert.ok(!fs.readFileSync('web/artside.js', 'utf8').includes('force=1'));
});

test('the snap height reporter goes after a leading doctype, else first after one of its own', () => {
  const doc = snapDoc('<!DOCTYPE html>\n<html><body>hi</body></html>');
  assert.match(doc, /^<!DOCTYPE html><script>/);
  assert.ok(doc.endsWith('\n<html><body>hi</body></html>'));
  assert.match(snapDoc('  <!doctype html><p>x'), /^ {2}<!doctype html><script>/);
  assert.match(snapDoc('<p>fragment</p>'), /^<!DOCTYPE html><script>.*<\/script><p>fragment<\/p>$/); // standards mode: the body is its content's height
  assert.strictEqual(window.CPC_PARTS[0][0], 'snap');
});

test('marks sent to the chat are numbered from 1 in the message, whatever their place on the page', () => {
  Object.assign(AS, { path: '/home/owner/page.html', title: 'Pricing', marks: [mark('a', { done: true }), mark('b'), mark('c', { kind: 'hl', quote: '15 percent' })] });
  const text = asText([AS.marks[1], AS.marks[2]]);
  assert.match(text, /\n1\. note b\n   Comment \(mark b\): <p>\n2\. note c\n   Highlighted text \(mark c\): <p>\n   the text: "15 percent"/);
  assert.doesNotMatch(text, /^3\./m);
  assert.match(asText([AS.marks[2]]), /\n1\. note c\n/);
});
