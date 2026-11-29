// lm-switch: one page. Rail = models (and search), main = the conversation. See docs/ui.md.
const $ = (s, el = document) => el.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "cls") el.className = v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat(9)) if (k != null && k !== false) el.append(k.nodeType ? k : String(k));
  return el;
};
// tooltips: one quiet bubble for every title in the page, after a short rest; once one is showing,
// moving to the next control shows its tip at once
const tipEl = h("div", { id: "tip", role: "tooltip" });
document.body.append(tipEl);
let tipFor = null, tipT = 0, tipWarm = 0;
const tipHide = () => { clearTimeout(tipT); tipFor = null; if (tipEl.classList.contains("on")) tipWarm = performance.now(); tipEl.classList.remove("on"); };
addEventListener("pointerover", e => {
  const el = e.target.closest?.("[title], [data-tip], .rich-tip");
  if (el === tipFor) return;
  tipHide();
  if (!el || e.pointerType === "touch") return;
  if (el.title) { el.dataset.tip = el.title; el.removeAttribute("title"); }
  if (!el.dataset.tip && !el.tipNode) return;
  tipFor = el;
  tipT = setTimeout(() => {
    if (tipFor !== el || busy || !el.isConnected) return;
    if (el.tipNode) tipEl.replaceChildren(el.tipNode()); else tipEl.textContent = el.dataset.tip;
    const r = el.getBoundingClientRect(), w = tipEl.offsetWidth, hh = tipEl.offsetHeight;
    const x = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2));
    const below = r.bottom + 6 + hh < innerHeight;
    tipEl.style.left = x + "px"; tipEl.style.top = (below ? r.bottom + 6 : r.top - hh - 6) + "px";
    tipEl.classList.add("on");
  }, performance.now() - tipWarm < 400 ? 0 : 550);
});
for (const ev of ["pointerdown", "wheel", "keydown", "blur"]) addEventListener(ev, tipHide, { capture: true, passive: true });
const GB = 2 ** 30;
const size = b => b >= GB ? (b / GB).toFixed(1) + " GB" : Math.round(b / 2 ** 20) + " MB";
const kctx = n => n >= 1024 ? Math.round(n / 1024) + "k" : String(n);
const count = n => n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n);
const api = async (path, body, method) => {
  const r = await fetch(path, body === undefined && !method ? {} : {
    method: method || "POST", headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || j.error || r.statusText);
  return j;
};
const enc = encodeURIComponent;

// ---------------------------------------------------------------- toast + one undo
const undos = [];
function toast(msg, undo) {
  const t = $("#toast");
  t.replaceChildren(...[h("span", {}, msg), undo && h("button", { onclick: () => { runUndo(undo); t.classList.remove("on"); } }, "Undo")].filter(Boolean));
  t.classList.add("on"); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove("on"), undo ? 6000 : 2500);
}
const fail = e => toast(e.message || String(e));
function did(undo) { undos.push(undo); if (undos.length > 50) undos.shift(); }
async function runUndo(fn) { const i = undos.lastIndexOf(fn); if (i >= 0) undos.splice(i, 1); try { await fn(); refresh(true); } catch (e) { fail(e); } }
addEventListener("keydown", e => {
  const typing = e.target.closest("input, textarea, [contenteditable=true]");
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("#q").focus(); $("#q").select(); }
  else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !typing && undos.length) { e.preventDefault(); runUndo(undos[undos.length - 1]); }
  else if (e.key === "Escape") { if (!$("#pop").hidden) closePop(); else if (e.target === $("#q")) { $("#q").value = ""; search(); } else if (openSet) { openSet = ""; renderLib(); } }
});

// ---------------------------------------------------------------- state
let S = { hardware: null, runner: {}, forks: [], downloads: [] }, MODELS = [], sig = "", busy = 0, modelsAsk = 0;
let sel = localStorage.sel || "";
// the model you talk to: the one you picked, else the loaded one, else the first
const current = () => MODELS.some(m => m.id === sel) ? sel : S.runner.current?.model || MODELS[0]?.id || "";
const cap = () => S.hardware?.gpus.length ? S.hardware.vram_free : S.hardware?.ram.free || 1;

