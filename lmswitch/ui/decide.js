// Decide: show the model something (camera, screen, pictures, video frames, text or JSON) and ask about it.
// Every question is one pill that fills with light as far as the model is sure, the answer at its end; a Where
// answer is a pin on the picture itself. Click a question to see all its answers, its options and its kind.
// With the camera or screen on, everything is asked again on the next frame, so the answers move live.
// Kinds, from the model's three primitives (yes/no, pick one, rate):
//   Number: digits 0-9, then a ladder of "more than k?"; Tags: one yes/no per tag;
//   Where: 3x3 overlapping crops asking "is it here?", then again zoomed in around the likeliest spot.
const KINDS = [
  ["noul", "Yes or no", null],
  ["choice", "Pick one", "One of your options"],
  ["score", "Rate", "A place on your scale"],
  ["number", "Number", "Counts within a range"],
  ["tags", "Tags", "Every tag that fits"],
  ["where", "Where", "A pin on the picture"],
];
const LEVELS = "not at all, a little, somewhat, very, completely";
const KIND_OPTS = { choice: "Options", score: "Levels, lowest first", tags: "Tags", number: "Range" };
const PIN_COLORS = ["#ff5c5c", "#4dabf7", "#51cf66", "#fcc419", "#cc5de8", "#ff922b"];
let D = JSON.parse(localStorage.decide || "null") || {
  state: "", questions: [
    { type: "noul", text: "Is there a person in the picture?" },
    { type: "choice", text: "What is the main color?", options: "red, green, blue, black, white" },
    { type: "where", text: "Where is the cup?" },
  ] };
