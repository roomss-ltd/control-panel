'use strict';

// ---------- components: the registry both chats draw their components through (docs/registry.md) ----------
// Besides markdown, a model reply can carry fenced blocks whose info string is cp:<name> (and, in J.A.R.V.I.S
// only, a legacy bare name such as ```chart). Each name has a spec (web/components/<name>.json, served as
// window.CPC_SPECS by /cpc-specs.js, which loads just before this file) with a JSON Schema for its body, and a
// renderer part in web/parts/ registered through window.CPC_PARTS. CPC.md finds the blocks before md() runs,
// validates them and puts back a <figure>: the part's render() HTML, or a placeholder that carries its source and a
// neutral label. CPC.enhance mounts the placeholders and keeps each mounted node, so a chat's repaints move it
// instead of drawing it again. Every failure (bad JSON, a body too big, a schema error, an unknown name, a mount
// that throws) shows the same error card; only a bare fence that isn't a component in this chat stays code.

// The J.A.R.V.I.S file links ([label](/abs/path), ![alt](/abs/path.png) and Hermes' "MEDIA:/abs/path" lines).
// assistant.js reads it by this name. A let: it is rebuilt when window.cpHome becomes known (app.js sets it from
// /api/me), so links under a home that isn't /home/<user> (a machine whose home is /srv/home) are files too.
let RICH_LOCAL;