async function refresh(force) {
  try { S = await api("/api/state"); } catch { $("#endpoint").textContent = "lm-switch is not running"; return; }
  const s = JSON.stringify([S.downloads.map(d => d.status), S.forks.map(f => [f.status, f.ready, f.step]),
    S.runner.current?.model, S.runner.loading, S.runner.error, Math.round(S.hardware.vram_free / 2 ** 28)]);
  if (force || s !== sig) {
    sig = s;
    // answers can overtake each other: only the newest ask may replace the list
    const n = ++modelsAsk, got = await api("/api/models").catch(() => (sig = "", null));
    if (got && n === modelsAsk) MODELS = got;
  }
  if (!busy) renderLib();
  $("#endpoint").textContent = S.api.replace("http://", "");
}
setInterval(() => document.hidden || refresh(), 1500);
document.addEventListener("visibilitychange", () => document.hidden || refresh(true));

// ---------------------------------------------------------------- fit bar
// Drawn to scale: the tick is free VRAM, at 80% of the width. Solid = weights and buffers,
// light = context. Past the tick is warm: that part spills to the CPU.
function fitBar({ fixed, per, ctx, auto, max, onSet, progress, loading }) {
  const scale = cap() / 0.8, pct = b => Math.max(0, Math.min(100, 100 * b / scale)) + "%";
  const w = h("i", { cls: "w" }), c = h("i", { cls: "c" }), o = h("i", { cls: "o" });
  const bar = h("div", { cls: "bar" + (onSet ? " drag" : "") + (loading ? " busy" : "") },
    progress != null ? h("i", { cls: "p", style: `width:${progress * 100}%` }) : [w, c, o], h("i", { cls: "t", style: "left:80%" }));
  const label = h("span", { cls: "val ctx" + (auto ? " auto" : "") });
  const draw = n => {
    const total = fixed + per * n;
    w.style.width = pct(fixed); c.style.left = pct(fixed); c.style.width = pct(per * n);
    o.style.left = "80%"; o.style.width = total > cap() ? pct(total - cap()) : "0";
    label.textContent = n ? kctx(n) : "";
  };
  if (progress == null) draw(ctx);
  if (!onSet) return h("div", { cls: "fit" }, bar, label);

  let cur = ctx;
  const clamp = (n, fine) => { const q = fine ? 256 : 1024; return Math.max(1024, Math.min(max, Math.round(n / q) * q)); };
  const set = n => { cur = n; draw(n); label.classList.remove("auto"); };
  const commit = () => cur !== ctx && onSet(cur);
  const drag = (el, toCtx) => el.addEventListener("pointerdown", e => {
    if (e.button !== 0 || label.isContentEditable) return;
    e.preventDefault(); el.setPointerCapture(e.pointerId); busy++;
    const x0 = e.clientX, c0 = cur, r = bar.getBoundingClientRect();
    const move = ev => set(clamp(toCtx(ev, x0, c0, r), ev.shiftKey));
    if (el === bar) move(e);
    el.onpointermove = move;
    el.onpointerup = el.onpointercancel = () => { el.onpointermove = el.onpointerup = null; busy--; commit(); };
  });
  // on the bar the end of the context follows the pointer (bytes are linear); on the number, ratios (log)
  drag(bar, (ev, x0, c0, r) => ((ev.clientX - r.left) / r.width * scale - fixed) / per);
  drag(label, (ev, x0, c0) => c0 * 2 ** ((ev.clientX - x0) / (ev.shiftKey ? 240 : 60)));
  let wt;
  for (const el of [bar, label]) {
    el.addEventListener("wheel", e => {
      if (wheelOwner !== el) return;
      e.preventDefault(); busy++;
      set(clamp(cur * 2 ** (-Math.sign(e.deltaY) / (e.shiftKey ? 16 : 4)), true));
      clearTimeout(wt); wt = setTimeout(() => { busy--; commit(); }, 600);
    }, { passive: false });
    el.addEventListener("contextmenu", e => { e.preventDefault(); if (!auto) onSet(null); });
  }
  label.addEventListener("dblclick", () => {
    label.contentEditable = "true"; label.focus(); busy++;
    document.getSelection().selectAllChildren(label);
    const done = ok => {
      label.contentEditable = "false"; busy--; label.onblur = label.onkeydown = null;
      const m = label.textContent.trim().toLowerCase().match(/^([\d.]+)\s*(k?)$/);
      if (ok && m) { set(clamp(parseFloat(m[1]) * (m[2] ? 1024 : 1))); commit(); } else draw(cur);
    };
    label.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); done(true); } if (e.key === "Escape") done(false); };
    label.onblur = () => done(true);
  });
  return h("div", { cls: "fit" }, bar, label);
}
// a wheel gesture belongs to the element it started over
let wheelOwner = null, wheelAt = 0;
addEventListener("wheel", e => {
  if (performance.now() - wheelAt > 300) wheelOwner = e.target.closest(".bar, .ctx, .set.num");
  wheelAt = performance.now();
}, { capture: true, passive: true });