let scene = { images: [], cam: null }, answers = {}, asking = false, again = false, opened = -1, took = 0;
// a tag keeps its colour wherever it shows, from its name
const tagColor = n => PIN_COLORS[[...n].reduce((a, c) => a * 31 + c.charCodeAt(0) >>> 0, 7) % PIN_COLORS.length];
const saveD = () => localStorage.decide = JSON.stringify(D);
const list = s => (s || "").split(",").map(x => x.trim()).filter(Boolean);
// "Name: what it means" explains an option to the model
const opt = s => { const i = s.indexOf(":"); return i > 0 ? [s.slice(0, i).trim(), s.slice(i + 1).trim() || null] : [s, null]; };
const range = q => { const m = (q.options || "").match(/(\d+)\s*[-–—to ]+\s*(\d+)/); return m ? [Math.min(+m[1], +m[2]), Math.max(+m[1], +m[2])] : [0, 20]; };
const pct = p => `${Math.round(p * 100)}%`;
const pinColor = i => PIN_COLORS[D.questions.slice(0, i).filter(q => q.type === "where").length % PIN_COLORS.length];
// "Where is the red cup?" -> "red cup", the pin's label
const subject = t => t.replace(/^\s*where\s*(?:'s|is|are)?\s*(?:the|a|an|my)?\s*/i, "").replace(/[?.!\s]+$/, "") || t;

// A new question's kind and options come from how it is asked: "How many…" counts, "Where…" points,
// "How tidy…" rates, and options after the question ("What shape? circle, square") make it a pick.
function guess(t) {
  const m = t.match(/^(.*?\?)\s*(.+,.+)$/);
  if (m) return { type: /^\s*which\b.*\b(all|ones)\b/i.test(m[1]) ? "tags" : "choice", text: m[1].trim(), options: m[2].trim() };
  if (/^\s*(how many|how much|count)\b/i.test(t)) return { type: "number", text: t, options: "0–20" };
  if (/^\s*where\b/i.test(t)) return { type: "where", text: t };
  if (/^\s*how\s+(?!many|much|do|does|did|is|are|can|to)\w+/i.test(t)) return { type: "score", text: t, options: LEVELS };
  if (/^\s*(what|which)\b/i.test(t)) return { type: "choice", text: t, options: "" };
  return { type: "noul", text: t };
}

// ------------------------------------------------------------------ the view
function renderDecide() {
  const v = $("#decide");
  const media = h("div", { cls: "scene" + (scene.cam || scene.images.length ? "" : " empty") });
  if (scene.cam) {
    scene.cam.video.classList.toggle("flip", !!D.flip && !scene.cam.screen);
    media.append(scene.cam.video, h("button", { cls: "tool corner", title: scene.cam.screen ? "Stop sharing" : "Camera off", onclick: camOff }, icon("x")),
      !scene.cam.screen && h("button", { cls: "tool corner c2", title: "Flip", onclick: () => { D.flip = !D.flip; saveD(); renderDecide(); } }, icon("flip")));
  }
  else if (scene.images.length) media.append(...scene.images.map((u, i) => h("img", { src: u, title: scene.images.length > 1 ? "Right-click to remove" : null,
    oncontextmenu: e => { e.preventDefault(); scene.images.splice(i, 1); renderDecide(); ask(); } })),
    h("button", { cls: "tool corner", title: "Clear", onclick: () => { scene.images = []; renderDecide(); ask(); } }, icon("x")));
  else media.append(
    h("button", { cls: "big", onclick: () => camOn() }, icon("camera"), "Camera"),
    navigator.mediaDevices?.getDisplayMedia && h("button", { cls: "big", onclick: () => camOn(true) }, icon("screen"), "Screen"),
    h("button", { cls: "big", title: "Or drop or paste one", onclick: () => $("#file").click() }, icon("attach"), "Picture"));
  media.append(h("div", { cls: "pins" }), h("span", { cls: "lat", title: "Time for one round of answers", hidden: !took }, secs(took)));
  const state = h("textarea", { cls: "dstate", rows: 1, placeholder: "Context", title: "Text or JSON the model reads with the picture",
    oninput: e => { D.state = e.target.value; grow(e.target); saveD(); askSoon(); } });
  state.value = D.state;
  const blank = h("input", { cls: "dnew", placeholder: "Ask something", onkeydown: e => {
    const t = e.target.value.trim();
    if (e.key !== "Enter" || !t) return;
    const q = guess(t);
    D.questions.push(q); saveD();
    opened = KIND_OPTS[q.type] && !q.options ? D.questions.length - 1 : -1;   // a pick with no options yet asks for them
    renderDecide(); ask();
    (opened >= 0 ? $("#decide .dq.open .dopts") : $("#decide .dnew")).focus();
  } });
  v.replaceChildren(media, h("div", { cls: "dqs" }, state, ...D.questions.map(questionEl), blank));
  grow(state);
  media.querySelectorAll("img").forEach(el => el.addEventListener("load", drawPins));
  media.querySelector("video")?.addEventListener("resize", drawPins);
  drawPins();
}
const grow = el => { el.style.height = "auto"; el.style.height = el.scrollHeight + "px"; };

function questionEl(q, i) {
  const open = opened === i;
  const text = h("input", { cls: "dtext", value: q.text,
    oninput: e => { q.text = e.target.value; saveD(); askSoon(); },
    onkeydown: e => {
      if (e.key === "Backspace" && !e.target.value) { e.preventDefault(); remove(i); }
      if (e.key === "Enter") e.target.blur();
    } });
  const row = h("div", { cls: "dq" + (open ? " open" : ""), style: q.type === "where" ? `--pin:${pinColor(i)}` : null,
    onclick: e => { if (e.target.closest("input, .kinds, .tool, .dans-all")) return; opened = open ? -1 : i; renderDecide(); } },
    h("div", { cls: "dhead" },
      h("i", { cls: "dlit" }),
      q.type === "where" ? h("span", { cls: "dot" }) : null,
      text,
      h("span", { cls: "dans" }),
      h("button", { cls: "tool", title: "Remove", onclick: () => remove(i) }, icon("x"))));
  if (open) {
    const setKind = k => {
      q.type = k;
      if (k === "score" && !q.options) q.options = LEVELS;
      if (k === "choice" && (!q.options || q.options === LEVELS)) q.options = "yes, no, maybe";
      if (k === "number" && !/\d/.test(q.options || "")) q.options = "0–20";
      saveD(); delete answers[i]; renderDecide(); ask();
    };
    row.append(h("div", { cls: "kinds" }, ...KINDS.map(([k, name, tip]) =>
      h("b", { cls: k === q.type ? "on" : "", title: tip, onclick: () => setKind(k) }, name))));
    if (KIND_OPTS[q.type]) row.append(h("input", { cls: "dopts", value: q.options || "", placeholder: KIND_OPTS[q.type],
      title: q.type === "choice" || q.type === "tags" ? "“name: what it means” explains one" : null,
      oninput: e => { q.options = e.target.value; saveD(); askSoon(); } }));
    row.append(h("div", { cls: "dans-all" }));
  }
  paintRow(row, q, answers[i]);
  return row;
}

function remove(i) {
  const [gone] = D.questions.splice(i, 1); saveD(); answers = {}; opened = -1; renderDecide(); ask();
  const undo = () => { D.questions.splice(i, 0, gone); saveD(); renderDecide(); ask(); }; did(undo); toast("Question removed", undo);
}

// What a pill shows: the answer, and how sure (the light's length)
function verdict(q, a) {
  if (!a) return null;
  if (a.error) return { text: "Error", sure: 0, bad: a.error };
  if (q.type === "noul") return a.noul >= .5 ? { text: "Yes", sure: a.noul, tone: "yes" } : { text: "No", sure: 1 - a.noul, tone: "no" };
  if (q.type === "number") return { text: a.label, sure: a.p };
  if (q.type === "where") return a.found ? { text: pct(a.p), sure: a.p, quiet: true } : a.found === false ? { text: "Not there", sure: a.p } : null;
  if (q.type === "tags") {
    const on = a.items.filter(t => t.p >= .5), sure = a.items.reduce((s, t) => s + Math.max(t.p, 1 - t.p), 0) / a.items.length;
    return { tags: on.map(t => t.name), text: on.length ? "" : "none fit", sure, quiet: !on.length };
  }
  const probs = a.probabilities || {}, keys = Object.keys(probs);
  if (q.type === "score") {
    // the light is the place on the scale (the model's expected level), so it moves as the scene changes
    const levels = list(q.options).map(o => opt(o)[0]), at = Math.min(keys.length - 1, Math.round(a.score ?? 0));
    return { text: levels[at] ?? keys[at] ?? "", sure: (a.score ?? 0) / Math.max(1, keys.length - 1), place: probs[keys[at]] ?? 0 };
  }
  return { text: a.choice ?? "", sure: probs[a.choice] ?? 0 };
}

function paintRow(row, q, a) {
  const v = verdict(q, a);
  row.classList.toggle("bad", !!v?.bad);
  row.classList.toggle("wait", !v);
  row.classList.toggle("yes", v?.tone === "yes");
  row.classList.toggle("no", v?.tone === "no");
  row.querySelector(".dlit").style.width = v ? `${(v.sure * 100).toFixed(1)}%` : "0";
  const ans = row.querySelector(".dans");
  ans.textContent = v ? v.text : "";
  if (v?.tags) ans.append(...v.tags.map(t => h("span", { cls: "tc", style: `--tc:${tagColor(t)}` }, t)));
  ans.title = v?.bad || (v && !v.quiet ? `${pct(v.place ?? v.sure)} sure` : "");
  ans.classList.toggle("quiet", !!v?.quiet);
  const all = row.querySelector(".dans-all");
  if (!all) return;
  all.replaceChildren();
  if (!a || a.error) { if (a?.error) all.append(h("div", { cls: "err" }, a.error)); return; }
  const bar = (label, p, top) => h("div", { cls: "arow" + (top ? " top" : "") }, h("span", { cls: "albl" }, label),
    h("div", { cls: "bar" }, h("i", { cls: "p", style: `width:${(p * 100).toFixed(1)}%` })), h("span", { cls: "val" }, pct(p)));
  if (q.type === "tags") all.append(h("div", { cls: "tagres" }, a.items.map(t =>
    h("span", { cls: "tg" + (t.p >= .5 ? " on" : ""), style: `--tc:${tagColor(t.name)}`, title: `${pct(t.p)} likely` }, t.name))));
  else if (q.type === "noul") all.append(bar("Yes", a.noul, a.noul >= .5), bar("No", 1 - a.noul, a.noul < .5));
  else if (q.type === "choice" || q.type === "score") {
    const probs = a.probabilities || {}, levels = list(q.options).map(o => opt(o)[0]);
    Object.entries(probs).forEach(([k, p], j) => all.append(bar(q.type === "score" ? levels[j] ?? k : k, p, q.type === "score" ? k === Object.keys(probs)[Math.round(a.score ?? 0)] : k === a.choice)));
  }
}

// repaint answers only, so typing in a question keeps its focus
function paintAnswers() {
  const rows = $("#decide").querySelectorAll(".dq");
  D.questions.forEach((q, i) => rows[i] && paintRow(rows[i], q, answers[i]));
  drawPins();
}

// ------------------------------------------------------------------ number: digits, then a ladder
const STEPS = 12;
function numberPlan(lo, hi) {
  const digits = lo <= 9, top = Math.min(hi, 9);
  if (digits && hi <= 9) return { digits, top, T: [] };
  const start = digits ? 9 : lo, span = hi - start;
  let T = span <= STEPS ? Array.from({ length: span + 1 }, (_, i) => start + i)
    : Array.from({ length: STEPS + 1 }, (_, i) => Math.round(start > 0 ? start * (hi / start) ** (i / STEPS) : start + span * i / STEPS));
  T[0] = start; T[T.length - 1] = hi;
  return { digits, top, T: [...new Set(T)].sort((a, b) => a - b) };
}
function numberAnswer(q, got, id) {
  const [lo, hi] = range(q), plan = numberPlan(lo, hi), s = plan.digits ? got[id] : null;
  const ladder = plan.T.map(k => ({ k, p: got[`${id}_gt${k}`]?.noul }));
  if (s) {
    const e = Object.entries(s.probabilities || {}), [best, p] = e.reduce((a, b) => b[1] > a[1] ? b : a, ["0", 0]);
    if (+best < 9 || !plan.T.length) return { label: String(Math.min(Math.max(+best, lo), hi)), p };
  }
  // the ladder is P(more than k): report the middle half of it, and how likely that range is
  const pts = [{ k: (s ? 9 : lo) - 1, S: s ? s.probabilities["9"] ?? 1 : 1 }];
  for (const { k, p } of ladder) pts.push({ k, S: Math.min(pts[pts.length - 1].S, p ?? 0) });
  const cross = th => pts.findIndex((pt, i) => i > 0 && pt.S < th);
  const i75 = cross(.75), i50 = cross(.5), i25 = cross(.25);
  if (i75 < 0) return { label: `${hi}+`, p: Math.max(pts[pts.length - 1].S, .01) };
  const a = pts[i75 - 1].k + 1, b = i25 < 0 ? null : pts[i25].k;
  const mid = i50 < 0 ? `${hi}+` : String(Math.round((pts[i50 - 1].k + 1 + pts[i50].k) / 2));
  return { label: b != null && a >= b ? String(b) : `≈${mid} · ${a}–${b ?? hi + "+"}`,
    p: Math.max(.01, Math.min(1, pts[i75 - 1].S - (i25 < 0 ? 0 : pts[i25].S))) };
}

// ------------------------------------------------------------------ asking
function payload() {
  const qs = {};
  D.questions.forEach((q, i) => {
    const text = q.text.trim(), id = "q" + i, o = list(q.options).map(opt);
    if (!text) return;
    if (q.type === "noul") qs[id] = { type: "noul", instructions: text };
    else if (q.type === "choice" && o.length >= 2) qs[id] = { type: "choice", instructions: text, criteria: Object.fromEntries(o) };
    else if (q.type === "score" && o.length >= 2) qs[id] = { type: "score", instructions: text, criteria: o.slice(0, 10).map(([n, d]) => d ? `${n}: ${d}` : n) };
    else if (q.type === "number") {
      const [lo, hi] = range(q), plan = numberPlan(lo, hi);
      if (plan.digits) qs[id] = { type: "score", instructions: text,
        criteria: plan.T.length ? [...Array(9).keys()].map(String).concat("9 or more") : [...Array(plan.top + 1).keys()].map(String) };
      for (const k of plan.T) qs[`${id}_gt${k}`] = { type: "noul", instructions: `${text} Is the number more than ${k}?` };
    } else if (q.type === "tags") o.forEach(([n], j) => qs[`${id}_t${j}`] = { type: "noul", instructions: `${text} Does this apply: ${n}?` });
  });
  return qs;
}
// JSON typed as context goes to the model as JSON
const stateOf = t => { try { const j = JSON.parse(t); if (j && typeof j === "object") return j; } catch {} return t || " "; };

let askT;
const askSoon = () => { clearTimeout(askT); askT = setTimeout(ask, 400); };
// One round: the questions in one request and every Where search beside it, all on the same frame,
// each answer painted the moment it arrives.
async function ask() {
  if (activeView() !== "decide") return;
  if (asking) { again = true; return; }
  const model = current(), qs = payload();
  const pic = scene.cam ? grab() : scene.images[0] ? await picture(scene.images[0]) : null;
  const files = scene.cam ? [shrink(pic, 512).toDataURL("image/jpeg", .85)] : scene.images;
  const wheres = D.questions.map((q, i) => [q, i]).filter(([q]) => q.type === "where" && q.text.trim());
  if (!files.length && !D.state.trim()) { answers = {}; return paintAnswers(); }
  asking = true;
  const t0 = performance.now(), jobs = [];
  if (Object.keys(qs).length) jobs.push(api("/v1/systemone", { model, state: stateOf(D.state), files, questions: qs }).then(r => {
    const got = r.answers || r.questions || r;
    D.questions.forEach((q, i) => {
      const id = "q" + i;
      if (q.type === "number") { if (got[id] || got[`${id}_gt${range(q)[1]}`]) answers[i] = numberAnswer(q, got, id); }
      else if (q.type === "tags") {
        const items = list(q.options).map((o, j) => ({ name: opt(o)[0], p: got[`${id}_t${j}`]?.noul })).filter(t => t.p != null);
        if (items.length) answers[i] = { items };
      } else if (q.type !== "where" && got[id]) answers[i] = got[id];
    });
  }, e => D.questions.forEach((q, i) => { if (q.type !== "where") answers[i] = { error: e.message }; }))
    .then(() => activeView() === "decide" && paintAnswers()));
  for (const [q, i] of wheres) jobs.push(pic ? locate(pic, q.text.trim(), model).then(f => { answers[i] = f; },
    e => { answers[i] = { error: e.message }; }).then(() => activeView() === "decide" && paintAnswers()) : Promise.resolve());
  await Promise.all(jobs);
  took = performance.now() - t0;
  const lat = $("#decide .lat"); if (lat) { lat.hidden = false; lat.textContent = secs(took); }
  asking = false;
  if (again || scene.cam) { again = false; setTimeout(ask, scene.cam ? 30 : 0); }
}

// Where, precisely: 3x3 overlapping crops asking "is it here?", then the same in a window half the size
// around the likeliest spot. The point is the probability-weighted centre; its spread is the ring.
// Measured on a ball pasted at known spots: 3% of the picture off, 0.6 s.
async function locate(pic, text, model) {
  const q = { type: "noul", instructions: `${text} Is it in this picture?` };
  const round = async (region, n, scale) => {
    const [rx0, ry0, rx1, ry1] = region, tw = Math.min(1, (rx1 - rx0) / n * scale), th = Math.min(1, (ry1 - ry0) / n * scale), boxes = [];
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      const cx = rx0 + (rx1 - rx0) * (c + .5) / n, cy = ry0 + (ry1 - ry0) * (r + .5) / n;
      const x0 = Math.min(Math.max(0, cx - tw / 2), 1 - tw), y0 = Math.min(Math.max(0, cy - th / 2), 1 - th);
      boxes.push([x0, y0, x0 + tw, y0 + th]);
    }
    const ps = await Promise.all(boxes.map(b => api("/v1/systemone", { model, state: " ", files: [crop(pic, b)], questions: { q } })
      .then(r => (r.answers || r.questions || r).q.noul)));
    return [ps, boxes];
  };
  const centre = (ps, boxes) => {
    const w = ps.map(p => p ** 4), tot = w.reduce((a, b) => a + b, 0) || 1, cs = boxes.map(b => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]);
    const x = w.reduce((s, wi, j) => s + wi * cs[j][0], 0) / tot, y = w.reduce((s, wi, j) => s + wi * cs[j][1], 0) / tot;
    return [x, y, Math.sqrt(w.reduce((s, wi, j) => s + wi * ((cs[j][0] - x) ** 2 + (cs[j][1] - y) ** 2), 0) / tot)];
  };
  const [p1, b1] = await round([0, 0, 1, 1], 3, 1.6);
  if (Math.max(...p1) < .3) return { found: false, p: 1 - Math.max(...p1) };
  // zoomed in, 3x3 again: 2x2 was 0.3 s faster but put the pin 7-10% off instead of 1-4%
  const [x1, y1] = centre(p1, b1), half = .25;
  const x0 = Math.min(Math.max(0, x1 - half), 1 - 2 * half), y0 = Math.min(Math.max(0, y1 - half), 1 - 2 * half);
  const [p2, b2] = await round([x0, y0, x0 + 2 * half, y0 + 2 * half], 3, 1.5);
  const [x, y, spread] = centre(p2, b2);
  return { found: true, x, y, spread: Math.max(spread / 3, .02), p: Math.max(...p2) };
}
const picture = src => new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = src; });
// each crop at about 256x256, the model's smallest image
function crop(src, [x0, y0, x1, y1]) {
  const W = src.naturalWidth || src.width, H = src.naturalHeight || src.height, bw = (x1 - x0) * W, bh = (y1 - y0) * H, k = Math.sqrt(256 * 256 / (bw * bh));
  const c = document.createElement("canvas"); c.width = Math.max(32, Math.round(bw * k)); c.height = Math.max(32, Math.round(bh * k));
  c.getContext("2d").drawImage(src, x0 * W, y0 * H, bw, bh, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", .9);
}

// pins for Where answers, over the picture as it is shown, each labelled with what it points at
function drawPins() {
  const box = $("#decide .pins"); if (!box) return;
  const el = $("#decide .scene video, #decide .scene img");
  if (!el) return box.replaceChildren();
  const w = el.videoWidth || el.naturalWidth, hh = el.videoHeight || el.naturalHeight; if (!w) return;
  const r = el.getBoundingClientRect(), sr = box.parentElement.getBoundingClientRect();
  const k = Math.min(r.width / w, r.height / hh), dw = w * k, dh = hh * k, ox = r.left - sr.left + (r.width - dw) / 2, oy = r.top - sr.top + (r.height - dh) / 2;
  const keep = new Set();
  D.questions.forEach((q, i) => {
    const f = q.type === "where" && answers[i]?.found && answers[i]; if (!f) return;
    const key = "p" + i; keep.add(key);
    let pin = box.querySelector(`[data-k="${key}"]`);          // the same pin moves, so live answers glide
    if (!pin) box.append(pin = h("div", { cls: "pin", "data-k": key }, h("i"), h("span")));
    pin.style.cssText = `left:${ox + f.x * dw}px;top:${oy + f.y * dh}px;--r:${Math.max(8, f.spread * Math.max(dw, dh))}px;--pin:${pinColor(i)}`;
    pin.querySelector("span").textContent = subject(q.text);
  });
  box.querySelectorAll(".pin").forEach(p => keep.has(p.dataset.k) || p.remove());
}
addEventListener("resize", () => activeView() === "decide" && drawPins());

function grab() {
  const v = scene.cam.video, c = document.createElement("canvas"), k = Math.min(1, 1024 / Math.max(v.videoWidth, v.videoHeight, 1));
  c.width = v.videoWidth * k; c.height = v.videoHeight * k;
  const g = c.getContext("2d");
  if (D.flip && !scene.cam.screen) { g.translate(c.width, 0); g.scale(-1, 1); }   // the model sees what you see
  g.drawImage(v, 0, 0, c.width, c.height);
  return c;
}
// the questions read the frame at 512 px: 4-5x faster than 1024 (165 vs 766 ms on d1-3B); Where crops the full frame
function shrink(src, max) {
  const k = Math.min(1, max / Math.max(src.width, src.height, 1));
  if (k === 1) return src;
  const c = document.createElement("canvas"); c.width = Math.round(src.width * k); c.height = Math.round(src.height * k);
  c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
  return c;
}
async function camOn(screen) {
  try {
    const stream = screen ? await navigator.mediaDevices.getDisplayMedia({ video: true })
      : await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } });
    const video = h("video", { autoplay: true, muted: true, playsinline: true }); video.srcObject = stream;
    scene.cam = { stream, video, screen };
    stream.getVideoTracks()[0].onended = camOff;      // the browser's own "stop sharing"
    await new Promise(r => video.onloadedmetadata = r);
    renderDecide(); ask();
  } catch (e) { if (e.name !== "NotAllowedError") fail(e); }
}
function camOff() { scene.cam?.stream.getTracks().forEach(t => t.stop()); scene.cam = null; renderDecide(); }

// a video becomes 8 frames across its length
async function videoFrames(f) {
  const url = URL.createObjectURL(f), v = h("video", { muted: true, preload: "auto", src: url }), out = [];
  await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = rej; });
  const c = document.createElement("canvas"), k = Math.min(1, 768 / Math.max(v.videoWidth, v.videoHeight, 1));
  c.width = v.videoWidth * k; c.height = v.videoHeight * k;
  for (let i = 0; i < 8; i++) {
    v.currentTime = v.duration * (i + .5) / 8;
    await new Promise(r => v.onseeked = r);
    c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
    out.push(c.toDataURL("image/jpeg", .85));
  }
  URL.revokeObjectURL(url);
  return out;
}

async function decideDrop(files) {
  for (const f of files) {
    if (f.type.startsWith("image/")) scene.images.push(await blobUrl(f));
    else if (f.type.startsWith("video/")) { try { scene.images.push(...await videoFrames(f)); } catch (e) { fail(e); } }
    else if (f.type === "application/json" || /\.(json|txt|md)$/i.test(f.name)) { D.state = await f.text(); saveD(); }
  }
  renderDecide(); ask();
}
