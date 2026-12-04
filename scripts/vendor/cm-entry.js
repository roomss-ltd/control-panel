// The panel's editor (Files, and the code editor beside a chat: web/parts/code.js): CodeMirror 6 with the panel's
// colours, a minimap, a language per file extension, and a unified merge view to accept or reject an agent's edit.
// Bundled once into web/cm.min.js (see build.sh); the page loads it the first time a text file opens.
import { EditorView, ViewPlugin, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, highlightSpecialChars, dropCursor, rectangularSelection, crosshairCursor } from '@codemirror/view';
import { EditorState, Compartment } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { syntaxHighlighting, syntaxTree, HighlightStyle, indentOnInput, indentUnit, bracketMatching, foldGutter, foldKeymap, StreamLanguage } from '@codemirror/language';
import { searchKeymap, highlightSelectionMatches, search } from '@codemirror/search';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { tags as t, tagHighlighter, highlightTree } from '@lezer/highlight';
import { python } from '@codemirror/lang-python';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { go } from '@codemirror/lang-go';
import { yaml } from '@codemirror/lang-yaml';
import { sql } from '@codemirror/lang-sql';
import { rust } from '@codemirror/lang-rust';
import { xml } from '@codemirror/lang-xml';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { diff } from '@codemirror/legacy-modes/mode/diff';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { cpp } from '@codemirror/lang-cpp';
import { java } from '@codemirror/lang-java';
import { php } from '@codemirror/lang-php';
import { kotlin, scala, csharp } from '@codemirror/legacy-modes/mode/clike';
import { swift } from '@codemirror/legacy-modes/mode/swift';
import { unifiedMergeView } from '@codemirror/merge';

const LANGS = {
  py: python, pyw: python, ipynb: json, js: javascript, mjs: javascript, cjs: javascript,
  jsx: () => javascript({ jsx: true }), ts: () => javascript({ typescript: true }), tsx: () => javascript({ jsx: true, typescript: true }),
  json: json, jsonl: json, md: markdown, markdown: markdown, html: html, htm: html, vue: html, svelte: html,
  css: css, scss: css, less: css, go: go, yaml: yaml, yml: yaml, sql: sql, rs: rust, xml: xml, svg: xml, plist: xml,
  sh: () => StreamLanguage.define(shell), bash: () => StreamLanguage.define(shell), zsh: () => StreamLanguage.define(shell),
  toml: () => StreamLanguage.define(toml), env: () => StreamLanguage.define(properties), ini: () => StreamLanguage.define(properties),
  cfg: () => StreamLanguage.define(properties), conf: () => StreamLanguage.define(properties), properties: () => StreamLanguage.define(properties),
  diff: () => StreamLanguage.define(diff), patch: () => StreamLanguage.define(diff), lua: () => StreamLanguage.define(lua), rb: () => StreamLanguage.define(ruby),
  c: cpp, h: cpp, cpp: cpp, cc: cpp, hpp: cpp, java: java, php: php,
  kt: () => StreamLanguage.define(kotlin), kts: () => StreamLanguage.define(kotlin), scala: () => StreamLanguage.define(scala),
  cs: () => StreamLanguage.define(csharp), swift: () => StreamLanguage.define(swift),
};
const NAMES = { dockerfile: () => StreamLanguage.define(dockerFile), makefile: () => StreamLanguage.define(shell), '.bashrc': () => StreamLanguage.define(shell), '.zshrc': () => StreamLanguage.define(shell), '.profile': () => StreamLanguage.define(shell) };
const langFor = (name) => {
  const n = name.toLowerCase(), x = n.includes('.') ? n.slice(n.lastIndexOf('.') + 1) : '';
  const f = NAMES[n] || (n.startsWith('.env') ? LANGS.env : LANGS[x]);
  return f ? f() : [];
};