// ---------------------------------------------------------------- library
// words match in any order, ignoring - _ . and case
const words = s => s.toLowerCase().split(/[\s\-_.\/]+/).filter(Boolean);
const matches = (name, filter) => { const n = words(name).join(" "); return words(filter).every(w => n.includes(w)); };
const q = () => $("#q").value.trim();

let libKey = "";
function renderLib() {
  const lib = $("#lib"), filter = q();
  // rebuild only when something shown changed, so hover and clicks aren't disturbed
  const key = JSON.stringify([MODELS, S.downloads.map(d => [d.id, d.status, d.error]), S.runner, S.forks, sel, openSet, filter, Math.round(cap() / 2 ** 26)]);
  if (key === libKey) {        // only bytes arrived: the pills fill in place
    for (const d of S.downloads) { const el = lib.querySelector(`.dl[data-id="${CSS.escape(d.id)}"]`); if (!el) continue;
      const n = dlPill(d, el.firstChild.textContent), lit = el.querySelector(".lit");
      el.querySelectorAll(".val").forEach(v => v.textContent = n.children[1].textContent); lit.style.clipPath = n.querySelector(".lit").style.clipPath; }
    return;
  }
  libKey = key;
  const rows = [];
  for (const d of S.downloads.filter(d => ["downloading", "paused", "error"].includes(d.status))) {
    let name = d.paths[0].split("/").pop().replace(/(-0+1-of-\d+)?\.gguf$/i, "");
    if (/mmproj/i.test(name)) name = name.replace(/[-_.]?mmproj.*$/i, "") + " vision";
    if (filter && !matches(name, filter)) continue;
    const go = d.status === "downloading" ? "pause" : "resume";
    const pill = dlPill(d, name);
    pill.onclick = () => api(`/api/downloads/${go}?id=${enc(d.id)}`, {}).then(() => refresh(true)).catch(fail);
    rows.push(h("div", { cls: "row dlrow" }, h("div", { cls: "dline" }, pill,
      h("button", { cls: "ic", title: go === "pause" ? "Pause" : "Resume", onclick: () => pill.click() }, icon(go === "pause" ? "pause" : "play")),
      h("button", { cls: "ic", title: "Cancel", onclick: () => api(`/api/downloads?id=${enc(d.id)}`, undefined, "DELETE").then(() => refresh(true)).catch(fail) }, "×")),
      d.error && h("div", { cls: "err" }, d.error)));
  }
  for (const m of MODELS) if (!filter || matches(m.id, filter)) rows.push(modelRow(m));
  const cm = MODELS.find(m => m.id === current());
  const found = filter && cm && !cm.error ? setRows(cm, filter) : [];
  if (found.length) rows.push(h("div", { cls: "section" }, cm.id), h("div", { cls: "sets" }, found));
  lib.replaceChildren(...rows);
  showView(); renderTools();
  if (!MODELS.length && !S.downloads.length && !filter && document.activeElement === document.body) $("#q").focus();
  $("#send").disabled = !current() && !streaming;
}

