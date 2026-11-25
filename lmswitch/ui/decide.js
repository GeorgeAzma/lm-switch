// Decision models answer questions about a scene (camera, pictures, text) with probabilities.
// With the camera on, every answer is asked again on the next frame, so the bars move live.
const TYPES = [["noul", "Yes or no"], ["choice", "Pick"], ["score", "Rate"]];
const LEVELS = "not at all, a little, somewhat, very, completely";
let D = JSON.parse(localStorage.decide || "null") || {
  state: "", questions: [
    { type: "noul", text: "Is there a person in the picture?" },
    { type: "choice", text: "What is the main color?", options: "red, green, blue, black, white" },
    { type: "score", text: "How tidy is the scene?", options: LEVELS },
  ] };
let scene = { images: [], cam: null }, answers = {}, asking = false, again = false, lastMs = 0;
const saveD = () => localStorage.decide = JSON.stringify(D);
const list = s => (s || "").split(",").map(x => x.trim()).filter(Boolean);

function renderDecide() {
  const v = $("#decide");
  const media = h("div", { cls: "scene" });
  if (scene.cam) media.append(scene.cam.video, h("button", { cls: "tool corner", title: "Camera off", onclick: camOff }, icon("x")));
  else if (scene.images.length) media.append(...scene.images.map((u, i) => h("img", { src: u,
    oncontextmenu: e => { e.preventDefault(); scene.images.splice(i, 1); renderDecide(); ask(); } })),
    h("button", { cls: "tool corner", title: "Clear", onclick: () => { scene.images = []; renderDecide(); ask(); } }, icon("x")));
  else media.append(h("div", { cls: "scene-empty" },
    h("button", { cls: "pill", onclick: camOn }, icon("camera"), "Camera"),
    h("button", { cls: "pill", onclick: () => $("#file").click() }, icon("attach"), "Picture")));
  const state = h("textarea", { cls: "state", rows: 2, placeholder: "Context", oninput: e => { D.state = e.target.value; saveD(); askSoon(); } });
  state.value = D.state;
  const qs = D.questions.map((q, i) => questionEl(q, i));
  const blank = h("input", { cls: "qtext new", placeholder: "Ask something", onkeydown: e => {
    if (e.key === "Enter" && e.target.value.trim()) { D.questions.push({ type: "noul", text: e.target.value.trim() }); saveD(); renderDecide(); ask();
      $("#decide .qtext.new").focus(); } } });
  v.replaceChildren(media, state, ...qs, h("div", { cls: "q" }, blank),
    h("div", { cls: "meta" }, lastMs ? `${(lastMs / 1000).toFixed(1)} s per answer` : ""));
}

function questionEl(q, i) {
  const a = answers[i];
  const type = h("button", { cls: "qtype", title: "Change kind", onclick: () => {
    const k = TYPES.findIndex(t => t[0] === q.type), next = TYPES[(k + 1) % TYPES.length][0];
    q.type = next; if (next === "score" && !q.options) q.options = LEVELS; if (next === "choice" && (!q.options || q.options === LEVELS)) q.options = "yes, no, maybe";
    saveD(); delete answers[i]; renderDecide(); ask(); } }, TYPES.find(t => t[0] === q.type)[1]);
  const text = h("input", { cls: "qtext", value: q.text, oninput: e => { q.text = e.target.value; saveD(); askSoon(); },
    onkeydown: e => { if (e.key === "Backspace" && !e.target.value) { remove(); e.preventDefault(); } } });
  const remove = () => {
    const [gone] = D.questions.splice(i, 1); saveD(); answers = {}; renderDecide(); ask();
    const undo = () => { D.questions.splice(i, 0, gone); saveD(); renderDecide(); ask(); }; did(undo); toast("Question removed", undo);
  };
  const opts = q.type !== "noul" && h("input", { cls: "qopts", value: q.options || "", placeholder: "Options",
    oninput: e => { q.options = e.target.value; saveD(); askSoon(); } });
  return h("div", { cls: "q" + (a?.error ? " bad" : "") },
    h("div", { cls: "qhead" }, type, text, h("button", { cls: "tool", title: "Remove", onclick: remove }, icon("x"))),
    opts, answerEl(q, a));
}

