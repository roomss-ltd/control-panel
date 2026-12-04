// Page state: at the start of an artefact page beside a chat (fs.go puts it right after the doctype, the state saved
// for this page in the JSON script element just before it; pagestate.go). The page runs in a sandbox with an opaque
// origin, where reading localStorage or sessionStorage throws; both are own, configurable properties of window there
// (Chromium, WebKit and Gecko alike), so each that throws is replaced by an in-memory Storage seeded from the saved
// state. What the page keeps in them, and the values of its form controls (review.js puts those in form), go to the
// panel once per task ({type:'cp-comments', op:'state', state: {form, local, session}}), which keeps them in
// "<page>.state.json". review.js reaches them through window.__cpState.
(() => {
  const me = document.currentScript, data = me?.previousElementSibling;
  let seed = {};
  if (data?.type === 'application/json') try { seed = JSON.parse(data.textContent) || {}; } catch { /* none kept */ }
  data?.remove();
  me?.remove();
  const map = (o) => new Map(o && typeof o === 'object' ? Object.entries(o).filter(([, v]) => v !== null) : []);
  const S = { form: map(seed.form), local: map(seed.local), session: map(seed.session) };
  let t = 0;
  const post = () => {
    t = 0;
    S.before?.(); // review.js: the controls' values as they are now
    const o = (m) => Object.fromEntries(m);
    parent.postMessage({ type: 'cp-comments', op: 'state', state: { form: o(S.form), local: o(S.local), session: o(S.session) } }, '*');
  };
  S.save = () => { t ||= setTimeout(post, 0); }; // once per task, however many writes it made
  // ponytail: getItem/setItem/removeItem/clear/key/length only; property access (localStorage.x, Object.keys) would
  // need a Proxy
  const storage = (m) => ({
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(String(k)) ?? null,
    setItem(k, v) { m.set(String(k), String(v)); S.save(); },
    removeItem(k) { if (m.delete(String(k))) S.save(); },
    clear() { if (m.size) { m.clear(); S.save(); } },
  });
  for (const [name, key] of [['localStorage', 'local'], ['sessionStorage', 'session']]) {
    try { window[name]; continue; } catch { /* the sandbox: none */ }
    Object.defineProperty(window, name, { value: storage(S[key]), configurable: true, enumerable: true });
  }
  Object.defineProperty(window, '__cpState', { value: S });
})();
