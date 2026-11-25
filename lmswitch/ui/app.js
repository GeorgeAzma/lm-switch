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
  t.replaceChildren(h("span", {}, msg), undo && h("button", { onclick: () => { runUndo(undo); t.classList.remove("on"); } }, "Undo"));
  t.classList.add("on"); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove("on"), undo ? 6000 : 2500);
}
const fail = e => toast(e.message || String(e));
function did(undo) { undos.push(undo); if (undos.length > 50) undos.shift(); }
async function runUndo(fn) { const i = undos.lastIndexOf(fn); if (i >= 0) undos.splice(i, 1); try { await fn(); refresh(true); } catch (e) { fail(e); } }
addEventListener("keydown", e => {
  const typing = e.target.closest("input, textarea, [contenteditable=true]");
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("#q").focus(); $("#q").select(); }
  else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !typing && undos.length) { e.preventDefault(); runUndo(undos[undos.length - 1]); }
  else if (e.key === "Escape") { if (!$("#pop").hidden) closePop(); else if (e.target === $("#q")) { $("#q").value = ""; search(); } }
});

// ---------------------------------------------------------------- state
let S = { hardware: null, runner: {}, forks: [], downloads: [] }, MODELS = [], sig = "", busy = 0;
let sel = localStorage.sel || "";
// the model you talk to: the one you picked, else the loaded one, else the first
const current = () => MODELS.some(m => m.id === sel) ? sel : S.runner.current?.model || MODELS[0]?.id || "";
const cap = () => S.hardware?.gpus.length ? S.hardware.vram_free : S.hardware?.ram.free || 1;

async function refresh(force) {
  try { S = await api("/api/state"); } catch { $("#endpoint").textContent = "lm-switch is not running"; return; }
  const s = JSON.stringify([S.downloads.map(d => d.status), S.forks.map(f => [f.status, f.ready, f.step]),
    S.runner.current?.model, S.runner.loading, S.runner.error, Math.round(S.hardware.vram_free / 2 ** 28)]);
  if (force || s !== sig) { sig = s; MODELS = await api("/api/models").catch(() => (sig = "", MODELS)); }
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
  if (performance.now() - wheelAt > 300) wheelOwner = e.target.closest(".bar, .ctx");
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
  const key = JSON.stringify([MODELS, S.downloads, S.runner, S.forks, sel, filter, Math.round(cap() / 2 ** 26)]);
  if (key === libKey) return;
  libKey = key;
  const rows = [];
  for (const d of S.downloads.filter(d => d.status === "downloading" || d.status === "error")) {
    const name = d.paths[0].split("/").pop().replace(/(-0+1-of-\d+)?\.gguf$/i, "");
    if (filter && !matches(name, filter)) continue;
    rows.push(h("div", { cls: "row" },
      h("div", { cls: "top" }, h("span", { cls: "name" }, name),
        h("span", { cls: "val" }, d.error ? "failed" : `${(d.done / GB).toFixed(1)} / ${size(d.total)}`)),
      d.error && h("div", { cls: "err" }, d.error),
      h("div", { cls: "fit" }, h("div", { cls: "bar" }, h("i", { cls: "p", style: `width:${100 * d.done / (d.total || 1)}%` }))),
      h("button", { cls: "x", title: "Cancel", onclick: () => api(`/api/downloads?id=${enc(d.id)}`, undefined, "DELETE").then(() => refresh()).catch(fail) }, "×")));
  }
  for (const m of MODELS) if (!filter || matches(m.id, filter)) rows.push(modelRow(m));
  lib.replaceChildren(...rows);
  if (!MODELS.length && !S.downloads.length && !filter && document.activeElement === document.body) $("#q").focus();
  $("#send").disabled = !current() && !streaming;
}

function modelRow(m) {
  const r = S.runner, s = m.settings || {}, p = m.plan;
  const loaded = r.current?.model === m.id, loading = r.loading === m.id;
  const failed = !loading && !loaded && r.error?.startsWith(m.id + ":") && r.error.slice(m.id.length + 1).trim();
  const fork = S.forks.find(f => f.name === m.fork);
  const building = !m.fork && S.forks.find(f => f.status === "working");
  const eng = m.fork ? h("span", { cls: "eng", onclick: e => enginePop(e, m) }, m.fork)
    : building ? h("span", { cls: "eng", onclick: e => enginePop(e, m) }, `building ${building.name}` + (building.progress != null ? ` ${Math.round(building.progress * 100)}%` : ""))
    : h("span", { cls: "eng bad", title: m.fork_reason, onclick: e => enginePop(e, m) }, "no engine");
  const row = h("div", { cls: "row" + (current() === m.id ? " on" : ""), style: "cursor:pointer",
    onclick: e => e.target.closest(".bar, .ctx, .eng, .x, .err, pre") || choose(m) },
    h("div", { cls: "top" },
      h("span", { cls: "name", title: m.shape ? `${m.shape.arch} · ${size(m.shape.total_bytes)}` : null, }, m.id),
      eng),
    m.error ? h("div", { cls: "err" }, m.error) : p && fitBar({
      fixed: p.fixed, per: p.per_token, ctx: p.ctx, auto: !s.ctx, max: m.shape.n_ctx_train, loading,
      onSet: n => setModel(m, { ctx: n }, n ? `Context ${kctx(n)}` : "Context auto"),
    }),
    failed && h("div", { cls: "err", onclick: async ev => {
      const el = ev.currentTarget; if (el.nextSibling?.tagName === "PRE") return el.nextSibling.remove();
      el.after(h("pre", {}, (await api("/api/server-log")).log)); busy++; setTimeout(() => busy--, 15000);
    } }, failed.split("\n")[0]),
    h("button", { cls: "x", title: "Delete", onclick: () => del(m) }, "×"));
  if (loaded) row.querySelector(".name").prepend(h("span", { cls: "dot", style: "display:inline-block;margin-right:8px;vertical-align:middle", title: "Loaded" }));
  return row;
}

