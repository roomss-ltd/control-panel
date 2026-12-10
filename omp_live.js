// omp_live.js: an omp extension the control panel installs as ~/.omp/agent/extensions/cp-live.js (ompLiveInstall).
// omp writes a reply to its session file only once the reply is whole, so a chat read from that file sees nothing of
// a reply that streams for minutes. While one streams, this keeps ~/.cache/control-panel/omp/live/<omp's pid>.json
// holding the reply so far, as one omp session line; the panel's chat draws it below the turn (ompLive). By pid, as
// the panel knows the omp in a pane: a new omp writes its session file only once its first reply is whole. The file
// goes when the reply ends: the panel then reads the whole reply from the session file, as before.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DIR = join(homedir(), '.cache', 'control-panel', 'omp', 'live');
const FILE = join(DIR, process.pid + '.json');
const EVERY = 300; // ms between writes at most: the panel reads once a second

// cut keeps the end of a long string: what is being written now.
const cut = (s, n) => (typeof s === 'string' && s.length > n ? '…' + s.slice(-n) : s);

// slim is a block as the panel gets it: words and thoughts, and a tool call with its long arguments cut.
const slim = (b) =>
  b?.type === 'thinking' ? { type: 'thinking', thinking: cut(b.thinking, 16000) }
  : b?.type === 'text' ? { type: 'text', text: cut(b.text, 16000) }
  : b?.type === 'toolCall' ? { type: 'toolCall', id: b.id, name: b.name,
    arguments: Object.fromEntries(Object.entries(b.arguments || {}).map(([k, v]) => [k, cut(v, 4000)])) }
  : null;

export default function cpLive(pi) {
  let msg = null, timer = null, last = 0, wrote = false; // per binding: omp binds the factory again for each subagent
  const write = () => {
    timer = null;
    last = Date.now();
    if (!msg) return;
    wrote = true;
    const line = { type: 'message', timestamp: new Date().toISOString(),
      message: { role: 'assistant', model: msg.model, content: (msg.content || []).map(slim).filter(Boolean) } };
    try {
      mkdirSync(DIR, { recursive: true, mode: 0o700 });
      writeFileSync(FILE + '.tmp', JSON.stringify(line), { mode: 0o600 });
      renameSync(FILE + '.tmp', FILE); // the panel never reads half a write
    } catch {} // the chat goes without it; omp must not
  };
  const clear = () => { // only what this binding wrote: a subagent's reply ending leaves the main agent's file be
    if (timer) clearTimeout(timer);
    timer = null;
    msg = null;
    if (wrote) try { rmSync(FILE, { force: true }); } catch {}
    wrote = false;
  };
  pi.on('message_update', (e, ctx) => {
    if ((ctx.agent && ctx.agent.kind !== 'main') || e.message?.role !== 'assistant') return; // the pane's own agent
    msg = e.message;
    if (!timer) timer = setTimeout(write, Math.max(0, EVERY - (Date.now() - last)));
  });
  for (const ev of ['message_end', 'agent_end', 'session_shutdown']) pi.on(ev, clear);
}