// what a model can do beyond text, as small pills after its name; a "-mtp" file name becomes the MTP pill
const MTP = /[-_.]mtp$/i, shown = id => id.replace(MTP, "");
window.addEventListener("pagehide", e => { if (!e.persisted) navigator.sendBeacon("/api/exit"); });
// the drafter to fetch with a model: the current 8-bit one (as gguf.pick_drafter)
const pickDraft = groups => { const d = (groups || []).filter(g => g.drafter); const ok = d.filter(g => !/[-_.]old\b/i.test(g.name)); return (ok.length ? ok : d).sort((a, b) => !/q8/i.test(a.name) - !/q8/i.test(b.name) || a.name.length - b.name.length)[0]; };
const bn = n => n >= 1e9 ? `${(n / 1e9).toFixed(n < 1e10 ? 1 : 0).replace(/\.0$/, "")}B` : `${Math.round(n / 1e6)}M`;
const TASKS = { dialogue: ["Talks", "Holds a spoken conversation, listening while it speaks"], synthesis: ["Speaks", "Says the text you give it"],
  recognition: ["Transcribes", "Writes down what was said"], detection: ["Hears speech", "Finds where someone speaks"],
  diarization: ["Speakers", "Tells who speaks when"], enhancement: ["Cleans audio", "Removes noise from recordings"],
  image: ["Draws", "Makes pictures from words"], video: ["Video", "Makes short videos from words"] };
const badges = ({ moe, vision, mtp, draft, id, params, active, task, ocr }) => [!!params && h("span", { cls: "badge" }, bn(params)),
  !!TASKS[task] && h("span", { cls: "badge", "data-tip": TASKS[task][1] }, TASKS[task][0]),
  !!moe && h("span", { cls: "badge", "data-tip": active ? `Only ${bn(active)} of it works on each word, so it runs fast for its size` : "Only a few experts work on each word, so it runs fast for its size" }, "MoE"), !!draft && h("span", { cls: "badge", "data-tip": "A small drafter guesses ahead and the model checks it, for faster answers" }, "DSpark"),ocr ? h("span", { cls: "badge", "data-tip": "Writes out the text of a picture or PDF sent alone" }, "OCR") : !!vision && h("span", { cls: "badge", "data-tip": "Sees pictures" }, "Vision"),
  !!mtp && h("span", { cls: "badge", "data-tip": "Drafts ahead with its own head, for faster answers" }, "MTP")];

// a download is a pill that fills with light as it arrives, like a slider filling to its value
function dlPill(d, name) {
  const t = d.total ? d.done / d.total : 0, left = d.speed > 0 ? (d.total - d.done) / d.speed : 0;
  const eta = !left ? "" : left < 60 ? " · <1 min" : left < 3600 ? ` · ${Math.round(left / 60)} min` : ` · ${(left / 3600).toFixed(1)} h`;
  const row = h("div", { cls: "set dl", "data-id": d.id }, h("span", { cls: "lbl" }, name),
    h("span", { cls: "val" }, d.error ? "failed" : `${(d.done / GB).toFixed(1)} / ${size(d.total)}${d.status === "paused" ? " · paused" : eta}`));
  row.append(h("i", { cls: "lit", style: `clip-path:inset(0 ${(100 - t * 100).toFixed(2)}% 0 0 round 10px)` }, ...[...row.children].map(c => c.cloneNode(true))));
  return row;
}

