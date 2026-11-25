// Decision models answer questions about a scene (camera, screen, pictures, video frames, text or JSON)
// with probabilities, in one pass and no generated text. With the camera or screen on, every answer is asked
// again on the next frame, so the bars move live. Kinds, from the model's three primitives:
//   Yes or no (P yes), Pick one (a probability per option), Rate (a place on an ordered scale),
//   Number (digits 0-9, then a ladder of "more than k?"), Tags (one yes/no per tag),
//   Where (a 3x3 grid, then a zoom search over crops for a point).
const KINDS = [
  ["noul", "Yes or no", "How likely the answer is yes"],
  ["choice", "Pick one", "Picks one of your options, with how likely each is"],
  ["score", "Rate", "Places it on your scale, lowest level first"],
  ["number", "Number", "Counts, within the range you give"],
  ["tags", "Tags", "Checks each tag on its own and shows the ones that fit"],
  ["where", "Where", "Points to it in the picture"],
];
const LEVELS = "not at all, a little, somewhat, very, completely";
const KIND_OPTS = { choice: "Options", score: "Levels, lowest first", tags: "Tags", number: "Range" };
let D = JSON.parse(localStorage.decide || "null") || {
  state: "", questions: [
    { type: "noul", text: "Is there a person in the picture?" },
    { type: "choice", text: "What is the main color?", options: "red, green, blue, black, white" },
    { type: "score", text: "How tidy is the scene?", options: LEVELS },
  ] };
let scene = { images: [], cam: null }, answers = {}, asking = false, again = false, lastMs = 0, picking = -1;
const saveD = () => localStorage.decide = JSON.stringify(D);
const list = s => (s || "").split(",").map(x => x.trim()).filter(Boolean);
// "Name: what it means" explains an option to the model
const opt = s => { const i = s.indexOf(":"); return i > 0 ? [s.slice(0, i).trim(), s.slice(i + 1).trim() || null] : [s, null]; };
const range = q => { const m = (q.options || "").match(/(\d+)\s*[-–—to ]+\s*(\d+)/); return m ? [Math.min(+m[1], +m[2]), Math.max(+m[1], +m[2])] : [0, 20]; };
const guessKind = t => /^\s*(how many|how much|count)\b/i.test(t) ? "number" : /^\s*where\b/i.test(t) ? "where" : "noul";
const pct = p => `${Math.round(p * 100)}%`;

function renderDecide() {
  const v = $("#decide");
  const media = h("div", { cls: "scene" });
  if (scene.cam) media.append(scene.cam.video, h("button", { cls: "tool corner", title: scene.cam.screen ? "Stop sharing" : "Camera off", onclick: camOff }, icon("x")));
  else if (scene.images.length) media.append(...scene.images.map((u, i) => h("img", { src: u,
    oncontextmenu: e => { e.preventDefault(); scene.images.splice(i, 1); renderDecide(); ask(); } })),
    h("button", { cls: "tool corner", title: "Clear", onclick: () => { scene.images = []; renderDecide(); ask(); } }, icon("x")));
  else media.append(h("div", { cls: "scene-empty" },
    h("button", { cls: "pill", onclick: () => camOn() }, icon("camera"), "Camera"),
    navigator.mediaDevices?.getDisplayMedia && h("button", { cls: "pill", onclick: () => camOn(true) }, icon("screen"), "Screen"),
    h("button", { cls: "pill", onclick: () => $("#file").click() }, icon("attach"), "Picture")));
  media.append(h("div", { cls: "pins" }));
  const state = h("textarea", { cls: "state", rows: 2, placeholder: "Context", oninput: e => { D.state = e.target.value; saveD(); askSoon(); } });
  state.value = D.state;
  const qs = D.questions.map((q, i) => questionEl(q, i));
  const blank = h("input", { cls: "qtext new", placeholder: "Ask something", onkeydown: e => {
    const t = e.target.value.trim();
    if (e.key === "Enter" && t) {
      const type = guessKind(t);
      D.questions.push({ type, text: t, options: type === "number" ? "0–20" : "" }); saveD(); renderDecide(); ask();
      $("#decide .qtext.new").focus();
    } } });
  v.replaceChildren(media, state, ...qs, h("div", { cls: "q" }, blank),
    h("div", { cls: "meta" }, lastMs ? `${(lastMs / 1000).toFixed(1)} s per answer` : ""));
  media.querySelectorAll("img, video").forEach(el => el.addEventListener("load", drawPins) || el.addEventListener("loadedmetadata", drawPins));
  drawPins();
}

