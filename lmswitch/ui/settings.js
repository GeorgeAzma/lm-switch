// Model settings: each row is its value, with a slider under it over the whole range (the dot is the default).
// Drag the row (Shift finer, no snapping), wheel over it, double-click to type, right-click for the default.
// Choices change on click; long lists also scrub by drag or wheel.
const samp = (m, k, d) => m.shape?.sampling?.[k] ?? d;
const fixed2 = v => (+v).toFixed(2), int = v => String(Math.round(v));
const onoff = v => v ? "on" : "off";
const isMoe = m => m.shape?.moe, nLayer = m => m.shape?.n_layer || 99;
const cores = () => navigator.hardwareConcurrency || 16;
const KVT = ["f32", "bf16", "f16", "q8_0", "q5_1", "q5_0", "q4_1", "q4_0", "iq4_nl"];
const KVB = { f32: 4, f16: 2, bf16: 2, q8_0: 34 / 32, q5_1: 24 / 32, q5_0: 22 / 32, q4_1: 20 / 32, q4_0: 18 / 32, iq4_nl: 18 / 32 };
// what one half of the cache costs at this context, so the choice shows its price
const kvBytes = (m, half, t, ctx) => (m.shape?.[half] || 0) * KVB[t] / 2 * (ctx ?? m.plan?.ctx ?? 0);
const kOf = m => m.settings?.kv || "f16";
const p2 = x => 2 ** Math.round(Math.log2(x));     // snap to powers of two

