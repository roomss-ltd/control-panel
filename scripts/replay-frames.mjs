#!/usr/bin/env node
// replay-frames.mjs: plays a finished replay card back into a card file, frame by frame, the way the rewind tools
// write it while they run, so the cp:replay component can be watched (and screenshotted) without a real run.
//
//   node scripts/replay-frames.mjs <finished.json> <target.json> [--frame N] [--every MS]
//
// An eval case shows its setup, then its turns appear one by one (state rewinding → running → its grade); a
// benchmark runs its cases one after another; a run card's tasks, steps and memory appear as its clock moves.
// Each frame's createdAt (and origin, when the card has one) is shifted so that the moment it shows is the wall
// clock; every other time in a card is seconds from the run's or the invocation's start and stays as written.
// --frame N writes only frame N (0 is the first, -1 the finished card) and exits; without it every frame is written
// in turn, --every MS apart (default 1000 for eval cards, 5000 for run cards, as the producers do), ending with the
// finished card. Writes are atomic (temp + rename). No dependencies.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';

const num = (x) => (Number.isFinite(+x) && x !== null && x !== '' ? +x : null);

// evalFrames: a case from its rewind to its grade. Each frame carries __at, the moment of the original run it shows.
function evalFrames(c) {
  const turns = c.turns || [], setup = c.setup || [], rw = num(c.rewindSeconds) ?? 0, t0 = num(c.createdAt) ?? 0;
  const base = { ...c, why: undefined, output: [], reply: undefined, turns: [] };
  const frames = [{ ...base, state: 'rewinding', step: 'Rewinding the twin', progress: 0, seconds: rw / 2, __at: t0 + rw * 500,
    setup: setup.map((s, i) => ({ ...s, state: i < setup.length / 2 ? s.state : i === Math.ceil(setup.length / 2) ? 'running' : 'waiting' })) }];
  turns.forEach((t, k) => {
    const seconds = rw + (num(t.start) ?? 0) + (num(t.seconds) ?? 0) / 2;
    const tools = (t.tools || []).map((x, j, a) => (j < a.length - 1 ? x : { ...x, state: 'running', output: undefined, seconds: undefined }));
    frames.push({ ...base, state: 'running', step: `Turn ${k + 1}`, progress: (k + 1) / (turns.length + 1), seconds, __at: t0 + seconds * 1000,
      turns: [...turns.slice(0, k), { ...t, state: 'running', note: undefined, tools }] });
  });
  frames.push({ ...c, __at: t0 + (num(c.seconds) ?? 0) * 1000 });
  return frames;
}

// benchFrames: the cases run one after another; those not reached yet are waiting.
function benchFrames(b) {
  const cases = b.cases || [], frames = [];
  const waiting = (c) => ({ kind: 'eval', title: c.title, run: c.run, runDir: c.runDir, createdAt: c.createdAt, model: c.model, effort: c.effort, state: 'waiting', seconds: 0, turns: [] });
  cases.forEach((c, i) => {
    for (const f of evalFrames(c)) frames.push({ ...b, __at: f.__at, cases: [...cases.slice(0, i), f, ...cases.slice(i + 1).map(waiting)] });
  });
  frames[frames.length - 1] = { ...b, __at: frames.at(-1)?.__at ?? num(b.createdAt) ?? 0 };
  return frames;
}

// runFrames: the run card at ten points of its clock, then finished. A run card's times are seconds from the run's
// zero (mission_page.py), so frame T keeps the runs and memory rows with `at` <= T; a run that has started but not
// ended is shown running, with the seconds it has had so far. A step not reached yet is kept, not started (no
// time), so the steps keep their numbers from frame to frame.
// The writer's createdAt is close to the zero: the frame's moment is createdAt + T seconds.
function runFrames(r, n = 10) {
  const t0 = num(r.createdAt) ?? 0;
  const runs = (r.tasks || []).flatMap((t) => t.runs || []);
  const end = Math.max(1, ...runs.map((x) => (num(x.at) ?? 0) + (num(x.sec) ?? 0)), ...(r.steps || []).map((s) => num(s.at) ?? 0));
  const at = (T) => ({
    ...r, live: true, __at: t0 + T * 1000,
    steps: (r.steps || []).map((s) => (num(s.at) != null && s.at > T ? { ...s, at: null, when: '', detail: undefined } : s)),
    memory: (r.memory || []).filter((m) => (num(m.at) ?? 0) <= T),
    tasks: (r.tasks || []).map((t) => {
      const rs = (t.runs || []).filter((x) => num(x.at) <= T).map((x) => (num(x.at) + (num(x.sec) ?? 0) > T
        ? { ...x, st: 'run', sec: Math.round(T - x.at), reply: '', err: '', turns: [] } : x));
      return { ...t, runs: rs, st: rs.some((x) => x.st === 'run') ? 'run' : rs.length ? t.st : 'wait' };
    }),
  });
  const frames = Array.from({ length: n }, (_, i) => at(((i + 0.5) / n) * end));
  frames.push({ ...r, __at: t0 + end * 1000 });
  return frames;
}

// rebase shifts a frame's wall-clock times (createdAt in ms, origin in seconds) so that the moment it shows (__at)
// is now. Every other time in a card counts from a start, and moves with it.
function rebase(f, now) {
  const d = now - f.__at, sh = (x) => (num(x) != null ? num(x) + d : x);
  const out = { ...f, createdAt: sh(f.createdAt) };
  delete out.__at;
  if (num(f.origin) != null) out.origin = f.origin + d / 1000;
  if (Array.isArray(f.cases)) out.cases = f.cases.map((c) => ({ ...c, createdAt: sh(c.createdAt) }));
  return out;
}

function write(target, card) {
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(card));
  renameSync(tmp, target);
}

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? null : args.splice(i, 2)[1]; };
const only = flag('--frame'), every = flag('--every');
const [from, target] = args;
if (!from || !target) {
  console.error('usage: node scripts/replay-frames.mjs <finished.json> <target.json> [--frame N] [--every MS]');
  process.exit(2);
}
const card = JSON.parse(readFileSync(from, 'utf8'));
const frames = card.kind === 'run' ? runFrames(card) : Array.isArray(card.cases) ? benchFrames(card) : evalFrames(card);
if (only != null) {
  const i = (+only + frames.length) % frames.length;
  write(target, rebase(frames[i], Date.now()));
  console.log(`frame ${i + 1}/${frames.length} → ${target}`);
} else {
  const wait = num(every) ?? (card.kind === 'run' ? 5000 : 1000);
  for (const [i, f] of frames.entries()) {
    if (i) await new Promise((r) => setTimeout(r, wait));
    write(target, rebase(f, Date.now()));
    console.log(`frame ${i + 1}/${frames.length}`);
  }
}