function questionEl(q, i) {
  const a = answers[i];
  const setKind = k => {
    q.type = k;
    if (k === "score" && !q.options) q.options = LEVELS;
    if (k === "choice" && (!q.options || q.options === LEVELS)) q.options = "yes, no, maybe";
    if (k === "number" && !/\d/.test(q.options || "")) q.options = "0–20";
    picking = -1; saveD(); delete answers[i]; renderDecide(); ask();
  };
  const kind = KINDS.find(t => t[0] === q.type) || KINDS[0];
  // the kind opens into all kinds, so you see what there is and pick one
  const type = picking === i
    ? h("span", { cls: "kinds" }, ...KINDS.map(([k, name, tip]) => h("b", { cls: k === q.type ? "on" : "", title: tip, onclick: () => setKind(k) }, name)))
    : h("button", { cls: "qtype", title: kind[2], onclick: () => { picking = i; renderDecide(); } }, kind[1]);
  const text = h("input", { cls: "qtext", value: q.text, oninput: e => { q.text = e.target.value; saveD(); askSoon(); },
    onkeydown: e => { if (e.key === "Backspace" && !e.target.value) { remove(); e.preventDefault(); } } });
  const remove = () => {
    const [gone] = D.questions.splice(i, 1); saveD(); answers = {}; renderDecide(); ask();
    const undo = () => { D.questions.splice(i, 0, gone); saveD(); renderDecide(); ask(); }; did(undo); toast("Question removed", undo);
  };
  const opts = KIND_OPTS[q.type] && h("input", { cls: "qopts", value: q.options || "", placeholder: KIND_OPTS[q.type],
    title: q.type === "choice" || q.type === "tags" ? "Write “name: what it means” to explain one" : null,
    oninput: e => { q.options = e.target.value; saveD(); askSoon(); } });
  return h("div", { cls: "q" + (a?.error ? " bad" : "") },
    h("div", { cls: "qhead" }, type, picking === i ? null : text, h("button", { cls: "tool", title: "Remove", onclick: remove }, icon("x"))),
    opts, answerEl(q, a));
}

const barRow = (label, p, top, val) => h("div", { cls: "arow" + (top ? " top" : "") }, h("span", { cls: "albl" }, label),
  h("div", { cls: "bar" }, h("i", { cls: "p", style: `width:${(p * 100).toFixed(1)}%` })), h("span", { cls: "val" }, val ?? pct(p)));
function answerEl(q, a) {
  if (!a) return h("div", { cls: "ans" }, h("div", { cls: "bar" + (asking ? " busy" : "") }));
  if (a.error) return h("div", { cls: "err" }, a.error);
  if (q.type === "noul") return h("div", { cls: "ans" }, barRow(a.noul >= .5 ? "Yes" : "No", a.noul >= .5 ? a.noul : 1 - a.noul, true));
  if (q.type === "number") return h("div", { cls: "ans" }, barRow(a.label, a.p, true));
  if (q.type === "tags") return h("div", { cls: "ans tagres" }, a.items.map(t =>
    h("span", { cls: "tg" + (t.p >= .5 ? " on" : "") }, t.name, h("b", {}, pct(t.p >= .5 ? t.p : 1 - t.p)))));
  if (q.type === "where") return h("div", { cls: "ans" }, a.found === false ? barRow("Not there", a.p, true)
    : barRow(a.fine ? `${Math.round(a.fine.x * 100)}% across, ${Math.round(a.fine.y * 100)}% down` : a.cell, a.p, true));
  const probs = a.probabilities || {}, keys = Object.keys(probs);
  if (q.type === "choice") return h("div", { cls: "ans" }, keys.map(k => barRow(k, probs[k], k === a.choice)));
  const levels = list(q.options).map(o => opt(o)[0]), at = Math.round(a.score ?? 0);
  return h("div", { cls: "ans" }, keys.map((k, j) => barRow(levels[j] ?? k, probs[k], j === at)));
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
const CELLS = { "top-left": "Top left", top: "Top", "top-right": "Top right", left: "Left", center: "Center", right: "Right",
  "bottom-left": "Bottom left", bottom: "Bottom", "bottom-right": "Bottom right" };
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
    else if (q.type === "where") qs[id] = { type: "choice", instructions: text,
      criteria: { ...Object.fromEntries(Object.entries(CELLS).map(([k, v]) => [k, `${v} of the picture`])), none: "Not in the picture" } };
  });
  return qs;
}
// JSON typed as context goes to the model as JSON
const stateOf = t => { try { const j = JSON.parse(t); if (j && typeof j === "object") return j; } catch {} return t || " "; };