const SET = [
  { k: "system", g: "Answers", label: "System prompt", words: "instructions persona prompt", text: true, fmt: v => v || "none" },
  { k: "temperature", g: "Answers", label: "Temperature", words: "temp creativity randomness", min: 0, max: 2, step: .05, def: m => samp(m, "temp", .8), fmt: fixed2 },
  { k: "top_p", g: "Answers", label: "Top P", words: "nucleus sampling", min: 0, max: 1, step: .01, def: m => samp(m, "top_p", .95), fmt: v => v >= 1 ? "off" : fixed2(v) },
  { k: "top_k", g: "Answers", label: "Top K", words: "sampling", log: true, min: 1, max: 200, step: 1, zero: "off", def: m => samp(m, "top_k", 40), fmt: v => v ? int(v) : "off" },
  { k: "min_p", g: "Answers", label: "Min P", words: "sampling", min: 0, max: .5, step: .01, def: m => samp(m, "min_p", .05), fmt: v => v ? fixed2(v) : "off" },
  { k: "repeat_penalty", g: "Answers", label: "Repeat penalty", words: "repetition", min: 1, max: 1.5, step: .01, def: m => samp(m, "penalty_repeat", 1), fmt: v => v > 1 ? fixed2(v) : "off" },
  { k: "presence_penalty", g: "Answers", label: "Presence penalty", words: "repetition topics", min: 0, max: 2, step: .05, def: () => 0, fmt: v => v ? fixed2(v) : "off" },
  { k: "max_tokens", g: "Answers", label: "Max length", words: "max tokens limit n_predict response length", log: true, min: 256, max: m => m.plan?.ctx || 32768, step: 1, snap: p2, top: "∞", def: () => null, fmt: v => v == null ? "∞" : kctx(v) },
  { k: "thinking", g: "Answers", label: "Thinking", words: "reasoning think enable_thinking", choices: [null, true, false], fmt: v => v == null ? "auto" : onoff(v), only: m => m.shape?.kind === "chat" },
  { k: "thinking_budget", g: "Answers", label: "Thinking budget", words: "reasoning budget tokens", log: true, min: 128, max: 32768, step: 1, snap: p2, top: "∞", def: () => null, fmt: v => v == null ? "∞" : kctx(v), only: m => m.shape?.kind === "chat" && m.settings?.thinking !== false },
  { k: "seed", g: "Answers", label: "Seed", words: "random deterministic", seed: true, fmt: v => v == null ? "random" : int(v) },

  { k: "ctx", g: "Memory", label: "Context", words: "context length n_ctx tokens -c", log: true, min: 512, max: m => m.shape?.n_ctx_train || 32768, step: 256, snap: x => x < 4096 ? p2(x) : Math.round(x / 4096) * 4096,
    def: m => m.plan?.auto_ctx, fmt: v => kctx(v),
    cost: (v, m) => kvBytes(m, "k_per_token", kOf(m), v) + kvBytes(m, "v_per_token", m.settings?.kv_v || kOf(m), v) },
  { k: "kv", g: "Memory", label: "K cache", words: "kv cache type ctk cache-type-k quantize q8_0 q4_0 q5_1", list: KVT, def: () => "f16", fmt: v => v || "f16", cost: (v, m) => kvBytes(m, "k_per_token", v || "f16") },
  { k: "kv_v", g: "Memory", label: "V cache", words: "kv cache type ctv cache-type-v quantize q8_0 q4_0 q5_1", list: KVT, def: kOf, fmt: (v, m) => v || kOf(m), cost: (v, m) => kvBytes(m, "v_per_token", v || kOf(m)), only: m => m.shape?.v_per_token },
  { k: "kv_gpu", g: "Memory", label: "Cache on GPU", words: "kv offload nkvo no-kv-offload vram", choices: [null, false], fmt: v => onoff(v !== false) },
  { k: "ngl", g: "Memory", label: "GPU layers", words: "ngl offload n-gpu-layers vram", min: 0, max: nLayer, step: 1,
    def: m => m.plan?.mode === "gpu" || m.plan?.mode === "moe" ? nLayer(m) : m.plan?.ngl ?? 0, fmt: (v, m) => v >= nLayer(m) ? "all" : int(v) },
  { k: "n_cpu_moe", g: "Memory", label: "Experts on CPU", words: "moe n-cpu-moe cpu-moe experts layers offload", min: 0, max: nLayer, step: 1,
    def: m => m.plan?.n_cpu_moe || 0, fmt: (v, m) => v ? `${int(v)} of ${nLayer(m)} layers` : "none", only: isMoe },
  { k: "mmap", g: "Memory", label: "Memory-map file", words: "mmap no-mmap load mode", choices: [null, false], fmt: v => onoff(v !== false) },
  { k: "mlock", g: "Memory", label: "Keep in RAM", words: "mlock keep model in memory swap", choices: [null, true], fmt: v => onoff(v === true) },

  { k: "fa", g: "Speed", label: "Flash attention", words: "fa flash-attn", choices: [null, "on", "off"], fmt: (v, m) => !v && (m.settings?.kv_v || kOf(m)).startsWith("q") ? "on" : v || "auto" },
  { k: "batch", g: "Speed", label: "Batch", words: "evaluation batch size n_batch -b prompt processing", log: true, min: 64, max: 8192, step: 1, snap: p2, def: m => embedB(m) || 2048, fmt: int },
  { k: "ubatch", g: "Speed", label: "Physical batch", words: "micro batch ubatch n_ubatch -ub", log: true, min: 32, max: m => m.settings?.batch || embedB(m) || 2048, step: 1, snap: p2, def: m => embedB(m) || 512, fmt: int },
  { k: "threads", g: "Speed", label: "CPU threads", words: "threads cores -t", min: 1, max: cores, step: 1, def: () => Math.max(1, cores() / 2), fmt: int },
  { k: "mtp", g: "Speed", label: "Draft with MTP", words: "speculative decoding multi-token prediction draft", choices: [null, false], fmt: v => onoff(v !== false), only: m => m.shape?.mtp },
  { k: "args", g: "Speed", label: "Flags", words: "arguments command line cli extra llama-server", text: true, fmt: v => (v || []).join(" ") || "none" },
];
const embedB = m => ["embed", "rerank"].includes(m.shape?.kind) ? Math.min(m.plan?.ctx || 8192, 8192) : 0;
const settingsFor = m => SET.filter(d => (d.g !== "Answers" || m.shape?.kind === "chat") && (!d.only || d.only(m)));
const val = (d, m) => typeof d === "function" ? d(m) : d;

