// Unit tests for the code editor's pure helpers (web/parts/code.js): span parsing, paths, the chat prompts for
// Ask and Edit, and the minimal reload change. Run: node --test code_test.js
const test = require('node:test');
const assert = require('node:assert');
const C = require('./web/parts/code.js');

test('codeLines reads a span, defaults to the first 60 lines and stops at 400', () => {
  assert.deepStrictEqual(C.codeLines('40-72'), { from: 40, to: 72 });
  assert.deepStrictEqual(C.codeLines('12'), { from: 12, to: 12 });
  assert.deepStrictEqual(C.codeLines(' 7 - 9 '), { from: 7, to: 9 });
  assert.deepStrictEqual(C.codeLines('72-40'), { from: 40, to: 72 });
  assert.deepStrictEqual(C.codeLines('0-3'), { from: 1, to: 3 });
  assert.deepStrictEqual(C.codeLines('10-5000'), { from: 10, to: 409 });
  for (const none of [undefined, '', 'abc', '1-', '-5', '3:4']) assert.deepStrictEqual(C.codeLines(none), { from: 1, to: 60 }, String(none));
});

test('codeAbs keeps absolute and home paths and puts the rest under the repository', () => {
  assert.strictEqual(C.codeAbs('/srv/a.go', '/repo'), '/srv/a.go');
  assert.strictEqual(C.codeAbs('~/notes/a.md', '/repo'), '~/notes/a.md');
  assert.strictEqual(C.codeAbs('cmd/main.go', '/repo/'), '/repo/cmd/main.go');
  assert.strictEqual(C.codeAbs('./cmd/main.go', '/repo'), '/repo/cmd/main.go');
  assert.strictEqual(C.codeAbs('cmd/main.go', ''), 'cmd/main.go');
});

test('codeRel shows a path relative to the repository, else under ~', () => {
  assert.strictEqual(C.codeRel('/home/owner/repo/cmd/main.go', '/home/owner/repo', '/home/owner'), 'cmd/main.go');
  assert.strictEqual(C.codeRel('~/repo/cmd/main.go', '/home/owner/repo', '/home/owner'), 'cmd/main.go');
  assert.strictEqual(C.codeRel('/home/owner/other/x.py', '/home/owner/repo', '/home/owner'), '~/other/x.py');
  assert.strictEqual(C.codeRel('/home/owner/repo-two/x.py', '/home/owner/repo', '/home/owner'), '~/repo-two/x.py');
  assert.strictEqual(C.codeRel('/etc/hosts', '', ''), '/etc/hosts');
});

test('codeLang names the fence language by extension', () => {
  assert.strictEqual(C.codeLang('a/b/main.go'), 'go');
  assert.strictEqual(C.codeLang('x.py'), 'python');
  assert.strictEqual(C.codeLang('Main.KT'), 'kotlin');
  assert.strictEqual(C.codeLang('include/x.hpp'), 'cpp');
  assert.strictEqual(C.codeLang('Makefile'), 'makefile');
  assert.strictEqual(C.codeLang('docker/Dockerfile'), 'dockerfile');
  assert.strictEqual(C.codeLang('.bashrc'), 'bash');
  assert.strictEqual(C.codeLang('LICENSE'), 'text'); // never "": the path must stay the fence's second word
});

const anchor = { path: '/home/owner/repo/internal/pay.go', from: 12, to: 14, quote: 'func a() {\n\treturn 1\n}' };

test('codeAskPrompt quotes the lines in a labelled fence, then the question', () => {
  assert.strictEqual(C.codeAskPrompt(anchor, ' why 1? ', '/home/owner/repo', '/home/owner'),
    '```go internal/pay.go:L12-14\nfunc a() {\n\treturn 1\n}\n```\nwhy 1?');
});

test('codeAskPrompt fences code that holds a fence with more backticks', () => {
  const md = { path: '/r/README.md', from: 3, to: 5, quote: 'Run:\n```sh\nmake\n```' };
  assert.strictEqual(C.codeAskPrompt(md, 'ok?', '/r', ''), '````markdown README.md:L3-5\nRun:\n```sh\nmake\n```\n````\nok?');
  assert.strictEqual(C.codeFence('````\nx'), '`````');
  assert.strictEqual(C.codeFence('a ``` b'), '```'); // not at the start of a line: no fence
});

test('codeAskPrompt names a span too long to quote instead of quoting it', () => {
  assert.strictEqual(C.codeAskPrompt({ ...anchor, from: 1, to: 900, quote: '' }, 'summarise', '/home/owner/repo', '/home/owner'),
    'About lines 1-900 of internal/pay.go: summarise');
  assert.strictEqual(C.codeAskPrompt({ path: '/x/Makefile', from: 2, to: 2, quote: 'all:' }, 'what?', '/x', ''), '```makefile Makefile:L2-2\nall:\n```\nwhat?');
  assert.strictEqual(C.codeAskPrompt({ path: '/x/NOTES', from: 1, to: 1, quote: 'hi' }, 'what?', '/x', ''), '```text NOTES:L1-1\nhi\n```\nwhat?');
});

test('codeEditPrompt limits the edit to the lines and asks for nothing else', () => {
  assert.strictEqual(C.codeEditPrompt(anchor, 'return 2 instead', '/home/owner/repo', '/home/owner'),
    'Edit only lines 12-14 of internal/pay.go: return 2 instead. Change nothing else.');
  assert.strictEqual(C.codeEditPrompt({ ...anchor, to: 12 }, 'rename a to b. ', '/home/owner/repo', '/home/owner'),
    'Edit only line 12 of internal/pay.go: rename a to b. Change nothing else.');
});

test('codeSpan is the smallest change between two texts', () => {
  assert.strictEqual(C.codeSpan('same', 'same'), null);
  assert.deepStrictEqual(C.codeSpan('a\nb\nc\n', 'a\nB\nc\n'), { from: 2, to: 3, insert: 'B' });
  assert.deepStrictEqual(C.codeSpan('abc', 'abXbc'), { from: 2, to: 2, insert: 'Xb' });
  assert.deepStrictEqual(C.codeSpan('aaa', 'aa'), { from: 2, to: 3, insert: '' });
  assert.deepStrictEqual(C.codeSpan('', 'new'), { from: 0, to: 0, insert: 'new' });
  for (const [a, b] of [['abc', 'abXbc'], ['aaa', 'aa'], ['xyz', ''], ['ab', 'ba'], ['aa\naa', 'aa\n\naa']]) {
    const c = C.codeSpan(a, b);
    assert.strictEqual(a.slice(0, c.from) + c.insert + a.slice(c.to), b, `${a} → ${b}`);
  }
});

test('codeThreads marks one thread per first line, on this file and pane, newest first', () => {
  const th = (id, path, from, key = 's:0', kind = 'lines') => ({ id, key, anchor: { path, kind, from, to: from + 2 } });
  const list = [th('n', '/r/a.py', 3), th('o', '/r/a.py', 3), th('x', '/r/b.py', 3), th('y', '/r/a.py', 9, 's:1'),
    th('m', '/r/a.py', 1, 's:0', 'mark'), th('z', '/r/a.py', 0), th('w', '/r/a.py', 12)];
  assert.deepStrictEqual(C.codeThreads(list, '/r/a.py', 's:0').map((x) => [x.line, x.t.id]), [[3, 'n'], [12, 'w']]);
  assert.deepStrictEqual(C.codeThreads(list, '/r/a.py', '').map((x) => x.t.id), ['n', 'y', 'w']);
  assert.deepStrictEqual(C.codeThreads(undefined, '/r/a.py', 's:0'), []);
});