function modelRow(m) {
  const r = S.runner, s = m.settings || {}, p = m.plan;
  const loaded = r.current?.model === m.id, loading = r.loading === m.id;
  const failed = !loading && !loaded && r.error?.startsWith(m.id + ":") && r.error.slice(m.id.length + 1).trim();
  const fork = S.forks.find(f => f.name === m.fork);
  // only the engine this model waits for counts as building for it
  const building = !m.fork && !m.suggest_fork && S.forks.find(f => f.status === "working" && (m.pending_fork?.name === f.name || m.fork_reason?.includes(f.name)));
  const eng = m.fork ? h("span", { cls: "eng", onclick: e => enginePop(e, m) }, m.fork)
    : building ? h("span", { cls: "eng", onclick: e => enginePop(e, m) }, `building ${building.name}` + (building.progress != null ? ` ${Math.round(building.progress * 100)}%` : ""))
    : m.suggest_fork ? h("span", { cls: "eng bad", title: m.suggest_fork.url, onclick: e => { e.stopPropagation(); addFork(m.suggest_fork.url); } }, `get ${m.suggest_fork.name}`)
    : h("span", { cls: "eng bad", title: m.fork_reason, onclick: e => enginePop(e, m) }, "no engine");
  const row = h("div", { cls: "row" + (current() === m.id ? " on" : "") + (loaded ? " loaded" : ""), style: "cursor:pointer",
    onclick: e => e.target.closest(".bar, .ctx, .eng, .x, .err, pre, .sets") || choose(m) },
    h("div", { cls: "top" },
      h("span", { cls: "name", title: m.shape ? [m.id, m.shape.arch, size(m.shape.total_bytes)].join(" · ") : null, }, shown(m.id))),
    h("div", { cls: "sub" },
      badges({ task: m.shape?.task, params: m.shape?.params, active: m.shape?.active_params, moe: m.shape?.moe, vision: m.caps?.includes("image"), mtp: m.shape?.mtp && !m.drafter, draft: m.drafter, id: m.id, ocr: m.ocr }),
      eng),
    m.error ? h("div", { cls: "err" }, m.error) : p && fitBar({
      fixed: p.fixed, per: p.per_token, ctx: p.ctx, auto: !s.ctx, max: m.shape.n_ctx_train, loading,
      onSet: n => setModel(m, { ctx: n }, n ? `Context ${kctx(n)}` : "Context auto"),
    }),
    failed && h("div", { cls: "err", onclick: async ev => {
      const el = ev.currentTarget; if (el.nextSibling?.tagName === "PRE") return el.nextSibling.remove();
      el.after(h("pre", {}, (await api("/api/server-log")).log)); busy++; setTimeout(() => busy--, 15000);
    } }, failed.split("\n")[0]),
    h("button", { cls: "x", title: "Delete", onclick: () => del(m) }, "×"),
    loaded && h("button", { cls: "x u", title: "Unload", onclick: () => api("/api/unload", {}).then(() => refresh(true)).catch(fail) }, icon("eject")),
    h("button", { cls: "x f", title: "Show in folder", onclick: () => api(`/api/reveal?id=${enc(m.id)}`, {}).catch(fail) }, icon("folder")),
    openSet === m.id && current() === m.id && !m.error && h("div", { cls: "sets" }, setRows(m)));
  if (loaded) row.querySelector(".name").prepend(h("span", { cls: "dot", style: "display:inline-block;margin-right:8px;vertical-align:middle", title: "Loaded" }));
  return row;
}

// clicking the model you're on opens its settings; clicking again closes them
let openSet = "";
function choose(m) {
  openSet = current() === m.id && openSet !== m.id ? m.id : "";
  sel = localStorage.sel = m.id;
  if (m.fork && S.runner.current?.model !== m.id && S.runner.loading !== m.id) api("/api/load", { model: m.id }).catch(fail);
  renderLib(); if (!openSet) $("#input").focus();
}

async function setModel(m, patch, msg) {
  const prev = {}; for (const k in patch) prev[k] = m.settings?.[k] ?? null;
  // the change shows at once: the row and the next drag work from it, not from the last refresh
  const next = { ...(m.settings || {}) };
  for (const k in patch) if (patch[k] == null || patch[k] === "") delete next[k]; else next[k] = patch[k];
  m.settings = next;
  await api(`/api/models/${enc(m.id)}`, patch).catch(fail);
  const undo = () => api(`/api/models/${enc(m.id)}`, prev);
  did(undo); toast(msg, undo); refresh(true);
}