{
  const W = typeof window === 'object' ? window : globalThis;
  const SPECS = new Map(); // name → spec
  const ALIAS = new Map(); // bare legacy fence name → spec name (J.A.R.V.I.S only)
  const PARTS = new Map(); // name → { render?, mount?, unmount? }
  const CACHE = new Map(); // `${id}:${n}` → its mounted figure; the most recently used last
  const CACHE_MAX = 300;
  const NAME = /^[a-z][a-z0-9-]{0,30}$/;
  const PAGES = /^(res|ci|term|files|browser|ai)$/;
  // tokens md() passes through untouched (private-use characters): a block's slot, and a file card's
  const B0 = '\uE000', B1 = '\uE001', F0 = '\uE002', F1 = '\uE003';
  const enc = new TextEncoder();
  const bytes = (s) => enc.encode(s).length;
  const kb = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`);
  const errText = (e) => String(e?.message || e || 'failed').split('\n')[0].slice(0, 300);

  // ---- J.A.R.V.I.S files ----
  const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  // richLocalRe: RICH_LOCAL for a home dir; the groups stay (1) "!" (2) label (3) path (4) MEDIA path
  const richLocalRe = (home) => new RegExp(String.raw`(!?)\[([^\]\n]*)\]\(((?:~|\/home\/[^/\s)]+|\/root|\/tmp` +
    (home && home !== '/' ? '|' + reEsc(String(home).replace(/\/+$/, '')) : '') + String.raw`)\/[^)\s]+)\)|^MEDIA:\s*(\S+)\s*$`, 'gm');
  let home = W.cpHome;
  RICH_LOCAL = richLocalRe(home);
  Object.defineProperty(W, 'cpHome', { configurable: true, enumerable: true, get: () => home, set: (v) => { home = v; RICH_LOCAL = richLocalRe(v); } });
  const isImg = (p) => /\.(png|jpe?g|gif|webp|avif)$/i.test(p);
  // fileCard: a link that opens the file in the panel (the file: target: an HTML page beside the chat, anything else
  // in the Files viewers); its href is the file itself, for a new tab or a download
  function fileCard({ img, label, path }) {
    const url = '/api/ai/file?path=' + encodeURIComponent(path);
    const name = path.split('/').pop(), to = `data-cpc-open="file:${esc(path)}"`;
    if (img) return `<a class="ai-img" href="${url}" ${to} target="_blank" rel="noopener"><img src="${url}" alt="${esc(label || name)}" loading="lazy"></a>`;
    const ext = (/\.([a-z0-9]{1,6})$/i.exec(name)?.[1] || 'file').toUpperCase();
    const icon = typeof ic === 'function' ? ic('arrow-up-right') : '';
    return `<a class="ai-file" href="${url}" ${to} target="_blank" rel="noopener"><span class="ai-file-x">${esc(ext)}</span>` +
      `<span class="ai-file-n"><b>${esc(label && label !== name ? label : name)}</b><small>${esc(typeof tilde === 'function' ? tilde(path) : path)}</small></span>${icon}</a>`;
  }
  // links: each VM file link in s swapped for a token (refs collects them), drawn as a card after md()
  const links = (s, refs) => s.replace(RICH_LOCAL, (m, bang, label, path, media) => {
    const p = (path || media).replace(/^~(?=\/)/, home || '~');
    refs.push({ img: !!bang || (!!media && isImg(p)), label, path: p });
    return F0 + (refs.length - 1) + F1;
  });

  // ---- registering specs and parts ----
  function load(specs) {
    for (const s of specs || []) {
      if (!s || !NAME.test(s.name || '')) continue;
      SPECS.set(s.name, s);
      for (const a of s.aliases || []) ALIAS.set(a, s.name);
    }
  }
  function part(name, impl) { if (NAME.test(name || '') && impl) PARTS.set(name, impl); }

  // ---- the fence extractor ----
  // fences(text, chat): the text with every component fence swapped for a token line, and those blocks in order
  // ({name, attrs (the raw rest of the opening line), body, closed}). An opening fence starts at column 0 with 3 or
  // more backticks; it closes on a line of at least as many backticks (CommonMark), so a 4-backtick block can hold
  // a line of three. Any other fence is skipped whole and left for md(): a cp: block inside it stays code.
  function fences(text, chat) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    const out = [], blocks = [];
    for (let i = 0; i < lines.length; i++) {
      const m = /^(`{3,})(.*)$/.exec(lines[i]); // any info string, as md() reads it: the two must agree on where code is
      if (!m) { out.push(lines[i]); continue; }
      const close = new RegExp(`^ {0,3}\`{${m[1].length},}[ \\t]*$`);
      let j = i + 1;
      while (j < lines.length && !close.test(lines[j])) j++;
      const head = info(m[2], chat);
      if (!head) { for (let k = i; k <= j && k < lines.length; k++) out.push(lines[k]); i = j; continue; }
      blocks.push({ ...head, body: lines.slice(i + 1, j).join('\n'), closed: j < lines.length });
      out.push('', B0 + (blocks.length - 1) + B1, '');
      i = j;
    }
    return { text: out.join('\n'), blocks };
  }
  // info: what an opening fence's info string names: a component {name, attrs}, or null for ordinary code. cp: is
  // always a component (an unknown name is an error card); a bare alias only in J.A.R.V.I.S, so the Claude chat's
  // ```json, ```table or ```mermaid code stays code.
  function info(s, chat) {
    const m = /^(cp:)?(\S*)\s*(.*)$/.exec(s.trim());
    if (m[1]) return { name: m[2], attrs: m[3] };
    if (chat === 'jarvis' && ALIAS.has(m[2])) return { name: ALIAS.get(m[2]), attrs: m[3] };
    return null;
  }
  // attrs: the key=value and key="quoted value" pairs of an opening line; a number or boolean where the spec's
  // attrs schema asks for one
  function attrs(s, schema) {
    const o = {};
    for (const m of String(s ?? '').matchAll(/([A-Za-z_][\w-]*)=(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/g)) {
      let v = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3] ?? m[4];
      const t = [].concat(schema?.properties?.[m[1]]?.type || []);
      if ((t.includes('integer') || t.includes('number')) && /^-?\d+(\.\d+)?$/.test(v)) v = +v;
      else if (t.includes('boolean') && /^(true|false)$/.test(v)) v = v === 'true';
      o[m[1]] = v;
    }
    return o;
  }

  // ---- JSON with a position ----
  // jsonErrAt: the offset of the first syntax error in s, -1 if none (V8's message doesn't always say where)
  function jsonErrAt(s) {
    let i = 0;
    const NUM = /-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y;
    const ws = () => { while (i < s.length && ' \t\n\r'.includes(s[i])) i++; };
    const fail = () => { throw i; };
    const lit = (w) => { if (s.startsWith(w, i)) i += w.length; else fail(); };
    const str = () => {
      for (i++; i < s.length && s[i] !== '"'; i++) {
        if (s.charCodeAt(i) < 0x20) fail();
        if (s[i] !== '\\') continue;
        i++;
        if (s[i] === 'u') { if (!/^[0-9a-fA-F]{4}$/.test(s.substr(i + 1, 4))) fail(); i += 4; } else if (!'"\\/bfnrt'.includes(s[i] || 'x')) fail();
      }
      if (s[i] !== '"') fail();
      i++;
    };
    const val = () => {
      ws();
      const c = s[i];
      if (c === '{' || c === '[') {
        const end = c === '{' ? '}' : ']';
        i++;
        ws();
        if (s[i] === end) return void i++;
        for (;;) {
          if (c === '{') { ws(); if (s[i] !== '"') fail(); str(); ws(); if (s[i] !== ':') fail(); i++; }
          val();
          ws();
          if (s[i] === ',') { i++; continue; }
          if (s[i] === end) return void i++;
          fail();
        }
      }
      if (c === '"') return str();
      if (c === 't') return lit('true');
      if (c === 'f') return lit('false');
      if (c === 'n') return lit('null');
      NUM.lastIndex = i;
      if (!NUM.exec(s)) fail();
      i = NUM.lastIndex;
    };
    try { val(); ws(); return i < s.length ? i : -1; } catch (at) { return at; }
  }
  function parseJSON(src) {
    try { return { data: JSON.parse(src) }; } catch (e) {
      const at = Math.max(0, jsonErrAt(src));
      const before = src.slice(0, at).split('\n');
      const msg = errText(String(e.message).replace(/, (?:\.\.\.)?".*$/s, '').replace(/ in JSON at position \d+.*$/s, '')); // V8 echoes the source: dropped
      return { err: `invalid JSON at line ${before.length}, column ${before[before.length - 1].length + 1} (position ${at}): ${msg}` };
    }
  }

  // ---- the validator: the JSON Schema subset of docs/registry.md ----
  const kindOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
  const an = (t) => (t === 'null' ? 'null' : (/^[aeiou]/.test(t) ? 'an ' : 'a ') + t);
  const isType = (v, t) => (t === 'number' ? typeof v === 'number' && Number.isFinite(v) : t === 'integer' ? Number.isInteger(v)
    : t === 'object' ? kindOf(v) === 'object' : t === 'array' ? Array.isArray(v) : t === 'null' ? v === null : typeof v === t);
  const same = (a, b) => a === b || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b));
  const shown = (x) => (typeof x === 'string' ? x : JSON.stringify(x));
  const listed = (a) => a.slice(0, 12).map(shown).join(', ') + (a.length > 12 ? ', …' : ''); // whole up to 12: the fix request carries it to the model
  const at = (p, k) => (typeof k === 'number' ? `${p}[${k}]` : p ? `${p}.${k}` : k);
  const deref = (s, root) => { for (let n = 0; s?.$ref && n < 20; n++) s = root.$defs?.[/^#\/\$defs\/(.+)$/.exec(s.$ref)?.[1]]; return s; };

  // validate: [] or up to 20 {path, msg}, path like datasets[0].data ('' is the body itself)
  function validate(schema, value) {
    const errs = [];
    check(schema, value, '', errs, schema);
    return errs.slice(0, 20);
  }
  function check(s0, v, p, errs, root) {
    const s = deref(s0, root);
    const add = (msg, path = p) => { if (errs.length < 20) errs.push({ path, msg }); };
    if (!s) return add(`the spec has a bad $ref ${s0?.$ref}`);
    if (errs.length >= 20 || typeof s !== 'object') return;
    if (s.type !== undefined) {
      const ts = [].concat(s.type);
      if (!ts.some((t) => isType(v, t))) return add(`expected ${ts.map(an).join(' or ')}, got ${an(kindOf(v))}`); // the rest would only repeat it
    }
    if (s.const !== undefined && !same(v, s.const)) add(`must be ${JSON.stringify(s.const)}`);
    if (s.enum && !s.enum.some((x) => same(x, v))) add(`must be one of ${listed(s.enum)}`);
    if (typeof v === 'string') {
      const n = [...v].length;
      if (s.minLength !== undefined && n < s.minLength) add(s.minLength === 1 ? 'must not be empty' : `must be at least ${s.minLength} characters`);
      if (s.maxLength !== undefined && n > s.maxLength) add(`must be at most ${s.maxLength} characters (it has ${n})`);
      if (s.pattern !== undefined && !new RegExp(s.pattern).test(v)) add(`must match ${s.pattern}`);
    }
    if (typeof v === 'number') {
      if (s.minimum !== undefined && v < s.minimum) add(`must be at least ${s.minimum}`);
      if (s.maximum !== undefined && v > s.maximum) add(`must be at most ${s.maximum}`);
    }
    if (Array.isArray(v)) {
      if (s.minItems !== undefined && v.length < s.minItems) add(`needs at least ${s.minItems} item${s.minItems === 1 ? '' : 's'}`);
      if (s.maxItems !== undefined && v.length > s.maxItems) add(`has ${v.length} items; at most ${s.maxItems}`);
      if (s.items) for (let i = 0; i < v.length && errs.length < 20; i++) check(s.items, v[i], at(p, i), errs, root);
    }
    if (kindOf(v) === 'object') {
      for (const k of s.required || []) if (!Object.hasOwn(v, k)) add(`missing required field "${k}"`);
      const props = s.properties || {};
      for (const [k, x] of Object.entries(v)) {
        if (Object.hasOwn(props, k)) check(props[k], x, at(p, k), errs, root);
        else if (s.additionalProperties === false) add(`unknown field (this takes ${listed(Object.keys(props))})`, at(p, k));
      }
    }
    for (const kw of ['anyOf', 'oneOf']) if (Array.isArray(s[kw])) branches(kw, s[kw], v, p, errs, root, add);
  }
  // anyOf / oneOf: when a branch's const field matches the value (a card's "card": "metric-card"), that branch is
  // the one meant and its own errors are reported; otherwise "matches none of" with each branch's first error
  function branches(kw, list, v, p, errs, root, add) {
    const res = list.map((b) => { const e = []; check(b, v, p, e, root); return e; });
    const ok = res.filter((e) => !e.length).length;
    if (kw === 'anyOf' ? ok > 0 : ok === 1) return;
    if (ok > 1) return add(`matches more than one of its ${list.length} forms`);
    const meant = list.findIndex((b) => picks(b, v, root));
    if (meant >= 0) { for (const e of res[meant]) add(e.msg, e.path); return; }
    add('matches none of: ' + res.map((e, i) => `(${i + 1}) ${e[0].path !== p ? e[0].path + ': ' : ''}${e[0].msg}`).join('; '));
  }
  function picks(b, v, root) {
    b = deref(b, root);
    return kindOf(v) === 'object' && Object.entries(b?.properties || {}).some(([k, x]) => {
      x = deref(x, root);
      return x?.const !== undefined && Object.hasOwn(v, k) && same(v[k], x.const);
    });
  }

  // ---- the md stage ----
  // cpcId: a short hash of a block's name, opening line and body (the key its mounted node is kept under)
  function cpcId(name, head, body) {
    let h = 0x811c9dc5;
    const s = name + '\n' + head + '\n' + body;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    return (h >>> 0).toString(36) + s.length.toString(36);
  }
  // keys: each figure's cache key, `${id}:${n}` with n the figures with the same id before it (two copies of one
  // source each keep their own node), under the chat's scope (a pane's key, or 'jarvis'), so the same block in two
  // panes never shares a node mounted with the other pane's ctx
  function keys(ids, scope = '') {
    const seen = new Map();
    return ids.map((id) => { const n = seen.get(id) || 0; seen.set(id, n + 1); return (scope ? scope + '|' : '') + id + ':' + n; });
  }
  // dataOf: a block's data as its part gets it ({body, ...attrs} for an html or text body), and what's wrong with it
  function dataOf(spec, body, head) {
    if (spec.body === 'json') {
      const j = parseJSON(body);
      if (j.err) return { errs: [{ path: '', msg: j.err }] };
      return { data: j.data, errs: spec.schema ? validate(spec.schema, j.data) : [] };
    }
    const a = attrs(head, spec.attrs);
    return { data: { ...a, body }, errs: spec.attrs ? validate(spec.attrs, a) : [] };
  }
  const one = (msg) => [{ path: '', msg }];
  // figure: a block's HTML: the error card, the wait card, or the component's figure
  function figure(b, ctx, opts) {
    const spec = NAME.test(b.name) ? SPECS.get(b.name) : null;
    if (!b.closed && opts.partial) return waitCard(spec?.title || b.name, b.body);
    if (!b.closed) return errorCard(b.name, one('the block was never closed'), b.body, ctx);
    if (!spec) return errorCard(b.name, one(`no component called "${b.name}"`), b.body, ctx);
    const size = bytes(b.body), max = spec.maxBytes || 65536;
    if (size > max) return errorCard(b.name, one(`the body is ${kb(size)}; this component takes at most ${kb(max)}`), b.body, ctx);
    const r = dataOf(spec, b.body, b.attrs);
    if (r.errs.length) return errorCard(b.name, r.errs, b.body, ctx);
    const impl = PARTS.get(spec.name);
    let inner = `<span class="cpc-ph">${esc(spec.title || spec.name)}</span>`;
    if (impl?.render) {
      try { inner = String(impl.render(r.data, ctx) ?? ''); } catch (e) { return errorCard(b.name, one(errText(e)), b.body, ctx); }
    }
    const done = impl?.render && !impl.mount; // pure HTML: nothing left to mount
    return `<figure class="cpc cpc-${spec.name}${spec.wide ? ' cpc-wide' : ''}" data-cpc="${spec.name}" data-cpc-id="${cpcId(spec.name, b.attrs, b.body)}"` +
      `${b.attrs ? ` data-cpc-a="${esc(b.attrs)}"` : ''}${done ? ' data-cpc-done' : ''}>${inner}<template class="cpc-src">${esc(b.body)}</template></figure>`;
  }
  function waitCard(title, body) {
    return `<figure class="cpc cpc-wait" data-cpc-done><span class="cpc-wait-d"></span><span>Drawing the ${esc(String(title).toLowerCase())}…</span><span class="cpc-wait-n">${kb(bytes(body))}</span></figure>`;
  }
  // errorCard: one card for every failure; in the Claude chat it offers to send the errors back to Claude
  function errorCard(name, errors, src, ctx = {}) {
    const title = SPECS.get(name)?.title || `cp:${name}`;
    const line = (e) => (e.path ? e.path + ': ' : '') + e.msg;
    const items = errors.slice(0, 3).map((e) => `<li>${e.path ? `<code>${esc(e.path)}</code>: ` : ''}${esc(e.msg)}</li>`).join('') +
      (errors.length > 3 ? `<li class="cpc-more">and ${errors.length - 3} more</li>` : '');
    const ask = `The cp:${name} block above didn't draw: ${errors.slice(0, 8).map(line).join('; ').slice(0, 1500).replace(/[\s:;.]+$/, '')}. Send it again, corrected.`;
    return `<figure class="cpc cpc-err" data-cpc="${esc(name)}" data-cpc-done><div class="cpc-err-h">⚠ ${esc(title)} didn't draw</div><ul class="cpc-err-l">${items}</ul>` +
      `<details class="cpc-err-src"><summary>Show source</summary><pre><code>${esc(src)}</code></pre></details>` +
      (ctx.chat === 'claude' ? `<button type="button" class="btn sm cpc-fix" data-cpc-send="${esc(ask)}">Ask Claude to fix</button>` : '') + '</figure>';
  }

  // cpcMd: text as HTML, its components drawn. opts.partial: still streaming (an open fence is a wait card);
  // opts.files (J.A.R.V.I.S): Telegram's <details> blocks fold, and the VM's files become cards and images.
  function cpcMd(text, ctx = {}, opts = {}) {
    text = String(text ?? '').replace(/[\uE000-\uE003]/g, '\uFFFD'); // the model can't forge a token (one inside an href would put a figure there)
    const { text: t, blocks } = fences(text, ctx.chat);
    const slots = blocks.map((b) => figure(b, ctx, opts));
    const refs = [];
    // a token md() put inside a tag (a file link nested in a link's URL: [a](https://x/[b](/tmp/f))) is dropped, or
    // the card's HTML would land in that attribute and its quotes would end it
    const fill = (h) => h.replace(/<[^>]*>/g, (tag) => tag.replace(/[]\d+[]/g, ''))
      .replace(new RegExp(`(?:<p>)?${B0}(\\d+)${B1}(?:</p>)?`, 'g'), (_, i) => slots[+i] ?? '')
      .replace(new RegExp(`${F0}(\\d+)${F1}`, 'g'), (_, i) => (refs[+i] ? fileCard(refs[+i]) : ''));
    let s = t;
    if (opts.files) {
      s = s.replace(/<details>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/g, (_, sum, inner) => {
        const h = `<details class="ai-det"><summary>${esc(sum.trim())}</summary><div class="md">${md(links(inner.trim(), refs))}</div></details>`;
        return `\n\n${B0}${slots.push(fill(h)) - 1}${B1}\n\n`;
      });
      s = links(s, refs);
    }
    return fill(md(s, { files: ctx.chat === 'claude' })); // the Claude chat's [x](path) links open the file (lib.js mdInline)
  }
  // paths: the files a message's components show (a cp:file's, a cp:artifact's, a cp:code's path), resolved as the
  // components resolve them, so the chat leaves them out of its automatic file cards under the message
  function paths(text, cwd) {
    text = String(text ?? '');
    if (!text.includes('cp:')) return [];
    const out = [];
    for (const b of fences(text, 'claude').blocks) {
      if (SPECS.get(b.name)?.body !== 'json') continue; // a snap's HTML is no path
      let j;
      try { j = JSON.parse(b.body); } catch { continue; }
      for (const f of [j, ...(Array.isArray(j?.files) ? j.files : [])]) if (typeof f?.path === 'string') out.push(abs(f.path, { cwd }));
    }
    return out;
  }

  // ---- the DOM stage ----
  const HEIGHT = new WeakMap(); // a mounted figure → its last height, to tell when it grew
  const scroller = (el) => {
    for (let n = el.parentElement; n; n = n.parentElement) {
      const o = getComputedStyle(n).overflowY;
      if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight) return n;
    }
    return document.scrollingElement;
  };
  // a figure that grows (a chart drawn, a diagram laid out) keeps a chat that was at the bottom at the bottom
  const RO = typeof ResizeObserver === 'function' ? new ResizeObserver((es) => {
    for (const e of es) {
      const h = e.target.offsetHeight, was = HEIGHT.get(e.target) ?? h;
      HEIGHT.set(e.target, h);
      if (h <= was || !e.target.isConnected) continue;
      const sc = scroller(e.target);
      if (sc.scrollHeight - sc.scrollTop - sc.clientHeight - (h - was) <= 80) sc.scrollTop = sc.scrollHeight;
    }
  }) : null;
  // remember: keeps a mounted node; over the cap, the least recently used nodes no longer in the page are dropped
  // and unmounted (one still on screen is never stopped, even if that leaves the cache over the cap)
  function remember(key, fig) {
    CACHE.delete(key);
    CACHE.set(key, fig);
    for (const [k, node] of CACHE) {
      if (CACHE.size <= CACHE_MAX) break;
      if (node.isConnected) continue;
      CACHE.delete(k);
      RO?.unobserve(node);
      try { PARTS.get(node.dataset.cpc)?.unmount?.(node); } catch { /* a part's cleanup can't stop the others' */ }
    }
  }
  function fail(fig, key, errors, src, ctx) {
    if (CACHE.get(key) === fig) CACHE.delete(key);
    RO?.unobserve(fig);
    const t = document.createElement('template');
    t.innerHTML = errorCard(fig.dataset.cpc, errors, src, ctx);
    if (fig.isConnected) fig.replaceWith(t.content);
  }
  // keep: runs redraw(), which rewrites the roots' HTML and enhances them, with their mounted figures held aside in
  // the page meanwhile, so enhance moves each back (Element.moveBefore) instead of re-inserting it: an iframe that
  // leaves the page reloads (a snap's state is lost, a preview flashes white). Without moveBefore a move reloads it
  // anyway, so redraw just runs. What no enhance takes back leaves the page with the holder.
  let HOLD = null;
  function keep(roots, redraw) {
    if (typeof document !== 'object' || !document.body?.moveBefore) return redraw();
    HOLD = document.createElement('div');
    HOLD.hidden = true;
    document.body.append(HOLD);
    for (const r of roots) for (const f of r?.isConnected ? r.querySelectorAll('figure.cpc[data-cpc-id][data-cpc-done]') : []) {
      if (!f.parentElement.closest('figure.cpc')) HOLD.moveBefore(f, null); // a figure inside another goes with it
    }
    try { redraw(); } finally { HOLD.remove(); HOLD = null; }
  }
  // enhance: mounts every figure under root that isn't yet: a node kept from an earlier paint takes its place,
  // else its part mounts it now
  function enhance(root, ctx) {
    if (!root) return;
    root.__cpcCtx = ctx;
    const figs = [...root.querySelectorAll('figure.cpc[data-cpc-id]')];
    const ks = keys(figs.map((f) => f.dataset.cpcId), ctx?.key || ctx?.chat || '');
    figs.forEach((fig, i) => {
      if (fig.hasAttribute('data-cpc-done')) return;
      const hit = CACHE.get(ks[i]);
      if (hit && HOLD && hit.parentNode === HOLD && fig.isConnected) { remember(ks[i], hit); fig.parentNode.moveBefore(hit, fig); fig.remove(); return; }
      if (hit && !hit.isConnected) { remember(ks[i], hit); fig.replaceWith(hit); return; }
      mount(fig, ks[i], ctx);
    });
    W.CODE?.link?.(root, ctx); // inline code that names a file of the chat's repository opens it (code.js)
  }
  async function mount(fig, key, ctx) {
    const name = fig.dataset.cpc, spec = SPECS.get(name), impl = PARTS.get(name);
    if (!spec || !impl) return; // its part isn't here (yet): the placeholder stays, and a later enhance mounts it
    const tpl = fig.querySelector(':scope > template.cpc-src'), src = tpl?.content.textContent ?? '';
    const r = dataOf(spec, src, fig.dataset.cpcA || '');
    if (r.errs.length) return fail(fig, key, r.errs, src, ctx);
    fig.setAttribute('data-cpc-done', '');
    remember(key, fig);
    HEIGHT.set(fig, fig.offsetHeight);
    try {
      if (impl.render && fig.querySelector(':scope > .cpc-ph')) fig.innerHTML = impl.render(r.data, ctx); // drawn before its part was here
      else if (!impl.render) fig.replaceChildren(); // mount draws into an empty figure
      if (impl.mount) {
        fig.classList.add('cpc-busy');
        await impl.mount(fig, r.data, ctx);
      }
      if (tpl && tpl.parentNode !== fig) fig.append(tpl); // the figure keeps its source (data-cpc-copy, a part's redraw)
      RO?.observe(fig);
    } catch (e) { fail(fig, key, one(errText(e)), src, ctx); } finally { fig.classList.remove('cpc-busy'); }
  }

  // ---- ctx: what a component can do in the chat it's in ----
  function abs(p, ctx = {}) {
    p = String(p ?? '').trim();
    if (p === '~' || p.startsWith('~/')) return (home || '~') + p.slice(1);
    if (p.startsWith('/') || !ctx.cwd) return p;
    return ctx.cwd.replace(/\/+$/, '') + '/' + p.replace(/^\.\//, '');
  }
  // safeUrl: the URL a url: target may open, '' if none: http(s) anywhere, or a path on this panel under /hermes/,
  // judged on the parsed URL (javascript:, data: and //host are refused; /hermes/../api, %2e%2e or a backslash can't
  // climb out of /hermes/)
  function safeUrl(r) {
    if (/^https?:\/\//i.test(r)) { try { return new URL(r).href; } catch { return ''; } }
    if (!r.startsWith('/hermes/') || /\.\.|\\|%2e|%2f|%5c/i.test(r)) return '';
    try {
      const u = new URL(r, W.location.origin);
      return u.origin === W.location.origin && u.pathname.startsWith('/hermes/') ? u.href : '';
    } catch { return ''; }
  }
  const CONTROLS = /^(overview|memory|skills|tools|mcp|jobs|logs)$/;
  // OPEN: every open target there is, each a check that returns the action or nothing. open() is the last line of
  // defence: a part may hand it model data unchecked, so a target not listed here, or failing its check, does nothing.
  const OPEN = {
    pane: (r) => r.includes(':') && (() => jumpGo({ key: r })),
    file: (r, ctx) => r && (() => {
      const m = /^(.*?)(?:#L(\d+)(?:-(\d+))?)?$/.exec(r), path = abs(m[1], ctx), line = m[2] ? +m[2] : 0;
      // J.A.R.V.I.S has no pane: its pages open beside it with their marks going to Main (as a pane chat's do to it)
      if (ctx.chat === 'jarvis' && /\.html?$/i.test(path) && typeof artSide === 'function') return artSide(path, path.split('/').pop(), ctx.side);
      if (typeof W.cpOpenFile === 'function') return W.cpOpenFile(path, { line, to: m[3] ? +m[3] : line, ctx });
      setView('files');
      setTimeout(() => fmOpen(path, { pin: true }), 300); // files.js builds the page first
    }),
    page: (r) => PAGES.test(r) && (() => setView(r)),
    control: (r, ctx) => ctx.chat === 'jarvis' && CONTROLS.test(r) && (() => aiGo('control:' + r)),
    url: (r) => { const u = safeUrl(r); return u && (() => W.open(u, '_blank', 'noopener')); },
  };
  const REFUSED = new Set(); // targets already logged
  // open: pane:<session>:<pane>, file:<path>[#L<from>[-<to>]], page:<name> (or the bare page name),
  // control:<tab> (J.A.R.V.I.S), url:<https://…> or url:/hermes/…; anything else is refused and logged once
  function open(target, ctx = {}) {
    const t = String(target ?? ''), i = t.indexOf(':');
    const [kind, rest] = i < 0 ? ['page', t] : [t.slice(0, i), t.slice(i + 1)];
    const go = Object.hasOwn(OPEN, kind) && OPEN[kind](rest, ctx);
    if (go) return go();
    if (!REFUSED.has(t)) { REFUSED.add(t); console.warn('components: refused open target', t.slice(0, 200)); }
  }
  // claudeCtx: the open pane chat's (app.js D)
  function claudeCtx() {
    const { key, session, pane } = D;
    const f = findPane(session, pane);
    const ctx = {
      chat: 'claude', key, session, pane, cwd: f?.p.git?.root || D.root || abs(f?.p.agent?.cwd || ''), // agent.cwd is ~/… form; D.root is set when the chat opens (findPane can miss mid-refresh)
      send: (text) => { queueSend(key, session, pane, text, []); renderBody(true); },
      open: (t) => open(t, ctx),
      focus: () => document.getElementById('dr-text')?.focus(),
      side: { kind: 'pane', key, session, pane },
    };
    return ctx;
  }
  // jarvisCtx: J.A.R.V.I.S's; reply is what the owner said next, for buttons
  function jarvisCtx(reply = '') {
    const ctx = {
      chat: 'jarvis', cwd: '', reply,
      send: (text) => aiSend(text),
      open: (t) => open(t, ctx),
      focus: () => document.getElementById('ai-text')?.focus(),
      side: { kind: 'main' },
    };
    return ctx;
  }
  // the actions every component uses; the ctx is the one enhance left on the nearest root
  if (typeof document === 'object') document.addEventListener('click', (e) => {
    const t = e.target.closest?.('[data-cpc-send],[data-cpc-open],[data-cpc-copy],[data-cpc-focus]');
    if (!t || t.disabled || (t.tagName === 'A' && (e.metaKey || e.ctrlKey || e.shiftKey))) return; // a link's own new tab
    let n = t;
    while (n && !n.__cpcCtx) n = n.parentElement;
    const ctx = n?.__cpcCtx, d = t.dataset;
    if (!ctx) return;
    e.preventDefault();
    if (d.cpcSend !== undefined) ctx.send(d.cpcSend);
    else if (d.cpcOpen !== undefined) ctx.open(d.cpcOpen);
    else if (d.cpcCopy !== undefined) copy(d.cpcCopy || t.closest('figure.cpc')?.querySelector('template.cpc-src')?.content.textContent || '', t);
    else ctx.focus();
  });

  // example: one of a spec's examples as the block a model would send (the gallery, the tests); its fence outgrows
  // every backtick run in the body that the extractor would take for a close (up to 3 spaces in)
  function example(s, ex) {
    const body = s.body === 'json' ? JSON.stringify(ex, null, 2) : String(ex?.body ?? '');
    const head = s.body === 'json' ? '' : Object.entries(ex?.attrs || {}).map(([k, v]) => ` ${k}="${String(v).replace(/["\\]/g, '\\$&')}"`).join('');
    const tick = '`'.repeat(Math.max(3, ...[...body.matchAll(/^ {0,3}(`{3,})/gm)].map((x) => x[1].length + 1)));
    return `${tick}cp:${s.name}${head}\n${body}\n${tick}\n`;
  }
  // gallery: every spec's examples, then one deliberately broken body per json spec, drawn into root (QA)
  function gallery(root, ctx) {
    const specs = [...SPECS.values()].sort((a, b) => a.name.localeCompare(b.name));
    let src = '';
    for (const s of specs) src += `### ${s.title || s.name} · cp:${s.name}\n\n` + (s.examples || []).map((ex) => example(s, ex) + '\n').join('');
    src += '### Broken on purpose\n\n' + specs.filter((s) => s.body === 'json').map((s) => example(s, 'broken') + '\n').join('');
    root.innerHTML = `<div class="md">${cpcMd(src, ctx, {})}</div>`;
    enhance(root, ctx);
  }

  const CPC = { load, part, md: cpcMd, enhance, keep, validate, errorCard, claudeCtx, jarvisCtx, abs, gallery, paths };
  W.CPC = CPC;
  load(W.CPC_SPECS);
  // parts push [name, impl] onto window.CPC_PARTS in any order: what's queued registers now, a later push at once
  // (it still lands in the array too)
  const queued = Array.isArray(W.CPC_PARTS) ? W.CPC_PARTS : [];
  for (const [n, impl] of queued) part(n, impl);
  queued.push = function (...items) { for (const it of items) if (Array.isArray(it)) part(it[0], it[1]); return Array.prototype.push.apply(this, items); };
  W.CPC_PARTS = queued;

  if (typeof module === 'object') module.exports = { CPC, fences, attrs, validate, jsonErrAt, cpcId, keys, open, example, richLocalRe, local: () => RICH_LOCAL };
}