function choose(m) {
  sel = localStorage.sel = m.id;
  if (m.fork && S.runner.current?.model !== m.id && S.runner.loading !== m.id) api("/api/load", { model: m.id }).catch(fail);
  renderLib(); $("#input").focus();
}

async function setModel(m, patch, msg) {
  const prev = {}; for (const k in patch) prev[k] = m.settings?.[k] ?? null;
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
    log, h("hr"), flags);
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
      h("div", { cls: "top" }, h("span", { cls: "name", onclick: () => api("/api/forks", { url }).then(() => {
        $("#q").value = ""; hub.replaceChildren(); toast(`Building ${git[2]}/${git[3]}`); refresh(true);
      }).catch(fail) }, `Add ${git[2]}/${git[3]}`))));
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
  const groups = await api(`/api/hf/files?repo=${enc(repo)}`).catch(e => (fail(e), null));
  if (!groups) return body.replaceChildren();
  const models = groups.filter(g => !g.projector), proj = groups.filter(g => g.projector);
  if (!models.length) return body.replaceChildren(h("div", { cls: "val" }, "No GGUF models"));
  // one header tells us the architecture; quants differ only in size
  const info = await api(`/api/hf/inspect?repo=${enc(repo)}&name=${enc(models[0].name)}`).catch(() => null);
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
          g.name.slice(prefix.length) || g.name),
        h("span", { cls: "val" }, have ? "on disk" : size(g.size))),
      !g.projector && pl && fitBar({ fixed, per: pl.per_token, ctx: autoCtx(fixed) }));
  };
  const engine = !info ? h("div", { cls: "val", style: "padding:0 8px" }, "Couldn't read the model header")
    : info.fork ? null
    : info.pending_fork ? h("div", { cls: "val", style: "padding:0 8px" }, info.pending_fork.status === "working"
        ? `Runs on ${info.pending_fork.name}, building` + (info.pending_fork.progress != null ? ` ${Math.round(info.pending_fork.progress * 100)}%` : "")
        : `Runs on ${info.pending_fork.name} once it's built`)
    : info.suggest_fork ? h("div", { cls: "val", style: "padding:0 8px" }, `Runs on ${info.suggest_fork.url.replace(/^https:\/\/github\.com\//, "")}, built on download`)
    : h("div", { cls: "val", style: "padding:0 8px;color:var(--warm)" }, info.fork_reason);
  body.replaceChildren(engine, ...models.map(quant), ...proj.map(g => h("div", { cls: "row", style: "padding-left:16px" },
    h("div", { cls: "top" }, h("span", { cls: "name", onclick: () => download(repo, g) }, "Vision · " + (g.name.slice(commonPrefix([prefix, g.name]).length) || g.name)),
      h("span", { cls: "val" }, size(g.size))))));
}
const commonPrefix = names => {
  if (names.length < 2) return names[0]?.replace(/[^-_.]*$/, "") || "";
  let p = names[0]; for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1);
  return p.replace(/[^-_.]*$/, "");
};
async function download(repo, g, info) {
  await api(`/api/hf/download?repo=${enc(repo)}&name=${enc(g.name)}`, {}).catch(fail);
  toast(info?.suggest_fork ? `Downloading ${g.name} and building ${info.suggest_fork.name}` : `Downloading ${g.name}`);
  if (!g.projector && !sel) sel = localStorage.sel = g.name;
  refresh(true);
}

// ---------------------------------------------------------------- chat
let chat = JSON.parse(localStorage.chat || "[]"), streaming = null;
const save = () => { localStorage.chat = JSON.stringify(chat); $("#new-chat").hidden = !chat.length; };

