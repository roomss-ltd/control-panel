// Unit tests for the component registry (web/components.js): the validator, the fence extractor, the cards, the
// cache keys and the J.A.R.V.I.S file links, plus the gate over every spec in web/components/ (each one's fields,
// schema keywords and examples). Run: node --test components_test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const lib = require('./web/lib.js');

globalThis.md = lib.md; // components.js calls lib.js's md and esc at call time, as in the page
globalThis.esc = lib.esc;
const { CPC, fences, attrs, validate, jsonErrAt, keys, open, example, richLocalRe, local } = require('./web/components.js');

// the test specs (testdata/cpc), skipping the deliberately malformed ones
const fixtures = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => {
  try { const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); return s.name === f.slice(0, -5) ? [s] : []; } catch { return []; }
});
CPC.load(fixtures(path.join(__dirname, 'testdata/cpc')));
const claude = { chat: 'claude' }, jarvis = { chat: 'jarvis' };
const msgs = (schema, v) => validate(schema, v).map((e) => (e.path ? e.path + ': ' : '') + e.msg);

// ---- the validator ----

test('type: names, arrays of names, integer against number', () => {
  assert.deepStrictEqual(msgs({ type: 'array' }, 'x'), ['expected an array, got a string']);
  assert.deepStrictEqual(msgs({ type: ['string', 'number'] }, {}), ['expected a string or a number, got an object']);
  assert.deepStrictEqual(msgs({ type: 'integer' }, 1.5), ['expected an integer, got a number']);
  assert.deepStrictEqual(msgs({ type: 'integer' }, 2), []);
  assert.deepStrictEqual(msgs({ type: 'null' }, false), ['expected null, got a boolean']);
  assert.deepStrictEqual(msgs({ type: 'boolean' }, null), ['expected a boolean, got null']);
  assert.deepStrictEqual(msgs({ type: 'object' }, []), ['expected an object, got an array']);
});

test('enum and const', () => {
  assert.deepStrictEqual(msgs({ enum: ['line', 'bar', 'pie'] }, 'area'), ['must be one of line, bar, pie']);
  assert.match(msgs({ enum: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] }, 0)[0], /^must be one of 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, …$/);
  assert.deepStrictEqual(msgs({ const: 'a' }, 'b'), ['must be "a"']);
  assert.deepStrictEqual(msgs({ const: { x: 1 } }, { x: 1 }), []);
});

test('required, properties and additionalProperties, with paths', () => {
  const s = { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string' }, n: { type: 'number' } } };
  assert.deepStrictEqual(msgs(s, {}), ['missing required field "path"']);
  assert.deepStrictEqual(msgs(s, { path: 'x', n: 'one' }), ['n: expected a number, got a string']);
  assert.deepStrictEqual(msgs(s, { path: 'x', extra: 1 }), ['extra: unknown field (this takes path, n)']);
  assert.deepStrictEqual(msgs({ type: 'object', properties: { a: { type: 'number' } } }, { b: 'free' }), []); // additional fields allowed by default
});

test('items, minItems and maxItems, with nested paths', () => {
  const s = { type: 'object', properties: { datasets: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'object', properties: { data: { type: 'array', items: { type: 'number' } } } } } } };
  assert.deepStrictEqual(msgs(s, { datasets: [] }), ['datasets: needs at least 1 item']);
  assert.deepStrictEqual(msgs(s, { datasets: [{}, {}, {}] }), ['datasets: has 3 items; at most 2']);
  assert.deepStrictEqual(msgs(s, { datasets: [{ data: [1, 'two'] }] }), ['datasets[0].data[1]: expected a number, got a string']);
  assert.deepStrictEqual(msgs(s, { datasets: [{ data: 'x' }] }), ['datasets[0].data: expected an array, got a string']);
});

test('minLength, maxLength and pattern', () => {
  assert.deepStrictEqual(msgs({ minLength: 1 }, ''), ['must not be empty']);
  assert.deepStrictEqual(msgs({ minLength: 3 }, 'ab'), ['must be at least 3 characters']);
  assert.deepStrictEqual(msgs({ maxLength: 2 }, 'abc'), ['must be at most 2 characters (it has 3)']);
  assert.deepStrictEqual(msgs({ maxLength: 2 }, '😀😀'), []); // characters, not UTF-16 units
  assert.deepStrictEqual(msgs({ pattern: '^[0-9]+(-[0-9]+)?$' }, '40-x'), ['must match ^[0-9]+(-[0-9]+)?$']);
  assert.deepStrictEqual(msgs({ pattern: '\\.json$' }, '/tmp/a.json'), []);
});