function setRows(m, filter) {
  const list = settingsFor(m).filter(d => !filter || matches(`${d.label} ${d.words || ""} ${d.k}`, filter));
  const out = [];
  let g = "";
  for (const d of list) {
    if (!filter && d.g !== g) { g = d.g; out.push(h("div", { cls: "section" }, g)); }
    out.push(setRow(m, d));
  }
  return out;
}

const SYSTEM = SET[0];
function setRow(m, d) {
  const s = m.settings || {}, has = s[d.k] !== undefined;
  const def = d.def ? d.def(m) : null;
  let v = has ? s[d.k] : def;
  const value = h("span", { cls: "val" + (has ? " mine" : "") }, d.fmt(v, m));
  // what a memory setting costs, next to it, so the choice shows its price
  const cost = d.cost && h("span", { cls: "cost" });
  const price = x => { if (cost) { const b = d.cost(x ?? def, m); cost.textContent = b ? size(b) : ""; } };
  price(v);
  const row = h("div", { cls: "set", "data-k": d.k }, h("span", { cls: "lbl" }, d.label), cost, value);
  const save = nv => {
    if (has ? nv === s[d.k] : nv == null) return;
    setModel(m, { [d.k]: nv }, `${d.label} ${d.fmt(nv ?? def, m)}`);
  };
  row.addEventListener("contextmenu", e => { e.preventDefault(); if (has) save(null); });

  if (d.choices) {
    row.classList.add("click");
    row.onclick = () => { const i = d.choices.indexOf(has ? s[d.k] : null); save(d.choices[(i + 1) % d.choices.length]); };
    return row;
  }
  if (d.text) return textRow(row, d, s, save);
  if (d.seed) {
    // random until you want a repeatable answer; the number is a double-click away
    row.classList.add("click");
    row.onclick = () => save(has ? null : Math.floor(Math.random() * 1e5));
    row.addEventListener("dblclick", () => typeIn(value, v, t => save(t === "" ? null : Math.max(0, Math.round(+t) || 0)), () => d.fmt(v, m)));
    return row;
  }

  // a track over the whole range: t in [0, 1] is the position, values are snapped to sensible stops
  const list = d.list;
  const min = list ? 0 : val(d.min, m), max = list ? list.length - 1 : Math.max(val(d.min, m) + d.step, val(d.max, m));
  const toT = x => {
    if (list) return Math.max(0, list.indexOf(x ?? def)) / max;
    if (x == null) return d.top ? 1 : 0;
    if (d.zero && !x) return 0;
    const r = d.log ? Math.log(x / min) / Math.log(max / min) : (x - min) / (max - min);
    return d.zero ? (r * (1 - .06) + .06) : Math.max(0, Math.min(1, r));
  };
  const fromT = (t, fine) => {
    t = Math.max(0, Math.min(1, t));
    if (list) return list[Math.round(t * max)];
    if (d.top && t > .985) return null;
    if (d.zero) { if (t < .03) return 0; t = (t - .06) / (1 - .06); if (t < 0) t = 0; }
    let x = d.log ? min * (max / min) ** t : min + t * (max - min);
    if (d.snap && !fine) x = d.snap(x);
    x = Math.round(x / d.step) * d.step;
    x = +Math.max(min, Math.min(max, x)).toFixed(4);
    // a detent at the default, so it is easy to come back to
    if (!fine && def != null && Math.abs(toT(def) - t) < .025) x = def;
    return x;
  };
  row.classList.add("num");
  const track = h("i", { cls: "fill" }), mark = h("i", { cls: "mark" }), knob = h("i", { cls: "knob" });
  row.append(h("i", { cls: "track" }, track, mark, knob));
  const paint = () => {
    track.style.width = knob.style.left = (toT(v) * 100).toFixed(2) + "%";
    mark.style.left = (toT(def) * 100).toFixed(2) + "%";
    mark.hidden = def == null && !d.top;
  };
  paint();
  const show = x => { v = x; value.textContent = d.fmt(x ?? def, m); value.classList.toggle("mine", keep(x) != null); paint(); price(x); };
  // landing on the default is the default again, not a copy of it
  const keep = x => x == null || def == null ? x : list ? (x === def ? null : x) : Math.abs(x - def) < d.step / 2 ? null : x;

  row.addEventListener("pointerdown", e => {
    if (e.button !== 0 || value.isContentEditable) return;
    e.preventDefault(); busy++; row.classList.add("drag");
    const x0 = e.clientX, t0 = toT(v), w = row.offsetWidth;
    let moved = false;
    const move = ev => {
      if (!ev.buttons) return up();
      if (Math.abs(ev.clientX - x0) > 3) moved = true;
      if (moved) show(fromT(t0 + (ev.clientX - x0) / w * (ev.shiftKey ? .2 : 1), ev.shiftKey));
    };
    const up = () => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); busy--; row.classList.remove("drag");
      if (moved) save(keep(v));
      else if (list) save(keep(list[(list.indexOf(v ?? def) + 1) % list.length]));
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  });
  let wt;
  row.addEventListener("wheel", e => {
    if (wheelOwner !== row) return;
    e.preventDefault();
    if (!wt) busy++;
    const dir = -Math.sign(e.deltaY), t = toT(v);
    let x;
    if (list) x = list[Math.max(0, Math.min(max, list.indexOf(v ?? def) + dir))];
    else {
      // step to the next value that differs, so snapping never swallows a turn
      for (let k = 1; k < 200; k++) { x = fromT(t + dir * k * (e.shiftKey ? .005 : .025), e.shiftKey); if (x !== v) break; }
    }
    show(x);
    clearTimeout(wt); wt = setTimeout(() => { wt = 0; busy--; save(keep(v)); }, 600);
  }, { passive: false });
  if (!list) row.addEventListener("dblclick", () => typeIn(value, v, t => {
    if (t === "") return save(null);
    if (/^(∞|inf|off|none|all)$/.test(t)) return save(t === "all" ? max : d.top ? null : d.zero ? 0 : null);
    const n = t.endsWith("k") ? parseFloat(t) * 1024 : parseFloat(t);
    if (isFinite(n)) save(keep(Math.max(d.zero ? 0 : min, Math.min(max, n))));
    else value.textContent = d.fmt(v, m);
  }, () => d.fmt(v, m)));
  return row;
}

