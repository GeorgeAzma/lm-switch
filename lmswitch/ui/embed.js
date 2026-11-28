// Embedding playground: every line is a text. They are placed on a map by meaning, compared
// pairwise in a grid, and ranked against a query, which may be arithmetic: "king - man + woman".
// Rerankers rank the lines against the query instead.
let E = JSON.parse(localStorage.embed || "null") || {
  lines: "A cat sleeps on the warm windowsill.\nA kitten naps in the sun.\nThe stock market fell sharply today.\nInvestors sold shares after the report.\nHow do I bake sourdough bread?\nMix flour, water and starter, then let it rise.\nThe dog chased the ball across the park.",
  query: "pets resting" };
const vecs = new Map();     // model + text -> unit vector
let hoverLine = -1, hoverPair = -1, embedSeq = 0;
const saveE = () => localStorage.embed = JSON.stringify(E);
const unit = v => { const n = Math.hypot(...v) || 1; return v.map(x => x / n); };
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

async function embed(texts) {
  const model = current(), need = [...new Set(texts.filter(t => !vecs.has(model + "\0" + t)))];
  if (need.length) {
    const r = await api("/v1/embeddings", { model, input: need });
    r.data.forEach((d, i) => vecs.set(model + "\0" + need[i], unit(d.embedding)));
  }
  return texts.map(t => vecs.get(model + "\0" + t));
}

// "a - b + c" -> [[+1, a], [-1, b], [+1, c]]
const terms = q => q.split(/\s+([+-])\s+/).reduce((acc, x, i, all) => (i % 2 ? acc : [...acc, [all[i - 1] === "-" ? -1 : 1, x.trim()]]), []).filter(t => t[1]);

function renderEmbed() {
  const v = $("#embed"), rerank = MODELS.find(m => m.id === current())?.shape?.kind === "rerank";
  const ta = h("textarea", { cls: "lines", spellcheck: "false", oninput: e => { E.lines = e.target.value; saveE(); embedSoon(); } });
  ta.value = E.lines;
  const qi = h("input", { cls: "query", placeholder: rerank ? "Query" : "king - man + woman", value: E.query,
    oninput: e => { E.query = e.target.value; saveE(); embedSoon(); } });
  v.replaceChildren(h("div", { cls: "eleft" }, qi, ta),
    h("div", { cls: "eright" }, h("div", { cls: "ranked" }), !rerank && h("canvas", { cls: "map" }), !rerank && h("div", { cls: "grid" })));
  runEmbed();
}

let embedT;
const embedSoon = () => { clearTimeout(embedT); embedT = setTimeout(runEmbed, 300); };
async function runEmbed() {
  if (activeView() !== "embed") return;
  const seq = ++embedSeq, lines = E.lines.split("\n").map(s => s.trim()).filter(Boolean);
  const m = MODELS.find(x => x.id === current()), rerank = m?.shape?.kind === "rerank";
  const ranked = $("#embed .ranked");
  try {
    if (rerank) {
      if (!E.query.trim() || !lines.length) return ranked.replaceChildren();
      const r = await api("/v1/rerank", { model: current(), query: E.query, documents: lines });
      if (seq !== embedSeq) return;
      const res = (r.results || r).map(x => ({ i: x.index, s: x.relevance_score ?? x.score }));
      const lo = Math.min(...res.map(x => x.s)), hi = Math.max(...res.map(x => x.s));
      return ranked.replaceChildren(...res.sort((a, b) => b.s - a.s).map(x => rankRow(lines[x.i], (x.s - lo) / (hi - lo || 1), x.s.toFixed(2))));
    }
    const ts = terms(E.query);
    const all = await embed([...lines, ...ts.map(t => t[1])]);
    if (seq !== embedSeq) return;
    const L = all.slice(0, lines.length);
    let q = null;
    if (ts.length) { q = new Array(L[0]?.length || all[lines.length].length).fill(0); ts.forEach(([s], i) => all[lines.length + i].forEach((x, j) => q[j] += s * x)); q = unit(q); }
    // the odd one out is furthest from all the others
    const mean = L.map((a, i) => L.reduce((s, b, j) => s + (i === j ? 0 : dot(a, b)), 0) / Math.max(1, L.length - 1));
    const odd = L.length > 2 ? mean.indexOf(Math.min(...mean)) : -1;
    const sims = q ? L.map(a => dot(a, q)) : null;
    const order = lines.map((_, i) => i);
    // in arithmetic, the words you used are not answers: they go last, quiet
    const used = new Set(ts.length > 1 ? ts.map(t => t[1].toLowerCase()) : []), isUsed = i => used.has(lines[i].toLowerCase());
    if (sims) order.sort((a, b) => isUsed(a) - isUsed(b) || sims[b] - sims[a]);
    const lo = sims ? Math.min(...sims) : 0, hi = sims ? Math.max(...sims) : 1;
    ranked.replaceChildren(...(sims ? order.map(i => rankRow(lines[i], (sims[i] - lo) / (hi - lo || 1), sims[i].toFixed(2), i, i === odd, isUsed(i))) : []));
    drawMap(lines, L, q, odd, ts.length === 1 ? ts[0][1] : E.query);
    drawGrid(lines, L);
  } catch (e) { if (seq === embedSeq) ranked.replaceChildren(h("div", { cls: "err" }, e.message)); }
}