async function del(m) {
  const { undo: token } = await api(`/api/models/${enc(m.id)}`, undefined, "DELETE").catch(e => (fail(e), {}));
  if (!token) return;
  const undo = () => api("/api/restore", { token });
  did(undo); toast(`Deleted ${m.id}`, undo); refresh(true);
}

// ---------------------------------------------------------------- popovers
function openPop(anchor, ...kids) {
  const pop = $("#pop"); pop.replaceChildren(...kids); pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  pop.style.left = Math.min(r.left, innerWidth - pop.offsetWidth - 8) + "px";
  pop.style.top = (r.bottom + 4 + pop.offsetHeight > innerHeight ? r.top - pop.offsetHeight - 4 : r.bottom + 4) + "px";
  busy++; pop._open = true;
}
function closePop() { const p = $("#pop"); if (p._open) { p._open = false; busy--; } p.hidden = true; renderLib(); }
addEventListener("pointerdown", e => { if (!$("#pop").hidden && !e.target.closest("#pop, .eng, .endpoint")) closePop(); });

const GIT = /^(?:https?:\/\/)?(?:www\.)?(github\.com|gitlab\.com|codeberg\.org)\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;
const addFork = url => { const g = url.match(GIT); url = g ? `https://${g[1]}/${g[2]}/${g[3]}` : url;
  return api("/api/forks", { url }).then(() => { toast(`Building ${g ? g[2] + "/" + g[3] : url}`); refresh(true); }).catch(fail); };

function enginePop(e, m) {
  e.stopPropagation();
  const pin = m.settings?.fork || null;
  const pick = name => () => { closePop(); setModel(m, { fork: name }, name ? `${m.id} runs on ${name}` : `${m.id} picks its engine`); };
  const state = f => f.status === "working" ? (f.progress != null ? `${Math.round(f.progress * 100)}%` : f.step)
    : f.status === "error" ? "failed" : f.ready ? f.commit : "not built";
  const log = h("pre", { hidden: true });
  const flags = h("input", { value: (m.settings?.args || []).join(" "), placeholder: "Flags", spellcheck: "false",
    onkeydown: ev => { if (ev.key === "Enter") flags.blur(); },
    onchange: () => { const v = flags.value.trim(); setModel(m, { args: v ? v.split(/\s+/) : null }, v ? "Flags saved" : "Flags cleared"); } });
  openPop(e.currentTarget,
    h("button", { cls: "it", onclick: pick(null) }, h("span", { cls: "check" }, pin ? "" : "✓"), h("span", { cls: "lbl" }, "Auto"),
      h("span", { cls: "val" }, !pin && m.fork ? m.fork : "")),
    ...S.forks.map((f, i) => h("div", { cls: "it" },
      h("span", { cls: "check" }, pin === f.name ? "✓" : ""),
      h("button", { cls: "lbl", style: "text-align:left", title: f.url, onclick: pick(f.name) }, f.name),
      h("button", { cls: "val", onclick: async () => { log.hidden = !log.hidden; log.textContent = (await api(`/api/forks/${enc(f.name)}/log`)).log; log.scrollTop = 1e9; } }, state(f)),
      f.status !== "working" && h("button", { cls: "ic", title: f.ready ? "Update" : "Build", onclick: () => api(`/api/forks/${enc(f.name)}/build`, {}).then(() => { closePop(); toast(`Building ${f.name}`); refresh(true); }).catch(fail) }, "↻"),
      i > 0 && h("button", { cls: "ic", title: "Remove", onclick: async () => {
        const { undo: token } = await api(`/api/forks/${enc(f.name)}`, undefined, "DELETE").catch(e => (fail(e), {}));
        if (!token) return; closePop();
        const undo = () => api("/api/restore", { token }); did(undo); toast(`Removed ${f.name}`, undo); refresh(true);
      } }, "×"))),
    log, h("hr"), h("input", { placeholder: "Add engine from git URL", spellcheck: "false",
      onkeydown: ev => { if (ev.key === "Enter" && GIT.test(ev.target.value.trim())) { closePop(); addFork(ev.target.value.trim()); } } }), flags);
}