test('minimum and maximum', () => {
  assert.deepStrictEqual(msgs({ type: 'number', minimum: 0, maximum: 100 }, -1), ['must be at least 0']);
  assert.deepStrictEqual(msgs({ type: 'number', minimum: 0, maximum: 100 }, 101), ['must be at most 100']);
  assert.deepStrictEqual(msgs({ type: 'number', minimum: 0, maximum: 100 }, 100), []);
});

test('local $ref with $defs, and a bad $ref', () => {
  const s = { $defs: { b: { type: 'object', required: ['label'] } }, type: 'array', items: { $ref: '#/$defs/b' } };
  assert.deepStrictEqual(msgs(s, [{ label: 'x' }, {}]), ['[1]: missing required field "label"']);
  assert.match(msgs({ $ref: '#/$defs/nope' }, 1)[0], /bad \$ref/);
});

test('anyOf: one match is enough; none lists each branch\'s first error', () => {
  const s = { type: 'object', anyOf: [{ required: ['datasets'] }, { required: ['sets'] }] };
  assert.deepStrictEqual(msgs(s, { sets: [] }), []);
  assert.deepStrictEqual(msgs(s, {}), ['matches none of: (1) missing required field "datasets"; (2) missing required field "sets"']);
});

test('oneOf: exactly one; the const-picked branch reports its own errors', () => {
  const pick = JSON.parse(fs.readFileSync(path.join(__dirname, 'testdata/cpc/pick.json'), 'utf8')).schema;
  assert.deepStrictEqual(msgs(pick, { kind: 'a', props: { title: 'x' } }), []);
  assert.deepStrictEqual(msgs(pick, { kind: 'b', props: {} }), ['props: missing required field "rows"']); // the b card's props, not a's
  assert.deepStrictEqual(msgs(pick, { kind: 'b', props: { rows: ['x'] } }), ['props.rows[0]: expected a number, got a string']);
  assert.match(msgs(pick, { kind: 'c', props: {} })[0], /^matches none of: \(1\) kind: must be "a"; \(2\) kind: must be "b"$/);
  assert.deepStrictEqual(msgs({ oneOf: [{ type: 'number' }, { type: 'integer' }] }, 3), ['matches more than one of its 2 forms']);
  const buttons = { oneOf: [{ type: 'array' }, { type: 'object', required: ['buttons'] }] };
  assert.deepStrictEqual(msgs(buttons, 'go'), ['matches none of: (1) expected an array, got a string; (2) expected an object, got a string']);
});

test('at most 20 errors', () => {
  assert.strictEqual(validate({ type: 'array', items: { type: 'string' } }, Array(50).fill(1)).length, 20);
});

// ---- the extractor and the md stage ----

test('fences: cp: always; a bare alias only in J.A.R.V.I.S', () => {
  assert.strictEqual(fences('```cp:demo\n{}\n```', 'claude').blocks[0].name, 'demo');
  assert.strictEqual(fences('```pick\n{}\n```', 'jarvis').blocks[0].name, 'pick');
  assert.strictEqual(fences('```pick\n{}\n```', 'claude').blocks.length, 0);
  assert.strictEqual(fences('```json\n{}\n```', 'jarvis').blocks.length, 0);
  assert.strictEqual(fences(' ```cp:demo\n{}\n```', 'claude').blocks.length, 0); // column 0 only
});

test('fences: a 4-backtick fence holds a line of three; a cp: block inside other code stays code', () => {
  const { blocks } = fences('````cp:note\n<p>a</p>\n```\nstill body\n````\nafter', 'claude');
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].body, '<p>a</p>\n```\nstill body');
  assert.strictEqual(fences('````md\n```cp:demo\n{}\n```\n````', 'claude').blocks.length, 0);
});