function answerEl(q, a) {
  if (!a) return h("div", { cls: "ans" }, h("div", { cls: "bar" + (asking ? " busy" : "") }));
  if (a.error) return h("div", { cls: "err" }, a.error);
  const barRow = (label, p, top) => h("div", { cls: "arow" + (top ? " top" : "") }, h("span", { cls: "albl" }, label),
    h("div", { cls: "bar" }, h("i", { cls: "p", style: `width:${(p * 100).toFixed(1)}%` })), h("span", { cls: "val" }, `${Math.round(p * 100)}%`));
  if (q.type === "noul") return h("div", { cls: "ans" }, barRow(a.noul >= .5 ? "Yes" : "No", a.noul >= .5 ? a.noul : 1 - a.noul, true));
  const probs = a.probabilities || {}, keys = Object.keys(probs);
  if (q.type === "choice") {
    const best = a.choice;
    return h("div", { cls: "ans" }, keys.map(k => barRow(k, probs[k], k === best)));
  }
  const levels = list(q.options), at = Math.round(a.score ?? 0);
  return h("div", { cls: "ans" }, keys.map((k, j) => barRow(levels[j] ?? k, probs[k], j === at)));
}

let askT;
const askSoon = () => { clearTimeout(askT); askT = setTimeout(ask, 400); };
async function ask() {
  if (activeView() !== "decide") return;
  if (asking) { again = true; return; }
  const model = current(), qs = {};
  D.questions.forEach((q, i) => {
    if (!q.text.trim()) return;
    const o = list(q.options);
    qs["q" + i] = q.type === "noul" ? { type: "noul", instructions: q.text }
      : q.type === "choice" ? { type: "choice", instructions: q.text, criteria: Object.fromEntries(o.map(x => [x, null])) }
      : { type: "score", instructions: q.text, criteria: o.slice(0, 10) };
  });
  const files = scene.cam ? [frame()] : scene.images;
  if (!Object.keys(qs).length || (!files.length && !D.state.trim())) return renderDecide();
  asking = true; const t0 = performance.now();
  try {
    const r = await api("/v1/systemone", { model, state: D.state || " ", files, questions: qs });
    const got = r.answers || r.questions || r;
    answers = {};
    D.questions.forEach((q, i) => { if (got["q" + i]) answers[i] = got["q" + i]; });
    lastMs = performance.now() - t0;
  } catch (e) {
    answers = {}; D.questions.forEach((q, i) => answers[i] = { error: e.message });
  }
  asking = false;
  if (activeView() === "decide") paintAnswers();
  if (again || scene.cam) { again = false; setTimeout(ask, scene.cam ? 50 : 0); }
}
// repaint answers only, so typing in a question keeps its focus
function paintAnswers() {
  const qs = $("#decide").querySelectorAll(".q:not(:last-of-type)");
  D.questions.forEach((q, i) => {
    const el = qs[i]; if (!el) return;
    el.classList.toggle("bad", !!answers[i]?.error);
    el.querySelector(".ans, .err")?.replaceWith(answerEl(q, answers[i]));
  });
  $("#decide .meta").textContent = lastMs ? `${(lastMs / 1000).toFixed(1)} s per answer` : "";
}

function frame() {
  const v = scene.cam.video, c = document.createElement("canvas"), k = Math.min(1, 768 / Math.max(v.videoWidth, v.videoHeight, 1));
  c.width = v.videoWidth * k; c.height = v.videoHeight * k;
  c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", .85);
}
async function camOn() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } });
    const video = h("video", { autoplay: true, muted: true, playsinline: true }); video.srcObject = stream;
    scene.cam = { stream, video };
    await new Promise(r => video.onloadedmetadata = r);
    renderDecide(); ask();
  } catch (e) { fail(e); }
}
function camOff() { scene.cam?.stream.getTracks().forEach(t => t.stop()); scene.cam = null; renderDecide(); }

async function decideDrop(files) {
  for (const f of files) if (f.type.startsWith("image/")) scene.images.push(await blobUrl(f));
  renderDecide(); ask();
}