$("#endpoint").onclick = e => {
  const url = S.api, base = url.replace(/\/v1$/, "");
  const copy = t => () => { navigator.clipboard.writeText(t); toast("Copied"); };
  navigator.clipboard.writeText(url); toast("Copied");
  const cc = `$env:ANTHROPIC_BASE_URL="${base}"; $env:ANTHROPIC_AUTH_TOKEN="local"; $env:ANTHROPIC_MODEL="${current() || "model"}"; claude`;
  openPop(e.currentTarget,
    h("div", { cls: "k" }, "Open WebUI · VS Code · any OpenAI client"), h("pre", { onclick: copy(url) }, url),
    h("div", { cls: "k" }, "Claude Code"), h("pre", { onclick: copy(cc) }, cc));
  const pop = $("#pop"); pop.style.top = (e.currentTarget.getBoundingClientRect().top - pop.offsetHeight - 4) + "px";
};

// ---------------------------------------------------------------- search: library + Hugging Face
let st, hubSeq = 0;
$("#q").addEventListener("input", () => { renderLib(); clearTimeout(st); st = setTimeout(search, 350); });
$("#q").addEventListener("keydown", e => {
  if (e.key === "Enter") { const first = $("#lib .row .name") || $("#hub .row .name"); first?.click(); }
});

