// Payloads a model reply (or a page an agent wrote) can carry, against the places the panel draws them: each one
// must stay text, or stay where it was put. Run: node --test render_sec_test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

globalThis.window = globalThis;
const lib = require('./web/lib.js');
globalThis.md = lib.md;
globalThis.esc = lib.esc;
globalThis.mdInline = lib.mdInline;
globalThis.ic = (n) => `<svg class="i"><use href="#i-${n}"/></svg>`;
globalThis.richPill = () => null;
const { CPC } = require('./web/components.js');
require('./web/parts/comp-rich.js');
const PARTS = new Map(globalThis.CPC_PARTS);

test('md: markup, scripts and javascript: links in a reply stay text', () => {
  const h = lib.md('<img src=x onerror=alert(1)>\n\n[a](javascript:alert(1)) [b](https://x.com/"onmouseover="alert(1))\n\n| <b>c</b> |\n|---|\n| `</code><script>` |');
  assert.ok(!/<img|<script|<b>/.test(h), h);
  assert.ok(!/href="javascript/i.test(h), h);
  assert.match(h, /href="https:\/\/x\.com\/&quot;onmouseover=&quot;alert\(1"/); // the quote can't end the href
});

test('J.A.R.V.I.S: a file link nested in a link\'s URL never puts its card inside the href', () => {
  const h = CPC.md('[go](https://example.com/[x](/tmp/y.txt)) and ![p](https://e.com/a.png?[i](/tmp/z.png))', { chat: 'jarvis' }, { files: true });
  assert.ok(!/href="[^"]*</.test(h), h); // before: href="https://example.com/<a class="ai-file" … data-cpc-open landed on the link
  assert.ok(!h.includes('ai-file"'), h);
  assert.match(h, /<a href="https:\/\/example\.com\/" target="_blank"/);
  assert.match(CPC.md('see [x](/tmp/y.txt)', { chat: 'jarvis' }, { files: true }), /<a class="ai-file" href="\/api\/ai\/file\?path=%2Ftmp%2Fy\.txt" data-cpc-open="file:\/tmp\/y\.txt"/);
});

test('buttons and table: unsafe targets and links are refused, sent text stays in its attribute', () => {
  const b = PARTS.get('buttons').render([{ label: 'a', url: 'javascript:alert(1)' }, { label: 'b', open: 'url:/hermes/../api/x' },
    { label: 'c', open: 'url://evil.com' }, { label: 'd', send: '" data-cpc-open="url:https://evil.com' }], {});
  assert.strictEqual((b.match(/ disabled>/g) || []).length, 3, b);
  assert.ok(!/\sdata-cpc-open="/.test(b), b);
  assert.match(b, /data-cpc-send="&quot; data-cpc-open=&quot;url:https:\/\/evil\.com"/);
  const t = PARTS.get('table').render({ columns: [{ key: 'l', type: 'link' }, { key: 'p', type: 'pane' }],
    rows: [{ l: { url: 'javascript:alert(1)', label: '<b>x</b>' }, p: '"><img src=x>' }] });
  assert.match(t, /href="#"/);
  assert.ok(!/<b>x|<img/.test(t), t);
});

// artside.js's message listener, in a sandbox with the page's globals stubbed: the page is an agent's HTML,
// whose own scripts can post what review.js posts
function artside(active) {
  const handlers = [], calls = [];
  const frame = { contentWindow: { postMessage() {} }, hidden: true };
  const ctx = vm.createContext({ addEventListener: (t, f) => t === 'message' && handlers.push(f), $: () => frame, navigator: { userActivation: { isActive: active } }, calls });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'web/artside.js'), 'utf8'), ctx);
  vm.runInContext(`AS.path = '/tmp/page.html'; AS.ctx = { kind: 'main' };
    asHead = () => {}; asList = () => {}; asSave = async () => { calls.push('save'); };
    asSend = async () => { calls.push('send'); }; asReply = async () => { calls.push('reply'); }; asThreads = async () => { calls.push('threads'); };`, ctx);
  const post = (data) => handlers[0]({ source: frame.contentWindow, data });
  return { post, calls };
}

test('artifact panel: a save the page posts by itself is kept for Send; one made with a click or key goes', async () => {
  const mark = { id: 'm1', kind: 'pin', text: 'approve the deploy', target: 'body' };
  const idle = artside(false);
  await idle.post({ type: 'cp-comments', op: 'save', comments: [mark] });
  await idle.post({ type: 'cp-comments', op: 'save', comments: [mark], reply: 'm1', text: 'yes' });
  assert.deepStrictEqual(idle.calls, ['save', 'save']);
  const owner = artside(true);
  await owner.post({ type: 'cp-comments', op: 'save', comments: [mark] });
  await owner.post({ type: 'cp-comments', op: 'save', comments: [mark], reply: 'm1', text: 'yes' });
  assert.deepStrictEqual(owner.calls, ['save', 'send', 'save', 'reply']);
});