function rankRow(text, t, label, i, odd, used) {
  return h("div", { cls: "rank" + (odd ? " odd" : "") + (used ? " used" : ""), title: odd ? "Least like the others" : null,
    onpointerenter: () => { hoverLine = i ?? -1; redrawMap(); }, onpointerleave: () => { hoverLine = -1; redrawMap(); } },
    h("i", { style: `width:${(t * 100).toFixed(1)}%` }), h("span", {}, text), h("span", { cls: "val" }, label));
}

// 2-D map: the two main directions the texts differ in (PCA via the Gram matrix)
let mapState = null;
function drawMap(lines, L, q, odd, qLabel) {
  const pts = q ? [...L, q] : L, n = pts.length;
  if (n < 2) return;
  const dim = pts[0].length, mu = new Array(dim).fill(0);
  pts.forEach(p => p.forEach((x, j) => mu[j] += x / n));
  const C = pts.map(p => p.map((x, j) => x - mu[j]));
  const G = C.map(a => C.map(b => dot(a, b)));
  const eig = deflate => {
    let v = Array.from({ length: n }, (_, i) => Math.sin(i + 1 + deflate.length));
    for (let it = 0; it < 100; it++) {
      let w = G.map(r => dot(r, v));
      for (const [u, l] of deflate) { const k = dot(u, v); w = w.map((x, i) => x - l * k * u[i]); }
      const norm = Math.hypot(...w) || 1; v = w.map(x => x / norm);
    }
    let w = G.map(r => dot(r, v)); for (const [u, l] of deflate) { const k = dot(u, v); w = w.map((x, i) => x - l * k * u[i]); }
    return [v, dot(v, w)];
  };
  const e1 = eig([]), e2 = eig([e1]);
  const xy = pts.map((_, i) => [e1[0][i] * Math.sqrt(Math.max(e1[1], 0)), e2[0][i] * Math.sqrt(Math.max(e2[1], 0))]);
  mapState = { xy, labels: [...lines, ...(q ? [qLabel] : [])], q: !!q, odd };
  redrawMap();
}
function redrawMap() {
  const c = $("#embed canvas.map"); if (!c || !mapState) return;
  const { xy, labels, q, odd } = mapState, dpr = devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight;
  c.width = W * dpr; c.height = H * dpr;
  const g = c.getContext("2d"); g.scale(dpr, dpr);
  const css = getComputedStyle(document.body), ink = css.getPropertyValue("--ink"), ink2 = css.getPropertyValue("--ink-2"),
    acc = css.getPropertyValue("--accent"), warm = css.getPropertyValue("--warm");
  const xs = xy.map(p => p[0]), ys = xy.map(p => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)], pad = 24;
  const X = x => pad + (x - x0) / (x1 - x0 || 1) * (W - 2 * pad), Y = y => pad + (y - y0) / (y1 - y0 || 1) * (H - 2 * pad);
  g.font = "12px system-ui, sans-serif"; g.textBaseline = "middle";
  const hotAt = i => i === hoverLine || i === hoverPair, isQ = i => q && i === xy.length - 1;
  // dots first, then labels: each takes the first free spot around its dot (right, left, above, below),
  // and a label with no free spot stays hidden until you point at it. The pointed-at ones place first.
  const P = xy.map(([x, y]) => [X(x), Y(y)]), boxes = P.map(([px, py]) => [px - 5, py - 5, px + 5, py + 5]);
  xy.forEach((_, i) => {
    g.fillStyle = isQ(i) ? acc : i === odd ? warm : hotAt(i) ? ink : ink2;
    g.beginPath(); g.arc(P[i][0], P[i][1], isQ(i) || hotAt(i) ? 5 : 4, 0, 7); g.fill();
  });
  const order = [...xy.keys()].sort((a, b) => (hotAt(b) - hotAt(a)) || (isQ(b) - isQ(a)) || ((b === odd) - (a === odd)));
  const hit = (r, s) => r[0] < s[2] && s[0] < r[2] && r[1] < s[3] && s[1] < r[3];
  const placed = [];
  for (const i of order) {
    const full = labels[i], t = hotAt(i) || full.length <= 28 ? full : full.slice(0, 27) + "…";
    const w = Math.min(g.measureText(t).width, W - 16), hh = 14, [px, py] = P[i];
    const spots = [[px + 8, py - hh / 2], [px - 8 - w, py - hh / 2], [px - w / 2, py - 8 - hh], [px - w / 2, py + 8]];
    const at = spots.map(([x, y]) => [Math.max(4, Math.min(W - 4 - w, x)), Math.max(2, Math.min(H - 2 - hh, y))])
      .map(([x, y]) => [x, y, x + w, y + hh])
      .find(r => !placed.some(s => hit(r, s)) && !boxes.some((b, k) => k !== i && hit(r, b)));
    if (!at) continue;
    placed.push(at);
    g.fillStyle = isQ(i) ? acc : hotAt(i) ? ink : ink2;
    g.fillText(t, at[0], at[1] + hh / 2, w);
  }
}