// The minimap's size, read by the theme below (so declared before it).
const MINI_W = 96, MINI_LH = 2, MINI_CW = 1.1, MINI_MIN = 520; // MINI_MIN: an editor narrower than this hides the map

// the session viewer's hl() colours
const style = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword, t.definitionKeyword, t.moduleKeyword], color: '#c792ea' },
  { tag: [t.string, t.special(t.string), t.regexp, t.inserted], color: '#a5d6a7' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.meta], color: '#6b7380', fontStyle: 'italic' },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit], color: '#f5a97f' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName)), t.className, t.typeName, t.tagName], color: '#82b1ff' },
  { tag: [t.propertyName, t.attributeName], color: '#9ecbff' },
  { tag: [t.heading], color: '#eef0f3', fontWeight: '700' },
  { tag: [t.strong], fontWeight: '700' }, { tag: [t.emphasis], fontStyle: 'italic' },
  { tag: [t.link, t.url], color: '#82b1ff', textDecoration: 'underline' },
  { tag: [t.deleted, t.invalid], color: '#ff9b94' },
]);
const theme = EditorView.theme({
  '&': { height: '100%', color: '#d7dae0', backgroundColor: '#0c0f13', fontSize: '13px' },
  '.cm-content': { caretColor: 'var(--au-green)', padding: '12px 0' },
  '.cm-cursor': { borderLeftColor: 'var(--au-green)', borderLeftWidth: '2px' },
  '.cm-gutters': { backgroundColor: '#0a0d10', color: '#4b525d', border: 'none', borderRight: '1px solid #161a20' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--muted)' },
  '.cm-activeLine': { backgroundColor: 'rgba(255,255,255,.04)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'rgba(92,157,255,.28) !important' },
  '.cm-content ::selection, .cm-content::selection': { color: 'currentcolor' }, // the page's ::selection makes text white: selected code keeps its colours
  '.cm-selectionMatch': { backgroundColor: 'rgba(250,204,21,.16)', outline: '1px solid rgba(250,204,21,.32)', borderRadius: '2px' }, // the other uses of the word you're on (yellow, as on the minimap)
  '.cm-searchMatch': { backgroundColor: 'rgba(227,179,65,.22)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'rgba(227,179,65,.5)' },
  '.cm-matchingBracket': { backgroundColor: 'rgba(63,233,174,.18)', outline: 'none' },
  '.cm-panels': { backgroundColor: 'var(--surface-2)', color: 'var(--text)', border: 'none' },
  '.cm-panels-top': { borderBottom: '1px solid var(--border)' },
  '.cm-panel.cm-search': { padding: '8px 10px', fontFamily: 'inherit' },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': { font: 'inherit', fontSize: '12.5px' },
  '.cm-textfield': { backgroundColor: 'var(--bg)', border: '1px solid var(--border)', borderRadius: '7px', color: 'var(--text)', padding: '3px 8px' },
  '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--surface-3)', border: '1px solid var(--border)', borderRadius: '7px', color: 'var(--text)' },
  '.cm-foldGutter span': { color: '#4b525d' },
  // the merge view (code.js: an agent's edit to accept or reject), stronger than its defaults on this background
  '&.cm-merge-b .cm-changedLine': { backgroundColor: 'rgba(52,211,153,.1)' },
  '&.cm-merge-b .cm-changedText': { background: 'rgba(52,211,153,.26)' },
  '.cm-deletedChunk': { backgroundColor: 'rgba(248,113,113,.1)' },
  '.cm-deletedChunk .cm-deletedText': { background: 'rgba(248,113,113,.3)' },
  '.cm-scroller': { fontFamily: 'var(--mono, "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace)', lineHeight: '1.65' }, // the pages don't all define --mono: the fallback keeps code monospaced
  '.cm-mini': { position: 'absolute', top: 0, right: 0, width: MINI_W + 'px', backgroundColor: '#0b0e12', borderLeft: '1px solid #161a20', cursor: 'pointer' },
}, { dark: true });

// The minimap: the file in miniature on a canvas, 2 px a line, with a box over what's on screen. Only the lines it
// shows are drawn (a window that slides with the scroll when the file is taller than the map, as in VS Code), so a
// keystroke costs the same in a 100-line file and a 120,000-line log. Click or drag it to scroll. An editor narrower
// than MINI_MIN hides it and gives its width back to the text.
const miniColor = tagHighlighter([ // the same colours as the text, as "classes"
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword, t.definitionKeyword, t.moduleKeyword], class: '#c792ea' },
  { tag: [t.string, t.special(t.string), t.regexp], class: '#a5d6a7' },
  { tag: [t.comment, t.lineComment, t.blockComment], class: '#4f5864' },
  { tag: [t.number, t.bool, t.null, t.atom], class: '#f5a97f' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.className, t.typeName, t.tagName, t.heading], class: '#82b1ff' },
]);
const minimap = ViewPlugin.fromClass(class {
  constructor(view) {
    this.view = view;
    this.c = document.createElement('canvas');
    this.c.className = 'cm-mini';
    this.c.title = 'Click or drag to scroll';
    view.dom.append(this.c);
    this.queue = () => { this.raf ||= requestAnimationFrame(() => { this.raf = 0; this.draw(); }); };
    view.scrollDOM.addEventListener('scroll', this.queue, { passive: true });
    const go = (e) => { // the line under the pointer, to the middle of the screen
      const r = this.c.getBoundingClientRect(), n = Math.max(1, Math.min(view.state.doc.lines, Math.round(this.first + (e.clientY - r.top) / MINI_LH)));
      const b = view.lineBlockAt(view.state.doc.line(n).from);
      view.scrollDOM.scrollTop = b.top - view.scrollDOM.clientHeight / 2;
    };
    this.c.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.c.setPointerCapture(e.pointerId);
      go(e);
      const mv = (ev) => go(ev);
      this.c.addEventListener('pointermove', mv);
      this.c.addEventListener('pointerup', () => this.c.removeEventListener('pointermove', mv), { once: true });
    });
    this.queue();
  }
  update(u) { if (u.docChanged || u.viewportChanged || u.geometryChanged || u.selectionSet) this.queue(); }
  draw() {
    const v = this.view, doc = v.state.doc, sd = v.scrollDOM, c = this.c, dpr = devicePixelRatio || 1;
    const narrow = v.dom.clientWidth < MINI_MIN;
    c.style.display = narrow ? 'none' : '';
    sd.style.marginRight = narrow ? '' : MINI_W + 'px'; // the text stops where the map starts (CodeMirror leaves this style alone)
    if (narrow) return;
    const H = sd.clientHeight, fit = Math.floor(H / MINI_LH), lines = doc.lines;
    if (c.width !== MINI_W * dpr || c.height !== H * dpr) { c.width = MINI_W * dpr; c.height = H * dpr; c.style.height = H + 'px'; }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, MINI_W, H);
    const room = Math.max(1, sd.scrollHeight - H), f = Math.min(1, sd.scrollTop / room);
    this.first = lines <= fit ? 1 : Math.round(1 + f * (lines - fit)); // the slice of the file the map shows
    const last = Math.min(lines, this.first + fit), from = doc.line(this.first).from, to = doc.line(last).to;
    g.globalAlpha = 0.55;
    g.fillStyle = '#8a919c';
    const pad = 6;
    for (let n = this.first; n <= last; n++) { // every word a little block
      const text = doc.line(n).text, y = (n - this.first) * MINI_LH;
      for (let i = 0, end = Math.min(text.length, 80); i < end; i++) {
        if (text.charCodeAt(i) <= 32) continue;
        let j = i;
        while (j < end && text.charCodeAt(j) > 32) j++;
        g.fillRect(pad + i * MINI_CW, y, (j - i) * MINI_CW, MINI_LH - 0.5);
        i = j;
      }
    }
    g.globalAlpha = 0.9; // the syntax colours over them, for what's parsed (the parser runs ahead of the viewport)
    highlightTree(syntaxTree(v.state), miniColor, (a, b, cls) => {
      const la = doc.lineAt(a);
      if (la.number < this.first || la.number > last) return;
      const col = a - la.from;
      if (col >= 80) return;
      g.fillStyle = cls.split(' ')[0];
      g.fillRect(pad + col * MINI_CW, (la.number - this.first) * MINI_LH, Math.min(b, la.to, la.from + 80) - a > 0 ? (Math.min(b, la.to, la.from + 80) - a) * MINI_CW : 0, MINI_LH - 0.5);
    }, from, to);
    g.globalAlpha = 1;
    const top = v.lineBlockAtHeight(sd.scrollTop), bot = v.lineBlockAtHeight(sd.scrollTop + H - 1);
    const a = doc.lineAt(top.from).number, b = doc.lineAt(bot.from).number;
    g.fillStyle = 'rgba(255,255,255,.08)'; // what's on screen
    g.fillRect(0, (a - this.first) * MINI_LH, MINI_W, Math.max(6, (b - a + 1) * MINI_LH));
    const cur = doc.lineAt(v.state.selection.main.head).number; // where you are
    g.fillStyle = 'rgba(63,233,174,.6)';
    g.fillRect(0, (cur - this.first) * MINI_LH, MINI_W, MINI_LH);
    // every use of the word you're on (or have selected), in yellow: at its place in the slice the map shows, and as a
    // tick on the map's right edge for the whole file (VS Code's overview ruler), so a use far off the slice shows too
    const occ = this.uses();
    if (!occ.length) return;
    g.fillStyle = '#facc15';
    for (const [pos, len] of occ) {
      const ln = doc.lineAt(pos), col = pos - ln.from;
      if (ln.number < this.first || ln.number > last || col >= 80) continue;
      g.fillRect(pad + col * MINI_CW, (ln.number - this.first) * MINI_LH - 0.5, Math.max(2, Math.min(len, 80 - col) * MINI_CW), MINI_LH + 0.5);
    }
    const tall = lines > fit; // the slice is the whole file: the ticks sit on the lines themselves
    g.globalAlpha = 0.95;
    for (const [pos] of occ) {
      const n = doc.lineAt(pos).number, y = tall ? ((n - 1) / lines) * H : (n - this.first) * MINI_LH;
      g.fillRect(MINI_W - 4, Math.min(H - 2, y), 3, 2);
    }
    g.globalAlpha = 1;
  }
  // uses: [pos, length] of every whole-word use of the selection (one line, a name) or of the word under the cursor;
  // cached per document and word, capped at 5,000 (a common word in a huge file stays cheap)
  uses() {
    const st = this.view.state, sel = st.selection.main, doc = st.doc;
    let word = '';
    if (!sel.empty) { const t = st.sliceDoc(sel.from, sel.to); if (/^[\w$]{2,}$/.test(t)) word = t; }
    else { const r = st.wordAt(sel.head); if (r && r.to - r.from >= 2) word = st.sliceDoc(r.from, r.to); }
    if (!/^[\w$]{2,200}$/.test(word)) return [];
    if (this.occDoc === doc && this.occWord === word) return this.occ;
    const re = new RegExp('(?<![\\w$])' + word.replace(/\$/g, '\\$') + '(?![\\w$])', 'g'), text = doc.toString(), out = [];
    for (let m; (m = re.exec(text)) && out.length < 5000;) out.push([m.index, word.length]);
    Object.assign(this, { occDoc: doc, occWord: word, occ: out });
    return out;
  }
  destroy() { cancelAnimationFrame(this.raf); this.view.scrollDOM.removeEventListener('scroll', this.queue); this.view.scrollDOM.style.marginRight = ''; this.c.remove(); }
});