async function search() {
  const text = $("#q").value.trim(), hub = $("#hub"), seq = ++hubSeq;
  if (text.length < 2) return hub.replaceChildren();
  const git = text.match(/^(?:https?:\/\/)?(?:www\.)?(github\.com|gitlab\.com|codeberg\.org)\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  if (git) {
    const url = `https://${git[1]}/${git[2]}/${git[3]}`;
    return hub.replaceChildren(h("div", { cls: "section" }, "Engine"), h("div", { cls: "row" },
      h("div", { cls: "top" }, h("span", { cls: "name", onclick: () => addFork(url).then(() => { $("#q").value = ""; hub.replaceChildren(); }) },
        `Add ${git[2]}/${git[3]}`))));
  }
  hub.replaceChildren(h("div", { cls: "section" }, "Hugging Face"), h("div", { cls: "row" }, h("div", { cls: "fit" }, h("div", { cls: "bar busy" }))));
  const repos = await api(`/api/hf/search?q=${enc(text)}`).catch(e => (fail(e), []));
  if (seq !== hubSeq) return;
  hub.replaceChildren(h("div", { cls: "section" }, "Hugging Face"),
    ...repos.map(r => repoRow(r)), !repos.length && h("div", { cls: "row" }, h("span", { cls: "val" }, "Nothing")));
}

function repoRow(r) {
  const [owner, name] = r.repo.split("/");
  const body = h("div", {});
  const row = h("div", { cls: "row" },
    h("div", { cls: "top" }, h("span", { cls: "name", title: r.repo, onclick: () => toggleRepo(r.repo, body) }, h("span", { cls: "owner" }, owner + "/"), name),
      h("span", { cls: "val" }, count(r.downloads) + " ↓")), body);
  return row;
}

async function toggleRepo(repo, body) {
  if (body.childElementCount) return body.replaceChildren();
  body.replaceChildren(h("div", { cls: "fit" }, h("div", { cls: "bar busy" })));
  // the file list and one model header load side by side; the list shows first, the fit fills in after
  const inspect = api(`/api/hf/inspect?repo=${enc(repo)}`).catch(() => false);
  const groups = await api(`/api/hf/files?repo=${enc(repo)}`).catch(e => (fail(e), null));
  if (!groups) return body.replaceChildren();
  const models = groups.filter(g => !g.projector && !g.drafter), proj = groups.filter(g => g.projector);
  if (!models.length) return body.replaceChildren(h("div", { cls: "val" }, "No GGUF models"));
  repoGroups[repo] = groups;
  showRepo(repo, body, models, proj, null);
  const info = await inspect;
  if (body.isConnected && body.childElementCount) showRepo(repo, body, models, proj, info);
}
const repoGroups = {};
function showRepo(repo, body, models, proj, info) {
  const prefix = commonPrefix(models.map(g => g.name));
  const pl = info?.plan, base = pl ? pl.fixed - models[0].size : 0, train = info?.shape.n_ctx_train || 4096;
  const autoCtx = fixed => { for (const c of [32768, 24576, 16384, 12288, 8192, 4096]) if (c <= train && fixed + pl.per_token * c <= cap()) return c; return Math.min(4096, train); };
  // best: the biggest quant that still holds 16k of context on the GPU
  const best = pl && [...models].reverse().find(g => base + g.size + pl.per_token * Math.min(16384, train) <= cap());
  const local = new Set(MODELS.map(m => m.id));
  const quant = g => {
    const fixed = base + g.size, have = local.has(g.name);
    return h("div", { cls: "row", style: "padding-left:16px" },
      h("div", { cls: "top" },
        g === best && h("span", { cls: "dot", title: "Best fit" }),
        h("span", { cls: "name", title: g.name, onclick: () => have ? choose(MODELS.find(m => m.id === g.name)) : download(repo, g, info) },
          shown(g.name.slice(prefix.length) || g.name)),
        badges({ moe: info?.shape?.moe, vision: proj.length, mtp: MTP.test(g.name), draft: pickDraft(repoGroups[repo]), id: g.name, ocr: proj.length && /ocr/i.test(repo + g.name) }),
        h("span", { cls: "badge" + (have ? " have" : "") }, have ? "Downloaded" : size(g.size))),
      !g.projector && pl && fitBar({ fixed, per: pl.per_token, ctx: autoCtx(fixed) }));
  };
  const engine = info === null ? h("div", { cls: "fit" }, h("div", { cls: "bar busy" }))
    : !info ? h("div", { cls: "val", style: "padding:0 8px" }, "Couldn't read the model header")
    : info.fork ? null
    : info.pending_fork ? h("div", { cls: "val", style: "padding:0 8px" }, info.pending_fork.status === "working"
        ? `Runs on ${info.pending_fork.name}, building` + (info.pending_fork.progress != null ? ` ${Math.round(info.pending_fork.progress * 100)}%` : "")
        : `Runs on ${info.pending_fork.name} once it's built`)
    : info.suggest_fork ? h("div", { cls: "val", style: "padding:0 8px" }, `Runs on ${info.suggest_fork.url.replace(/^https:\/\/github\.com\//, "")}, built on download`)
    : h("div", { cls: "val", style: "padding:0 8px;color:var(--warm)" }, info.fork_reason);
  // vision comes with the model: its projector downloads alongside (see download)
  body.replaceChildren(...[engine, ...models.map(quant)].filter(Boolean));
}
const commonPrefix = names => {
  if (names.length < 2) return names[0]?.replace(/[^-_.]*$/, "") || "";
  let p = names[0]; for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1);
  return p.replace(/[^-_.]*$/, "");
};
// the projector to fetch with a model: Q8_0 sees as well as F16 at half the size
const pickProj = groups => { const p = (groups || []).filter(g => g.projector); return p.find(g => /q8/i.test(g.name)) || p.sort((a, b) => a.size - b.size)[0]; };
async function download(repo, g, info) {
  const pr = !g.projector && !g.drafter && pickProj(repoGroups[repo]);
  const dr = !g.projector && !g.drafter && pickDraft(repoGroups[repo]);
  const ok = await api(`/api/hf/download?repo=${enc(repo)}&name=${enc(g.name)}`, {}).then(() => true, e => (fail(e), false));
  if (!ok) return;
  for (const x of [pr, dr]) if (x) api(`/api/hf/download?repo=${enc(repo)}&name=${enc(x.name)}`, {}).catch(fail);
  toast(`Downloading ${g.projector ? "vision" : g.name}` + (pr || dr ? " with " + [pr && "vision", dr && "its drafter"].filter(Boolean).join(" and ") : "") + (info?.suggest_fork ? ` and building ${info.suggest_fork.name}` : ""));
  if (!g.projector && !sel) sel = localStorage.sel = g.name;
  refresh(true);
}

refresh(true);
