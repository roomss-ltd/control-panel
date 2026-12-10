// Unit test for omp_live.js, the omp extension that shares a reply while it streams: driven with omp's events by a
// stand-in for omp's extension API, in a temporary home.
// Run: node --test omp_live_test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('omp_live: the main agent\'s reply under way is in its live file, long text cut to its end, and goes when it ends', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-live-'));
  process.env.HOME = home; // read when the module loads
  const { default: cpLive } = await import('./omp_live.js');
  const bind = () => { const on = {}; cpLive({ on: (ev, fn) => { (on[ev] ||= []).push(fn); } }); return on; };
  const ons = { main: bind(), sub: bind() }; // omp binds the factory again for each subagent
  const emit = (ev, e, ctx) => (ons[ctx.agent.kind][ev] || []).forEach((fn) => fn(e, ctx));
  const main = { agent: { kind: 'main' } };
  const sub = { agent: { kind: 'sub' } };
  const dir = path.join(home, '.cache/control-panel/omp/live');
  const file = path.join(dir, process.pid + '.json'); // by pid: the panel knows the omp in a pane
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const long = 'x'.repeat(20000) + 'the end';
  emit('message_update', { message: { role: 'assistant', model: 'm', content: [{ type: 'thinking', thinking: 'Laying out' }] } }, main);
  emit('message_update', { message: { role: 'assistant', model: 'm', content: [{ type: 'thinking', thinking: 'Laying out the rows' },
    { type: 'toolCall', id: 't1', name: 'write', arguments: { path: '/w/a.html', content: long } }, { type: 'image' }] } }, main);
  emit('message_update', { message: { role: 'assistant', content: [{ type: 'text', text: 'a subagent' }] } }, sub);
  await wait(400);
  const e = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(e.type, 'message');
  assert.equal(e.message.role, 'assistant');
  const [think, call, ...rest] = e.message.content;
  assert.deepEqual(think, { type: 'thinking', thinking: 'Laying out the rows' }, 'the newest state, not the first');
  assert.equal(call.arguments.path, '/w/a.html');
  assert.ok(call.arguments.content.endsWith('the end') && call.arguments.content.length < 5000, 'a long argument keeps its end');
  assert.equal(rest.length, 0, 'only words, thoughts and calls');
  assert.deepEqual(fs.readdirSync(dir), [process.pid + '.json'], 'one file, the main agent\'s'); // the subagent's words aren't in it either
  assert.ok(!JSON.stringify(e).includes('a subagent'));

  emit('message_end', { message: { role: 'assistant' } }, sub);
  assert.ok(fs.existsSync(file), 'a subagent\'s reply ending leaves it be');
  emit('message_end', { message: { role: 'assistant' } }, main);
  assert.ok(!fs.existsSync(file), 'gone when the reply ends');
  fs.rmSync(home, { recursive: true, force: true });
});