test('attrs: unquoted, double- and single-quoted, typed by the schema', () => {
  const schema = { properties: { height: { type: 'integer' }, wide: { type: 'boolean' } } };
  assert.deepStrictEqual(attrs('title="Pricing \\"v2\\"" height=480 sub=\'a b\' wide=true', schema), { title: 'Pricing "v2"', height: 480, sub: 'a b', wide: true });
  assert.deepStrictEqual(attrs('height=480'), { height: '480' }); // no schema: a string
  const { blocks } = fences('```cp:note title="Hello world" height=300\n<b>x</b>\n```', 'claude');
  assert.strictEqual(blocks[0].attrs, 'title="Hello world" height=300');
});

test('CPC.md: a valid block is a figure with its source; html bodies carry their attrs', () => {
  const h = CPC.md('Look:\n\n```cp:demo\n{"title":"Q","items":[{"label":"a"}]}\n```\n\nDone.', claude, {});
  assert.match(h, /<p>Look:<\/p><figure class="cpc cpc-demo" data-cpc="demo" data-cpc-id="\w+"><span class="cpc-ph">Demo<\/span><template class="cpc-src">\{&quot;title&quot;/);
  assert.match(h, /<\/figure><p>Done\.<\/p>$/);
  const n = CPC.md('```cp:note title="Hello world" height=300\n<b>x</b>\n```', claude, {});
  assert.match(n, /class="cpc cpc-note cpc-wide"/);
  assert.match(n, /data-cpc-a="title=&quot;Hello world&quot; height=300"/);
  assert.match(n, /<template class="cpc-src">&lt;b&gt;x&lt;\/b&gt;<\/template>/);
});

test('CPC.md: in the Claude chat a bare alias and a ```json sample stay code', () => {
  const h = CPC.md('```pick\n{"kind":"a","props":{"title":"x"}}\n```\n\n```json\n{"a": 1}\n```', claude, {});
  assert.doesNotMatch(h, /<figure/);
  assert.strictEqual((h.match(/<div class="cb">/g) || []).length, 2);
  assert.match(h, /<span class="cb-l">pick<\/span>/);
  assert.match(h, /<span class="cb-l">json<\/span>/);
  assert.match(CPC.md('```pick\n{"kind":"a","props":{"title":"x"}}\n```', jarvis, {}), /<figure class="cpc cpc-pick"/);
});

test('CPC.md: an open fence is a wait card while streaming, an error once finished', () => {
  const w = CPC.md('Here it comes\n\n```cp:demo\n{"title":"Q","ite', claude, { partial: true });
  assert.match(w, /<figure class="cpc cpc-wait" data-cpc-done>.*Drawing the demo….*<span class="cpc-wait-n">17 B<\/span>/);
  const e = CPC.md('```cp:demo\n{"title":"Q"}', claude, {});
  assert.match(e, /class="cpc cpc-err"/);
  assert.match(e, /the block was never closed/);
});

test('CPC.md: invalid JSON names its line, column and position', () => {
  const e = CPC.md('```cp:demo\n{"title": "Q",\n "items": }\n```', claude, {});
  assert.match(e, /⚠ Demo didn't draw/);
  assert.match(e, /invalid JSON at line 2, column 11 \(position 25\)/);
  assert.strictEqual(jsonErrAt('{"a":1,}'), 7);
  assert.strictEqual(jsonErrAt('[1, 2'), 5);
  assert.strictEqual(jsonErrAt('{"a": "x\\q"}'), 9);
  assert.strictEqual(jsonErrAt('{"a": [1, {"b": null}]}'), -1);
});

test('CPC.md: schema errors list their paths; unknown names and big bodies are errors', () => {
  const e = CPC.md('```cp:demo\n{"title": 5, "items": [{"value": 1}]}\n```', claude, {});
  assert.match(e, /<li><code>title<\/code>: expected a string, got a number<\/li>/);
  assert.match(e, /<li><code>items\[0\]<\/code>: missing required field &quot;label&quot;<\/li>/);
  assert.match(e, /<details class="cpc-err-src"><summary>Show source<\/summary><pre><code>\{&quot;title&quot;: 5/);
  const u = CPC.md('```cp:nosuch\n{}\n```', claude, {});
  assert.match(u, /⚠ cp:nosuch didn't draw/);
  assert.match(u, /no component called &quot;nosuch&quot;/);
  const big = CPC.md('```cp:demo\n{"title":"' + 'x'.repeat(5000) + '"}\n```', claude, {});
  assert.match(big, /the body is 4\.9 KB; this component takes at most 4\.0 KB/);
});

test('error card: Ask Claude to fix only in the Claude chat, sending the errors back', () => {
  const c = CPC.md('```cp:demo\n{}\n```', claude, {});
  assert.match(c, /<button type="button" class="btn sm cpc-fix" data-cpc-send="The cp:demo block above didn&#39;t draw: missing required field &quot;title&quot;; missing required field &quot;items&quot;\. Send it again, corrected\.">Ask Claude to fix<\/button>/);
  assert.doesNotMatch(CPC.md('```cp:demo\n{}\n```', jarvis, {}), /Ask Claude to fix/);
  const many = CPC.errorCard('demo', Array.from({ length: 5 }, (_, i) => ({ path: 'a' + i, msg: 'bad' })), '{}', claude);
  assert.strictEqual((many.match(/<li>/g) || []).length, 3);
  assert.match(many, /and 2 more/);
});

test('parts: render is inlined (done unless it also mounts); mount-only leaves the placeholder', () => {
  CPC.part('pick', { render: (d) => `<b class="pk">${lib.esc(d.props.title || d.props.rows.join(','))}</b>` });
  const r = CPC.md('```cp:pick\n{"kind":"a","props":{"title":"<hi>"}}\n```', claude, {});
  assert.match(r, /data-cpc-done><b class="pk">&lt;hi&gt;<\/b><template class="cpc-src">/);
  (globalThis.CPC_PARTS || []).push(['note', { render: () => '<i>n</i>', mount() {} }]); // the array is wrapped: a push registers
  assert.match(CPC.md('```cp:note\n<b>x</b>\n```', claude, {}), /data-cpc-a=|data-cpc-id="\w+"><i>n<\/i>/);
  assert.doesNotMatch(CPC.md('```cp:note\n<b>x</b>\n```', claude, {}), /data-cpc-done/);
  CPC.part('pick', { render() { throw new Error('boom'); } });
  assert.match(CPC.md('```cp:pick\n{"kind":"a","props":{"title":"x"}}\n```', claude, {}), /class="cpc cpc-err".*boom/);
  CPC.part('pick', { render: () => '<b class="pk">ok</b>' });
});

test('id:n keys: two copies of one source each get their own node, per chat', () => {
  assert.deepStrictEqual(keys(['a', 'b', 'a', 'a']), ['a:0', 'b:0', 'a:1', 'a:2']);
  assert.deepStrictEqual(keys(['a', 'a'], 's:1'), ['s:1|a:0', 's:1|a:1']); // a pane's key: the same block in two panes never shares a node
  assert.notDeepStrictEqual(keys(['a'], 's:1'), keys(['a'], 's:2'));
  const h = CPC.md('```cp:demo\n{"title":"Q","items":[{"label":"a"}]}\n```\n\n```cp:demo\n{"title":"Q","items":[{"label":"a"}]}\n```', claude, {});
  const ids = [...h.matchAll(/data-cpc-id="(\w+)"/g)].map((m) => m[1]);
  assert.strictEqual(ids.length, 2);
  assert.strictEqual(ids[0], ids[1]);
  assert.deepStrictEqual(keys(ids), [ids[0] + ':0', ids[0] + ':1']);
  const other = CPC.md('```cp:demo\n{"title":"R","items":[{"label":"a"}]}\n```', claude, {}).match(/data-cpc-id="(\w+)"/)[1];
  assert.notStrictEqual(other, ids[0]);
});

// ---- J.A.R.V.I.S files ----

test('RICH_LOCAL: unchanged without a home; links under window.cpHome become file cards', () => {
  assert.strictEqual(richLocalRe('').source, String.raw`(!?)\[([^\]\n]*)\]\(((?:~|\/home\/[^/\s)]+|\/root|\/tmp)\/[^)\s]+)\)|^MEDIA:\s*(\S+)\s*$`);
  assert.doesNotMatch(CPC.md('[x](/srv/home/a.pdf)', CPC.jarvisCtx(), { files: true }), /ai-file/);
  globalThis.cpHome = '/srv/home';
  const h = CPC.md('[x](' + globalThis.cpHome + '/a.pdf)', CPC.jarvisCtx(), { files: true });
  assert.match(h, /<a class="ai-file" href="\/api\/ai\/file\?path=%2Fsrv%2Fhome%2Fa\.pdf" data-cpc-open="file:\/srv\/home\/a\.pdf" target="_blank" rel="noopener">/);
  assert.ok([...'see [r](~/r.txt) and\nMEDIA: /srv/home/p.png'.matchAll(local())].length === 2); // assistant.js reads it this way
  assert.match(CPC.md('![shot](~/s.png)', CPC.jarvisCtx(), { files: true }), /<a class="ai-img" href="\/api\/ai\/file\?path=%2Fsrv%2Fhome%2Fs\.png"/);
  assert.doesNotMatch(CPC.md('[x](/srv/home/a.pdf)', claude, { files: false }), /ai-file/); // the Claude chat has its own file cards
});

test('the <details> pass folds, with components and files inside', () => {
  const h = CPC.md('<details><summary>More</summary>\n\n```pick\n{"kind":"b","props":{"rows":[1]}}\n```\n\n[f](/tmp/f.csv)\n</details>', jarvis, { files: true });
  assert.match(h, /<details class="ai-det"><summary>More<\/summary><div class="md">.*<figure class="cpc cpc-pick".*<a class="ai-file" href="\/api\/ai\/file\?path=%2Ftmp%2Ff\.csv".*<\/details>/s);
});

test('error card: Ask Claude to fix ends an error that ends in a colon with one full stop, not ":."', () => {
  const c = CPC.errorCard('demo', [{ path: '', msg: 'Parse error on line 2:' }], '', claude);
  assert.match(c, /didn&#39;t draw: Parse error on line 2\. Send it again/);
});

test('CPC.paths: the files a message\'s components show, resolved as they do; html bodies, bad JSON and plain code give none', () => {
  const t = 'Here:\n```cp:demo\n{"files":[{"path":"out/a.pdf"},{"path":"~/b.mp3"}]}\n```\n```cp:demo\n{"path":"/tmp/c.html"}\n```\n' +
    '```cp:note\n{"path":"/x.pdf"}\n```\n```cp:demo\n{bad\n```\n```json\n{"path":"/y.pdf"}\n```';
  assert.deepStrictEqual(CPC.paths(t, '/r'), ['/r/out/a.pdf', '/srv/home/b.mp3', '/tmp/c.html']);
  assert.deepStrictEqual(CPC.paths('report.pdf, no components', '/r'), []);
});

test('CPC.md: the Claude chat\'s [text](path) links open the file; J.A.R.V.I.S keeps its own file cards', () => {
  const c = CPC.md('See [report](out/report.pdf), [line](web/app.js#L42) and [docs](https://example.com/d).', claude, { files: false });
  assert.match(c, /<a class="md-file" data-openfile="out\/report\.pdf" role="link" tabindex="0">report<\/a>/);
  assert.match(c, /data-openfile="web\/app\.js#L42"/);
  assert.match(c, /<a href="https:\/\/example\.com\/d" target="_blank"/);
  assert.doesNotMatch(CPC.md('See [report](out/report.pdf).', jarvis, {}), /data-openfile/);
});

test('CPC.abs: ~, absolute, and relative to the chat\'s repository', () => {
  assert.strictEqual(CPC.abs('~/x/y.md'), '/srv/home/x/y.md');
  assert.strictEqual(CPC.abs('/etc/hosts', { cwd: '/r' }), '/etc/hosts');
  assert.strictEqual(CPC.abs('./web/app.js', { cwd: '/r/' }), '/r/web/app.js');
  assert.strictEqual(CPC.abs('web/app.js', {}), 'web/app.js');
});

test('example: the fence outgrows a backtick line the extractor would close on, indented too', () => {
  const note = { name: 'note', body: 'html' };
  const b = example(note, { body: '<h1>Hi</h1>\n  ```\nstill body', attrs: { title: 'A "q"' } });
  assert.strictEqual(b, '````cp:note title="A \\"q\\""\n<h1>Hi</h1>\n  ```\nstill body\n````\n');
  const { blocks } = fences(b, 'claude');
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].body, '<h1>Hi</h1>\n  ```\nstill body');
  assert.match(example({ name: 'demo', body: 'json' }, { a: 1 }), /^```cp:demo\n\{\n  "a": 1\n\}\n```\n$/);
});

test('CPC.md: private-use token characters in the text are never taken for the registry\'s own', () => {
  const blk = '```cp:demo\n{"title":"Q","items":[{"label":"a"}]}\n```';
  const h = CPC.md('[a](http://a/\uE0000\uE001) and \uE0020\uE003\n\n' + blk, jarvis, { files: true });
  assert.strictEqual((h.match(/<figure/g) || []).length, 1);
  assert.doesNotMatch(h, /href="[^"]*</);
  assert.doesNotMatch(h, /[\uE000-\uE003]/);
});

// ---- ctx and the open dispatcher ----

test('claudeCtx: cwd is the pane\'s git root, else its folder (~ expanded), so relative paths resolve', () => {
  globalThis.cpHome = '/srv/home';
  globalThis.D = { key: 's:1', session: 's', pane: 1 };
  const pane = (p) => { globalThis.findPane = () => (p ? { p } : null); return CPC.claudeCtx(); };
  assert.strictEqual(pane({ git: { root: '/r' }, agent: { cwd: '~/tmp/x' } }).cwd, '/r');
  const ctx = pane({ agent: { cwd: '~/tmp/x' } }); // a folder that is no repository
  assert.strictEqual(ctx.cwd, '/srv/home/tmp/x');
  assert.strictEqual(CPC.abs('reply.md', ctx), '/srv/home/tmp/x/reply.md');
  assert.strictEqual(pane({ agent: { cwd: '/opt/w' } }).cwd, '/opt/w');
  assert.strictEqual(pane(null).cwd, '');
  assert.deepStrictEqual(pane(null).side, { kind: 'pane', key: 's:1', session: 's', pane: 1 });
});

test('open: refuses every target not on its list; a url only http(s) or this panel\'s /hermes/', () => {
  const calls = [], warns = [], warn = console.warn;
  Object.assign(globalThis, {
    open: (u, ...a) => calls.push(['window.open', u, ...a]),
    setView: (v) => calls.push(['setView', v]),
    jumpGo: (o) => calls.push(['jumpGo', o.key]),
    aiGo: (t) => calls.push(['aiGo', t]),
    cpOpenFile: (p, o) => calls.push(['cpOpenFile', p, o.line, o.to]),
    artSide: (p, t, side) => calls.push(['artSide', p, t, side.kind]),
    location: { origin: 'https://panel.example.com' },
  });
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const refused = ['url:javascript:alert(1)', 'url:data:text/html,<script>alert(1)</script>', 'url://evil.example', 'url:JAVASCRIPT:x',
      'url:vbscript:msgbox(1)', 'url:/hermes/../api/me', 'url:/hermes/%2e%2e/api/me', 'url:/hermes/..%2fapi', 'url:/hermes\\..\\api', 'url:/api/me',
      'url:', 'evil:thing', '__proto__:x', 'constructor:x', 'page:nope', 'nope', 'pane:', 'file:', 'control:overview'];
    for (const t of refused) open(t, claude);
    CPC.jarvisCtx().open('control:anything'); // J.A.R.V.I.S: only its seven tabs
    CPC.jarvisCtx().open('thread:1');
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(warns.length, refused.length + 2);
    open('url:javascript:alert(1)', claude);
    assert.strictEqual(warns.length, refused.length + 2, 'each refused target is logged once');
    open('url:https://example.com', claude);
    open('url:/hermes/x?y=1', claude);
    open('page:ci', claude);
    open('term', claude);
    open('pane:work:3', claude);
    open('file:reply.md#L3-5', { cwd: '/r' });
    CPC.jarvisCtx().open('control:memory');
    CPC.jarvisCtx().open('file:/tmp/r/plan.html'); // J.A.R.V.I.S: a page beside it, any other file in the viewers
    CPC.jarvisCtx().open('file:/tmp/r/plan.pdf');
    open('file:/tmp/r/plan.html', claude); // a pane chat: the viewer decides (artSide with its pane's ctx)
    assert.deepStrictEqual(calls, [
      ['window.open', 'https://example.com/', '_blank', 'noopener'],
      ['window.open', 'https://panel.example.com/hermes/x?y=1', '_blank', 'noopener'],
      ['setView', 'ci'], ['setView', 'term'], ['jumpGo', 'work:3'], ['cpOpenFile', '/r/reply.md', 3, 5], ['aiGo', 'control:memory'],
      ['artSide', '/tmp/r/plan.html', 'plan.html', 'main'], ['cpOpenFile', '/tmp/r/plan.pdf', 0, 0], ['cpOpenFile', '/tmp/r/plan.html', 0, 0]]);
  } finally { console.warn = warn; }
});

// ---- what the chats build on the registry ----

test('the Claude chat lifts a finished turn\'s message out of its fold only when it draws a component', () => {
  // app.js chatHTML asks mdc(text), this CPC.md, whether a message draws; the turns of the acceptance shot
  const draws = (t) => CPC.md(t, claude, { files: false }).includes('<figure class="cpc');
  const cp = '```cp:demo\n{"title":"Q","items":[{"label":"a"}]}\n```';
  assert.strictEqual(draws(cp), true, 'only a component');
  assert.strictEqual(draws('Checking the file first.\n\n' + cp + '\n\nThat is the queue.'), true, 'a component with narration');
  assert.strictEqual(draws('Checking the file first.'), false, 'narration stays in the fold');
  assert.strictEqual(draws('The skill takes a block like this:\n\n````md\n' + cp + '\n````'), false, 'a quoted cp: example stays in the fold');
});

test('comp-file: a relative path resolves against the chat\'s repository at mount; without one the card says so', async () => {
  // page stand-ins for the part (files.js, app.js, lib.js) and just enough DOM for its mount
  const saved = { fetch: globalThis.fetch };
  globalThis.window = { CPC, CPC_PARTS: [] }; // the registry's resolver, and a queue of its own (the gate below draws without it)
  Object.assign(globalThis, { FM_KIND: { pdf: 'pdf' }, extOf: (p) => p.split('.').pop(), KIND: [], fxBadge: () => '', tilde: (p) => p, ic: () => '',
    fmRaw: (p) => '/api/fs/raw?path=' + encodeURIComponent(p), normPath: lib.normPath, $: (sel, c) => c.sz,
    document: { createElement: () => ({ set innerHTML(h) { this.content = { html: h }; } }) } }); // a template; no createRange
  require('./web/parts/comp-file.js');
  const file = new Map(globalThis.window.CPC_PARTS).get('file');
  const asked = [];
  globalThis.fetch = (u) => { asked.push(u); return Promise.resolve({ ok: false, status: 404 }); };
  const mount = (ctx) => {
    let html = '', cards = [];
    const el = {
      querySelector: () => ({ replaceWith: (frag) => { html = frag.html; } }),
      querySelectorAll: () => (cards = [...html.matchAll(/data-path="([^"]*)"/g)].map((m) => {
        const c = { dataset: { path: m[1] }, sz: { textContent: '' }, gone: false };
        c.classList = { add: (k) => { c[k] = true; } };
        return c;
      })),
    };
    file.mount(el, { path: 'docs/plan.pdf' }, ctx);
    return cards;
  };
  try {
    const [inRepo] = mount({ chat: 'claude', cwd: '/srv/repo' });
    assert.strictEqual(inRepo.dataset.path, '/srv/repo/docs/plan.pdf');
    assert.deepStrictEqual(asked, ['/api/fs/raw?path=%2Fsrv%2Frepo%2Fdocs%2Fplan.pdf']);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(inRepo.sz.textContent, 'not found');
    const [none] = mount({ chat: 'jarvis', cwd: '' });
    assert.strictEqual(none.dataset.path, 'docs/plan.pdf');
    assert.strictEqual(none.gone, true);
    assert.strictEqual(none.sz.textContent, 'not an absolute path');
    assert.strictEqual(asked.length, 1, 'no request for a path the panel would refuse');
  } finally {
    globalThis.fetch = saved.fetch;
    for (const k of ['window', 'FM_KIND', 'extOf', 'KIND', 'fxBadge', 'tilde', 'ic', 'fmRaw', '$', 'document']) delete globalThis[k];
  }
});