// The file's own indent (o.detectIndent), so Enter and Tab indent as the file does: tabs if any line starts with one,
// else the smallest of 2, 4 or 8 spaces that a line starts with (an odd count is an alignment, not the unit); null:
// the default.
function indentOf(doc) {
  if (/^\t/m.test(doc)) return '\t';
  let n = 0;
  for (const m of doc.slice(0, 200000).matchAll(/^( +)\S/gm)) { const k = m[1].length; if (k === 2 || k === 4 || k === 8) n = n ? Math.min(n, k) : k; }
  return n ? ' '.repeat(n) : null;
}

// editor(parent, { doc, name, readOnly, wrap, minimap, detectIndent, onChange(dirty, changes), onSave(), onSelect(view) })
//   → { view, text(), set(doc), clean(), dirty(), readOnly(on), wrap(on), reveal(line), merge(original), destroy() }
// onChange gets the update's ChangeSet too (the code editor maps its threads' lines through it: mapPos). onSelect
// runs when the selection or the focus changes (the code editor's selection toolbar). merge(original) shows
// the document against original in a unified merge view (deleted lines above the new ones); merge(null) ends it.
// detectIndent: Enter and Tab indent the way the file already does (indentOf); opt-in, so Files keeps its own.
function editor(parent, o) {
  const ro = new Compartment(), wrap = new Compartment(), mg = new Compartment(), unit = o.detectIndent ? indentOf(String(o.doc ?? '')) : null;
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: o.doc,
      extensions: [
        lineNumbers(), foldGutter(), highlightActiveLineGutter(), highlightSpecialChars(), history(), drawSelection(), dropCursor(),
        EditorState.allowMultipleSelections.of(true), indentOnInput(), bracketMatching(), closeBrackets(), rectangularSelection(), crosshairCursor(),
        highlightActiveLine(), highlightSelectionMatches({ highlightWordAroundCursor: true, wholeWords: true, minSelectionLength: 2 }), search({ top: true }),
        syntaxHighlighting(style), theme, langFor(o.name || ''), unit ? indentUnit.of(unit) : [], mg.of([]),
        ro.of(EditorState.readOnly.of(!!o.readOnly)), wrap.of(o.wrap ? EditorView.lineWrapping : []),
        keymap.of([
          { key: 'Mod-s', preventDefault: true, run: () => { o.onSave?.(); return true; } },
          ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, indentWithTab,
        ]),
        o.minimap === false ? [] : minimap,
        EditorView.updateListener.of((u) => {
          if (u.docChanged) o.onChange?.(!u.state.doc.eq(saved), u.changes);
          if (u.selectionSet || u.focusChanged) o.onSelect?.(u.view);
        }),
      ],
    }),
  });
  let saved = view.state.doc; // a Text: eq() compares chunk by chunk, no string copies per keystroke
  return {
    view,
    text: () => view.state.doc.toString(),
    set(doc) { view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: doc } }); saved = view.state.doc; o.onChange?.(false); },
    clean() { saved = view.state.doc; o.onChange?.(false); },
    dirty: () => !view.state.doc.eq(saved),
    readOnly: (on) => view.dispatch({ effects: ro.reconfigure(EditorState.readOnly.of(on)) }),
    wrap: (on) => view.dispatch({ effects: wrap.reconfigure(on ? EditorView.lineWrapping : []) }),
    reveal(line) {
      const l = view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines)));
      view.dispatch({ selection: { anchor: l.from }, effects: EditorView.scrollIntoView(l.from, { y: 'center' }) });
    },
    merge: (original) => view.dispatch({ effects: mg.reconfigure(original == null ? [] : unifiedMergeView({ original, mergeControls: false, gutter: true })) }),
    destroy: () => view.destroy(),
  };
}

window.CM = { editor, merge: unifiedMergeView };