// typing in place, on the value itself
function typeIn(value, v, done, text) {
  value.contentEditable = "true"; value.focus(); busy++;
  document.getSelection().selectAllChildren(value);
  const end = ok => {
    value.contentEditable = "false"; busy--; value.onblur = value.onkeydown = null;
    const t = value.textContent.trim().toLowerCase();
    if (ok) done(t); else value.textContent = text();
  };
  value.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); end(true); } if (e.key === "Escape") { e.stopPropagation(); end(false); } };
  value.onblur = () => end(true);
}

function textRow(row, d, s, save) {
  row.classList.add("click");
  row.onclick = e => {
    if (row.querySelector("textarea") || e.target.tagName === "TEXTAREA") return;
    busy++;
    const ta = h("textarea", { rows: d.k === "system" ? 4 : 1, spellcheck: d.k === "system" ? "true" : "false" });
    ta.value = d.k === "args" ? (s.args || []).join(" ") : s[d.k] || "";
    row.append(ta); ta.focus();
    const grow = () => { ta.style.height = "auto"; ta.style.height = ta.scrollHeight + "px"; };
    ta.oninput = grow; grow();
    const done = ok => {
      if (!ta.isConnected || ta._done) return;
      ta._done = true;
      busy--; ta.remove();
      if (!ok) return;
      const t = ta.value.trim();
      const nv = d.k === "args" ? (t ? t.split(/\s+/) : null) : t || null;
      if (JSON.stringify(nv) !== JSON.stringify(s[d.k] ?? null)) save(nv);
    };
    ta.onkeydown = e => {
      if (e.key === "Escape") { e.stopPropagation(); done(false); }
      if (e.key === "Enter" && (d.k === "args" || !e.shiftKey)) { e.preventDefault(); done(true); }
    };
    ta.onblur = () => done(true);
  };
  return row;
}