// ---- the gate: every spec in web/components/ ----

const KEYWORDS = new Set(['type', 'enum', 'const', 'required', 'properties', 'additionalProperties', 'items', 'minItems', 'maxItems',
  'minLength', 'maxLength', 'minimum', 'maximum', 'pattern', 'anyOf', 'oneOf', '$ref', '$defs', 'description', 'default', 'title', 'examples']);
// keywordsOutside: the schema keywords the registry's validator doesn't support (a spec must use none)
function keywordsOutside(s, where = 'schema', out = []) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return out;
  for (const [k, v] of Object.entries(s)) {
    if (!KEYWORDS.has(k)) out.push(`${where}.${k}`);
    if (k === 'additionalProperties' && typeof v !== 'boolean') out.push(`${where}.additionalProperties is not a boolean`);
    if (k === 'properties' || k === '$defs') for (const [n, x] of Object.entries(v || {})) keywordsOutside(x, `${where}.${k}.${n}`, out);
    if (k === 'items') keywordsOutside(v, where + '.items', out);
    if (k === 'anyOf' || k === 'oneOf') (v || []).forEach((x, i) => keywordsOutside(x, `${where}.${k}[${i}]`, out));
  }
  return out;
}
const specDir = path.join(__dirname, 'web/components');
const specFiles = fs.existsSync(specDir) ? fs.readdirSync(specDir).filter((f) => f.endsWith('.json')).sort() : [];