function md(src) {
  const esc = s => s.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const inline = s => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  const out = [];
  src.split(/(```[^\n]*\n[\s\S]*?(?:```|$))/).forEach(part => {
    if (part.startsWith("```")) return out.push(`<pre><code>${esc(part.replace(/^```[^\n]*\n/, "").replace(/```$/, ""))}</code></pre>`);
    for (const block of part.split(/\n{2,}/)) {
      const b = block.trim(); if (!b) continue;
      const hd = b.match(/^(#{1,4})\s+(.*)$/);
      if (hd && !b.includes("\n")) { out.push(`<h3>${inline(hd[2])}</h3>`); continue; }
      const lines = b.split("\n");
      if (lines.every(l => /^\s*([-*]|\d+\.)\s+/.test(l))) {
        const tag = /^\s*\d/.test(lines[0]) ? "ol" : "ul";
        out.push(`<${tag}>${lines.map(l => `<li>${inline(l.replace(/^\s*([-*]|\d+\.)\s+/, ""))}</li>`).join("")}</${tag}>`);
      } else out.push(`<p>${lines.map(inline).join("<br>")}</p>`);
    }
  });
  return out.join("");
}

function msgEl(m) {
  if (m.role === "user") return h("div", { cls: "msg user" }, m.content);
  const el = h("div", { cls: "msg bot" });
  paint(el, m);
  return el;
}
function paint(el, m) {
  const kids = [];
  if (m.reasoning) {
    const d = h("details", { cls: "think" }, h("summary", {}, m.thinkMs ? `Thought for ${Math.max(1, Math.round(m.thinkMs / 1000))}s` : "Thinking…"), h("div", {}, m.reasoning));
    if (el.querySelector("details")?.open) d.open = true;
    kids.push(d);
  }
  const body = h("div", {}); body.innerHTML = md(m.content || ""); kids.push(body);
  if (m.error) kids.push(h("div", { cls: "err" }, m.error));
  if (m.pending && !m.content) kids.push(h("span", { cls: "caret" }));
  if (m.meta) kids.push(h("div", { cls: "meta" }, m.meta));
  el.replaceChildren(...kids);
}
function renderChat() { $("#msgs").replaceChildren(...chat.map(msgEl)); save(); scrollEnd(); }
const scrollEnd = () => { const m = $("#msgs"); m.scrollTop = m.scrollHeight; };

$("#new-chat").onclick = () => {
  const prev = chat; chat = []; renderChat();
  const undo = () => { chat = prev; renderChat(); }; did(undo); toast("New chat", undo);
};
const input = $("#input");
input.oninput = () => { input.style.height = "auto"; input.style.height = input.scrollHeight + "px"; };
input.onkeydown = e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#composer").requestSubmit(); } };

$("#composer").onsubmit = async e => {
  e.preventDefault();
  if (streaming) return streaming.abort();
  const text = input.value.trim();
  const model = current();
  if (!text || !model) return;
  input.value = ""; input.oninput();
  chat.push({ role: "user", content: text });
  const m = { role: "assistant", content: "", pending: true };
  chat.push(m); renderChat();
  const el = $("#msgs").lastChild;
  streaming = new AbortController();
  $("#send").classList.add("stop"); $("#send").innerHTML = '<svg viewBox="0 0 16 16"><rect x="4" y="4" width="8" height="8" rx="1.5"/></svg>';
  let t0 = performance.now(), tFirst = 0, n = 0;
  try {
    const r = await fetch("/v1/chat/completions", { method: "POST", signal: streaming.signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, stream: true, messages: chat.slice(0, -1).map(({ role, content }) => ({ role, content })) }) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error?.message || j.error || r.statusText); }
    const rd = r.body.getReader(), dec = new TextDecoder();
    let buf = "", frame = 0;
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n"); buf = lines.pop();
      for (const l of lines) {
        if (!l.startsWith("data: ") || l === "data: [DONE]") continue;
        const d = JSON.parse(l.slice(6)).choices?.[0]?.delta || {};
        if (!tFirst && (d.content || d.reasoning_content)) tFirst = performance.now();
        if (d.reasoning_content) { m.reasoning = (m.reasoning || "") + d.reasoning_content; n++; }
        if (d.content) { if (m.reasoning && !m.thinkMs) m.thinkMs = performance.now() - tFirst; m.content += d.content; n++; }
      }
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { const near = $("#msgs").scrollHeight - $("#msgs").scrollTop - $("#msgs").clientHeight < 80; paint(el, m); if (near) scrollEnd(); });
    }
    if (m.reasoning && !m.thinkMs) m.thinkMs = performance.now() - tFirst;
    if (tFirst) m.meta = `${(n / ((performance.now() - tFirst) / 1000)).toFixed(1)} tok/s`;
  } catch (err) {
    if (err.name !== "AbortError") m.error = err.message;
  }
  m.pending = false; streaming = null; paint(el, m); save();
  $("#send").classList.remove("stop"); $("#send").innerHTML = '<svg viewBox="0 0 16 16"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5"/></svg>';
  refresh(true);
};

renderChat();
refresh(true);