let askT;
const askSoon = () => { clearTimeout(askT); askT = setTimeout(ask, 400); };
async function ask() {
  if (activeView() !== "decide") return;
  if (asking) { again = true; return; }
  const model = current(), qs = payload();
  const files = scene.cam ? [frame()] : scene.images;
  if (!Object.keys(qs).length || (!files.length && !D.state.trim())) return renderDecide();
  asking = true; const t0 = performance.now();
  try {
    const r = await api("/v1/systemone", { model, state: stateOf(D.state), files, questions: qs });
    const got = r.answers || r.questions || r, next = {};
    D.questions.forEach((q, i) => {
      const id = "q" + i;
      if (q.type === "number") { if (got[id] || got[`${id}_gt${range(q)[1]}`]) next[i] = numberAnswer(q, got, id); }
      else if (q.type === "tags") {
        const items = list(q.options).map((o, j) => ({ name: opt(o)[0], p: got[`${id}_t${j}`]?.noul })).filter(t => t.p != null);
        if (items.length) next[i] = { items };
      } else if (q.type === "where" && got[id]) {
        const g = got[id], none = g.choice === "none";
        next[i] = { cell: CELLS[g.choice] || g.choice, p: g.probabilities?.[g.choice] ?? .5, found: none ? false : undefined, fine: answers[i]?.fine };
      } else if (got[id]) next[i] = got[id];
    });
    answers = next;
    lastMs = performance.now() - t0;
  } catch (e) {
    answers = {}; D.questions.forEach((q, i) => answers[i] = { error: e.message });
  }
  if (activeView() === "decide") paintAnswers();
  await refine(files[0]);
  asking = false;
  if (again || scene.cam) { again = false; setTimeout(ask, scene.cam ? 50 : 0); }
}