test('web/components: every spec has its fields, a supported schema and valid examples', { skip: !specFiles.length && 'no specs in this tree yet' }, () => {
  const all = specFiles.map((f) => [f, JSON.parse(fs.readFileSync(path.join(specDir, f), 'utf8'))]);
  CPC.load(all.map(([, s]) => s));
  const names = new Map();
  for (const [f, s] of all) {
    const at = f + ': ';
    assert.strictEqual(s.name, f.slice(0, -5), at + 'name is the file name');
    assert.match(s.name, /^[a-z][a-z0-9-]{0,30}$/, at + 'name');
    assert.ok(['json', 'html', 'text'].includes(s.body), at + 'body');
    for (const k of ['title', 'summary']) assert.ok(typeof s[k] === 'string' && s[k].trim(), at + k);
    for (const k of ['when', 'avoid']) assert.ok(Array.isArray(s[k]) && s[k].length && s[k].every((x) => typeof x === 'string' && x.trim()), at + k);
    for (const k of ['live', 'wide']) assert.ok(s[k] === undefined || typeof s[k] === 'boolean', at + k);
    assert.ok(s.chats === undefined || (Array.isArray(s.chats) && s.chats.every((c) => c === 'claude' || c === 'jarvis')), at + 'chats');
    assert.ok(s.maxBytes === undefined || Number.isInteger(s.maxBytes), at + 'maxBytes');
    assert.ok(Array.isArray(s.examples) && s.examples.length, at + 'at least one example');
    if (s.body === 'json') assert.ok(s.schema && typeof s.schema === 'object', at + 'schema');
    assert.deepStrictEqual(keywordsOutside(s.schema).concat(keywordsOutside(s.attrs, 'attrs')), [], at + 'schema keywords');
    for (const n of [s.name, ...(s.aliases || [])]) {
      assert.ok(!names.has(n) || names.get(n) === s.name, `${at}${n} is also ${names.get(n)}`);
      names.set(n, s.name);
    }
    s.examples.forEach((ex, i) => {
      const where = `${at}example ${i + 1}`;
      if (s.body === 'json') {
        assert.deepStrictEqual(validate(s.schema, ex), [], where);
        assert.ok(Buffer.byteLength(JSON.stringify(ex)) <= (s.maxBytes || 65536), where + ' size');
      } else {
        assert.ok(ex && typeof ex.body === 'string', where + ' body');
        assert.deepStrictEqual(s.attrs ? validate(s.attrs, ex.attrs || {}) : [], [], where + ' attrs');
      }
      // and the whole way, as a fenced block in the Claude chat (the extractor, attrs and size cap too)
      assert.doesNotMatch(CPC.md(example(s, ex), claude, {}), /cpc-err/, where + ' drawn as a block');
    });
  }
});