// similarity grid: darker = closer in meaning
function drawGrid(lines, L) {
  const el = $("#embed .grid"); if (!el) return;
  const n = L.length, S = L.map(a => L.map(b => dot(a, b)));
  const off = S.flatMap((r, i) => r.filter((_, j) => j !== i)), lo = Math.min(...off), hi = Math.max(...off);
  el.style.gridTemplateColumns = `repeat(${n}, 1fr)`;
  // how alike, said against the other pairs here (raw cosines differ a lot between models)
  const word = s => { const t = (s - lo) / (hi - lo || 1); return t > .8 ? "the closest here" : t > .55 ? "close" : t > .3 ? "somewhat alike" : "far apart"; };
  const cut = t => t.length > 90 ? t.slice(0, 89) + "…" : t;
  el.replaceChildren(...S.flatMap((r, i) => r.map((s, j) => {
    const cell = h("i", { cls: "rich-tip", style: `opacity:${i === j ? 1 : (.08 + .92 * (s - lo) / (hi - lo || 1)).toFixed(3)}`,
      onpointerenter: () => { hoverLine = i; hoverPair = j; redrawMap(); }, onpointerleave: () => { hoverLine = hoverPair = -1; redrawMap(); } });
    cell.tipNode = () => i === j ? h("div", { cls: "pair" }, cut(lines[i]))
      : h("div", {}, h("div", { cls: "sim" }, h("b", {}, s.toFixed(2)), h("span", {}, word(s))),
        h("div", { cls: "pair" }, cut(lines[i])), h("div", { cls: "pair" }, cut(lines[j])));
    return cell;
  })));
}
addEventListener("resize", () => activeView() === "embed" && redrawMap());
// pointing at a dot on the map shows its whole label, even one that had no room
addEventListener("pointermove", e => {
  const c = e.target.closest?.("#embed canvas.map");
  if (!c || !mapState) return;
  const r = c.getBoundingClientRect(), { xy } = mapState, pad = 24, W = c.clientWidth, H = c.clientHeight;
  const xs = xy.map(p => p[0]), ys = xy.map(p => p[1]), [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const X = x => pad + (x - x0) / (x1 - x0 || 1) * (W - 2 * pad), Y = y => pad + (y - y0) / (y1 - y0 || 1) * (H - 2 * pad);
  let best = -1, bd = 14 ** 2;
  xy.forEach(([x, y], i) => { const d = (X(x) - (e.clientX - r.left)) ** 2 + (Y(y) - (e.clientY - r.top)) ** 2; if (d < bd) { bd = d; best = i; } });
  if (best !== hoverLine) { hoverLine = best; hoverPair = -1; redrawMap(); }
});
