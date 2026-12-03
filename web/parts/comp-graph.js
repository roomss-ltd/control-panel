// comp-graph.js: the branch graph that cp:pipeline and cp:replay draw down their left edge (docs/pipeline.md,
// docs/replay.md), drawn like a git commit graph: lanes are vertical lines, each step is a node on its lane, a side
// lane forks off a node with a smooth curve and merges back into the next one. Every line is a gradient from the
// colour of the node it leaves to the colour of the node it reaches, so two colours never meet at a hard join. One
// SVG per card sits behind the node column; paint measures the card's anchors and redraws it. The pure helpers
// (edges, pathOf, markup) are tested by graph_test.js. The file sorts before the parts that use it.
'use strict';
{
  const BEND = 22; // the most height a lane change takes, in px
  const R = { t: 5, s: 4, x: 3, o: 7 }; // node radius by kind: trunk, side, small side (a step), outcome
  const STATES = new Set(['done', 'run', 'fail', 'wait', 'skip', 'part', 'open']);
  const f2 = (v) => +v.toFixed(2);

  // edges: the lines between nodes [{trunk}], in page order. Trunk nodes join in order. The side nodes after a
  // trunk node fork off it (bending just below it), follow each other, and merge into the next trunk node (bending
  // just above it, as a merge commit's second parent does); with no next trunk node the side lane just ends.
  function edges(nodes) {
    const out = [];
    let t = -1, p = -1; // the last trunk node, the last node
    nodes.forEach((n, i) => {
      if (n.trunk) {
        if (t >= 0) out.push({ a: t, b: i, bend: 'end' });
        if (p > t) out.push({ a: p, b: i, bend: 'end' });
        t = i;
      } else if (p >= 0) {
        out.push({ a: p, b: i, bend: p === t ? 'start' : 'end' });
      }
      p = i;
    });
    return out;
  }

  // pathOf: an SVG path from (x1, y1) down to (x2, y2). Straight on one lane; across lanes a cubic S of at most BEND
  // px, vertical at both of its ends so it meets the straight parts without a kink, placed just after the start
  // (a fork) or just before the end (a merge).
  function pathOf(x1, y1, x2, y2, bend) {
    if (x1 === x2) return `M${x1} ${f2(y1)}V${f2(y2)}`;
    if (y2 <= y1) return `M${x1} ${f2(y1)}L${x2} ${f2(y2)}`;
    const h = Math.min(BEND, y2 - y1), s = bend === 'start' ? y1 : y2 - h, m = f2(s + h / 2);
    return `M${x1} ${f2(y1)}${s > y1 ? `V${f2(s)}` : ''}C${x1} ${m} ${x2} ${m} ${x2} ${f2(s + h)}${s + h < y2 ? `V${f2(y2)}` : ''}`;
  }

  // GLYPH: what an outcome node carries inside, by state (a check, a cross, a dash), drawn around its centre
  const GLYPH = { done: 'm-3 0l2 2.2l4-4.4', fail: 'm-2.4-2.4l4.8 4.8m0-4.8l-4.8 4.8', part: 'm-2.8 0h5.6' };

  // stops: a gradient's stops from colour a to colour b, starting at offset `from`. Between the ends two stops are
  // mixed in OKLCH, so complementary colours blend through a clean hue (red to green by amber, green to blue by teal)
  // rather than the muddy brown a plain sRGB gradient passes through.
  function stops(a, b, from) {
    const at = (o, c) => `<stop offset="${f2(o)}" style="stop-color:${c}"/>`;
    const mix = (t) => at(from + (1 - from) * t, `color-mix(in oklch, var(--cg-${a}) ${Math.round((1 - t) * 100)}%, var(--cg-${b}))`);
    return at(0, `var(--cg-${a})`) + (from > 0 ? at(from, `var(--cg-${a})`) : '') + mix(1 / 3) + mix(2 / 3) + at(1, `var(--cg-${b})`);
  }

  // markup: the SVG's inner markup. nodes: [{x, y, r, s, trunk, kind}] with s a state (done, run, fail, wait, skip,
  // part, open; each a --cg-<s> colour); tops: [{x, y}] where a lane starts (a line down to its first trunk node
  // that stays faint and takes the node's colour over its last BEND px); uid keeps the gradient ids unique on the
  // page. A line ends at the rim of each node it joins, so a hollow node shows the card through it. Lines go first,
  // then the moving dashes into running nodes, then the nodes.
  function markup(nodes, tops, uid) {
    let defs = '', lines = '', flow = '', dots = '', k = 0;
    const line = (x1, y1, x2, y2, bend, sa, sb, from = 0) => {
      const d = pathOf(x1, y1, x2, y2, bend);
      let stroke = `var(--cg-${sa})`;
      if (sa !== sb) {
        const id = `${uid}-${k++}`;
        defs += `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${f2(y1)}" x2="${x2}" y2="${f2(y2)}">` +
          `${stops(sa, sb, from)}</linearGradient>`;
        stroke = `url(#${id})`;
      }
      lines += `<path d="${d}" style="stroke:${stroke}"/>`;
      if (sb === 'run') flow += `<path class="cg-flow" d="${d}"/>`;
    };
    for (const t of tops) {
      const n = nodes.find((x) => x.trunk && x.x === t.x && x.y > t.y);
      if (n) line(t.x, t.y, n.x, n.y - n.r, null, 'base', n.s, 1 - BEND / Math.max(BEND, n.y - n.r - t.y));
    }
    for (const e of edges(nodes)) {
      const a = nodes[e.a], b = nodes[e.b];
      line(a.x, a.y + a.r, b.x, b.y - b.r, e.bend, a.s, b.s);
    }
    for (const n of nodes) {
      const at = `cx="${n.x}" cy="${f2(n.y)}"`;
      if (n.s === 'run') dots += `<circle class="cg-ring" ${at} r="${n.r}"/>`;
      // a hollow node's ring is drawn inside its radius, so it is as big as a filled one
      const hollow = n.s === 'wait' || n.s === 'skip' || n.s === 'open';
      dots += `<circle class="cg-n s-${n.s}" ${at} r="${hollow ? n.r - 0.75 : n.r}"/>`;
      if (n.kind === 'o' && GLYPH[n.s]) dots += `<path class="cg-gl" d="M${n.x} ${f2(n.y)}${GLYPH[n.s]}"/>`;
    }
    return (defs ? `<defs>${defs}</defs>` : '') + lines + flow + dots;
  }

  // ---- the browser ----

  // lineY: the middle of the first line of el's text (a label that wraps keeps its node on its first line), else
  // the middle of el's box (an empty anchor in a row).
  function lineY(el) {
    const r = document.createRange();
    r.selectNodeContents(el);
    for (const b of r.getClientRects()) if (b.height > 0) return b.top + b.height / 2;
    const b = el.getBoundingClientRect();
    return b.top + b.height / 2;
  }

  let uids = 0;
  const num = (cs, k, d) => parseFloat(cs.getPropertyValue(k)) || d;
  // paint redraws the graph of host into svg (an absolutely placed child at host's top left). Every anchor under
  // scope is read in page order: data-cg="<state> <lane> <kind>" is a node (kind t trunk, o the outcome, s side, x
  // a small side node), data-cg-top="<lane>" a lane's start. A lane's x is --cg-x0 + lane × --cg-p (unitless px on
  // host). An anchor not on screen (in a closed row) is skipped. The markup is replaced only when it changed, so a
  // live card's repaint does not restart the animations; when it is, --cg-t keeps them in step with the clock.
  function paint(host, svg, scope) {
    const hr = host.getBoundingClientRect(), cs = getComputedStyle(host);
    const x0 = num(cs, '--cg-x0', 14), p = num(cs, '--cg-p', 16);
    const xOf = (l) => Math.round(x0 + (Number(l) || 0) * p);
    const nodes = [], tops = [];
    for (const a of scope.querySelectorAll('[data-cg],[data-cg-top]')) {
      if (!a.getClientRects().length) continue;
      const y = lineY(a) - hr.top;
      if (a.dataset.cgTop != null) { tops.push({ x: xOf(a.dataset.cgTop), y }); continue; }
      const [s0, l, kind] = a.dataset.cg.split(' '), s = STATES.has(s0) ? s0 : 'wait'; // only known words reach the markup
      nodes.push({ x: xOf(l), y, r: R[kind] || R.t, s, kind, trunk: kind === 't' || kind === 'o' });
    }
    svg.__cgId ||= 'cg' + ++uids;
    const html = markup(nodes, tops, svg.__cgId), w = Math.ceil(hr.width), h = Math.ceil(hr.height);
    if (svg.__cg !== html) {
      svg.__cg = html;
      svg.style.setProperty('--cg-t', -(performance.now() % 2000).toFixed(0) + 'ms');
      svg.innerHTML = html;
    }
    if (svg.getAttribute('width') !== String(w)) svg.setAttribute('width', w);
    if (svg.getAttribute('height') !== String(h)) svg.setAttribute('height', h);
  }

  // svgFor: host's graph SVG, made on first use as host's last child
  function svgFor(host) {
    let s = host.querySelector(':scope > svg.cg');
    if (!s) {
      s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      s.setAttribute('class', 'cg');
      s.setAttribute('aria-hidden', 'true');
      host.append(s);
    }
    return s;
  }

  if (typeof module === 'object') module.exports = { edges, pathOf, stops, markup, BEND, R };
  if (typeof window === 'object') window.CG = { paint, svgFor };
}