// Where, precisely: 3x3 overlapping crops asking "is it here?", then the same in a window half the size
// around the likeliest spot. The point is the probability-weighted centre; its spread is the ring.
async function refine(src) {
  const targets = D.questions.map((q, i) => [q, i]).filter(([q, i]) => q.type === "where" && answers[i] && !answers[i].error && answers[i].found !== false);
  if (!targets.length || !src) return;
  const img = await picture(src);
  for (const [q, i] of targets) {
    try {
      const found = await locate(img, q.text.trim());
      if (answers[i]) answers[i] = { ...answers[i], fine: found.found ? found : null, found: found.found ? undefined : false, p: found.found ? found.p : 1 - found.p };
      if (activeView() === "decide") paintAnswers();
    } catch (e) { answers[i] = { error: e.message }; }
  }
}
async function locate(img, text) {
  const q = { type: "noul", instructions: `${text} Is it in this picture?` };
  const round = async (region, n, scale) => {
    const [rx0, ry0, rx1, ry1] = region, tw = Math.min(1, (rx1 - rx0) / n * scale), th = Math.min(1, (ry1 - ry0) / n * scale), boxes = [];
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      const cx = rx0 + (rx1 - rx0) * (c + .5) / n, cy = ry0 + (ry1 - ry0) * (r + .5) / n;
      const x0 = Math.min(Math.max(0, cx - tw / 2), 1 - tw), y0 = Math.min(Math.max(0, cy - th / 2), 1 - th);
      boxes.push([x0, y0, x0 + tw, y0 + th]);
    }
    const ps = await Promise.all(boxes.map(b => api("/v1/systemone", { model: current(), state: " ", files: [crop(img, b)], questions: { q } })
      .then(r => (r.answers || r.questions || r).q.noul)));
    return [ps, boxes];
  };
  const centre = (ps, boxes) => {
    const w = ps.map(p => p ** 4), tot = w.reduce((a, b) => a + b, 0) || 1, cs = boxes.map(b => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]);
    const x = w.reduce((s, wi, j) => s + wi * cs[j][0], 0) / tot, y = w.reduce((s, wi, j) => s + wi * cs[j][1], 0) / tot;
    return [x, y, Math.sqrt(w.reduce((s, wi, j) => s + wi * ((cs[j][0] - x) ** 2 + (cs[j][1] - y) ** 2), 0) / tot)];
  };
  const [p1, b1] = await round([0, 0, 1, 1], 3, 1.6);
  if (Math.max(...p1) < .3) return { found: false, p: Math.max(...p1) };
  const [x1, y1] = centre(p1, b1), half = .25;
  const x0 = Math.min(Math.max(0, x1 - half), 1 - 2 * half), y0 = Math.min(Math.max(0, y1 - half), 1 - 2 * half);
  const [p2, b2] = await round([x0, y0, x0 + 2 * half, y0 + 2 * half], 3, 1.5);
  const [x, y, spread] = centre(p2, b2);
  return { found: true, x, y, spread: Math.max(spread / 3, .02), p: Math.max(...p2) };
}
const picture = src => new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = src; });
function crop(img, [x0, y0, x1, y1]) {
  const W = img.naturalWidth, H = img.naturalHeight, bw = (x1 - x0) * W, bh = (y1 - y0) * H, k = Math.sqrt(256 * 256 / (bw * bh));
  const c = document.createElement("canvas"); c.width = Math.max(32, Math.round(bw * k)); c.height = Math.max(32, Math.round(bh * k));
  c.getContext("2d").drawImage(img, x0 * W, y0 * H, bw, bh, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", .9);
}

// pins for Where answers, over the picture as it is shown
function drawPins() {
  const box = $("#decide .pins"); if (!box) return;
  const el = $("#decide .scene video, #decide .scene img"); box.replaceChildren();
  if (!el) return;
  const w = el.videoWidth || el.naturalWidth, hh = el.videoHeight || el.naturalHeight; if (!w) return;
  const r = el.getBoundingClientRect(), sr = box.parentElement.getBoundingClientRect();
  const k = Math.min(r.width / w, r.height / hh), dw = w * k, dh = hh * k, ox = r.left - sr.left + (r.width - dw) / 2, oy = r.top - sr.top + (r.height - dh) / 2;
  D.questions.forEach((q, i) => {
    const f = q.type === "where" && answers[i]?.fine; if (!f) return;
    const rad = Math.max(10, f.spread * Math.max(dw, dh));
    box.append(h("i", { cls: "pin", title: q.text, style: `left:${ox + f.x * dw}px;top:${oy + f.y * dh}px;--r:${rad}px` }));
  });
}
addEventListener("resize", () => activeView() === "decide" && drawPins());

// repaint answers only, so typing in a question keeps its focus
function paintAnswers() {
  const qs = $("#decide").querySelectorAll(".q:not(:last-of-type)");
  D.questions.forEach((q, i) => {
    const el = qs[i]; if (!el) return;
    el.classList.toggle("bad", !!answers[i]?.error);
    el.querySelector(".ans, .err")?.replaceWith(answerEl(q, answers[i]));
  });
  $("#decide .meta").textContent = lastMs ? `${(lastMs / 1000).toFixed(1)} s per answer` : "";
  drawPins();
}

function frame() {
  const v = scene.cam.video, c = document.createElement("canvas"), k = Math.min(1, 1024 / Math.max(v.videoWidth, v.videoHeight, 1));
  c.width = v.videoWidth * k; c.height = v.videoHeight * k;
  c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", .85);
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
