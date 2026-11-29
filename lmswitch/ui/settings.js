// Model settings, grouped by what you want: how it answers, and how it runs. Each group shows what most people
// reach for (and anything you changed); the rest is under More, and everything is found by Ctrl+K.
// A slider is a pill that fills with light up to its value: drag it (Shift finer, no snapping), wheel over it,
// double-click to type, right-click for the default (the dot). Choices are chips; text opens in place.
const samp = (m, k, d) => m.shape?.sampling?.[k] ?? d;
const fixed2 = v => (+v).toFixed(2), int = v => String(Math.round(v));
const onoff = v => v ? "on" : "off";
const isMoe = m => m.shape?.moe, nLayer = m => m.shape?.n_layer || 99;
const cores = () => navigator.hardwareConcurrency || 16;
const KVT = ["f32", "bf16", "f16", "q8_0", "q5_1", "q5_0", "q4_1", "q4_0", "iq4_nl"];
const KVB = { f32: 4, f16: 2, bf16: 2, q8_0: 34 / 32, q5_1: 24 / 32, q5_0: 22 / 32, q4_1: 20 / 32, q4_0: 18 / 32, iq4_nl: 18 / 32, pq2_0m: 36 / 128 };
// the standard types, then any smaller ones the model's engine adds (PrismML: pq2_0m, 2-bit)
const kvt = m => KVT.concat((m.kv_types || []).filter(t => KVB[t] && !KVT.includes(t)));
// what one half of the cache costs at this context, so the choice shows its price
const kvBytes = (m, half, t, ctx) => (m.shape?.[half] || 0) * KVB[t] / 2 * (ctx ?? m.plan?.ctx ?? 0);
const kOf = m => m.settings?.kv || m.plan?.kv || "f16";
const p2 = x => 2 ** Math.round(Math.log2(x));     // snap to powers of two

const SET = [
  // pictures (stable-diffusion.cpp): defaults are the family's own recipe
  { k: "width", core: true, g: "Pictures", label: "Width", words: "size resolution -W pixels", log: true, min: 256, max: 2048, step: 64, def: m => m.shape?.defaults?.width, fmt: int },
  { k: "height", core: true, g: "Pictures", label: "Height", words: "size resolution -H pixels", log: true, min: 256, max: 2048, step: 64, def: m => m.shape?.defaults?.height, fmt: int },
  { k: "steps", tip: "More steps add detail and take longer", core: true, g: "Pictures", label: "Steps", words: "sampling steps sample_steps iterations", log: true, min: 1, max: 100, step: 1, def: m => m.shape?.defaults?.steps, fmt: int },
  { k: "cfg", tip: "Higher keeps closer to the prompt", core: true, g: "Pictures", label: "Guidance", words: "cfg scale cfg-scale classifier free guidance", min: 0, max: 12, step: .5, def: m => m.shape?.defaults?.cfg, fmt: v => (+v).toFixed(1) },
  { k: "system", core: true, g: "Answers", label: "System prompt", words: "instructions persona prompt", text: true, fmt: v => v || "none" },
  { k: "temperature", tip: "Higher gives more varied answers, lower more predictable ones", core: true, g: "Answers", label: "Temperature", words: "temp creativity randomness", min: 0, max: 2, step: .05, def: m => samp(m, "temp", .8), fmt: fixed2 },
  { k: "top_p", tip: "Picks only from the likeliest words that add up to this share", g: "Answers", label: "Top P", words: "nucleus sampling", min: 0, max: 1, step: .01, def: m => samp(m, "top_p", .95), fmt: v => v >= 1 ? "off" : fixed2(v) },
  { k: "top_k", tip: "Picks only from this many likeliest words", g: "Answers", label: "Top K", words: "sampling", log: true, min: 1, max: 200, step: 1, zero: "off", def: m => samp(m, "top_k", 40), fmt: v => v ? int(v) : "off" },
  { k: "min_p", tip: "Drops words far less likely than the best one", g: "Answers", label: "Min P", words: "sampling", min: 0, max: .5, step: .01, def: m => samp(m, "min_p", .05), fmt: v => v ? fixed2(v) : "off" },
  { k: "repeat_penalty", tip: "Discourages repeating the same words", g: "Answers", label: "Repeat penalty", words: "repetition", min: 1, max: 1.5, step: .01, def: m => samp(m, "penalty_repeat", 1), fmt: v => v > 1 ? fixed2(v) : "off" },
  { k: "presence_penalty", tip: "Nudges it toward new topics", g: "Answers", label: "Presence penalty", words: "repetition topics", min: 0, max: 2, step: .05, def: () => 0, fmt: v => v ? fixed2(v) : "off" },
  { k: "max_tokens", tip: "The longest answer, in tokens", core: true, g: "Answers", label: "Max length", words: "max tokens limit n_predict response length", log: true, min: 256, max: m => m.plan?.ctx || 32768, step: 1, snap: p2, top: "∞", def: () => null, fmt: v => v == null ? "∞" : kctx(v) },
  { k: "thinking", tip: "Auto follows the model's own template", core: true, g: "Answers", label: "Thinking", words: "reasoning think enable_thinking", choices: [null, true, false], fmt: v => v == null ? "auto" : onoff(v), only: m => m.shape?.kind === "chat" },
  { k: "thinking_budget", tip: "How long it may think before answering", g: "Answers", label: "Thinking budget", words: "reasoning budget tokens", log: true, min: 128, max: 32768, step: 1, snap: p2, top: "∞", def: () => null, fmt: v => v == null ? "∞" : kctx(v), only: m => m.shape?.kind === "chat" && m.settings?.thinking !== false },
  { k: "seed", tip: "The same seed gives the same answer to the same prompt", g: "Answers", label: "Seed", words: "random deterministic", seed: true, fmt: v => v == null ? "random" : int(v) },

  { k: "ctx", tip: "How much of the conversation it can see at once", core: true, g: "Speed and memory", label: "Context", words: "context length n_ctx tokens -c", log: true, min: 512, max: m => m.shape?.n_ctx_train || 32768, step: 256, snap: x => x < 4096 ? p2(x) : Math.round(x / 4096) * 4096,
    def: m => m.plan?.auto_ctx, fmt: v => kctx(v),
    cost: (v, m) => kvBytes(m, "k_per_token", kOf(m), v) + kvBytes(m, "v_per_token", m.settings?.kv_v || kOf(m), v) },
  { k: "kv", tip: "Smaller fits more context. Keys lose more from it than values do", core: true, g: "Speed and memory", label: "K cache", words: "kv cache type k cache ctk cache-type-k quantize q8_0 q4_0 q5_1 keys", list: kvt, def: kOf, fmt: (v, m) => v || kOf(m), cost: (v, m) => kvBytes(m, "k_per_token", v || kOf(m)) },
  { k: "kv_v", tip: "Values take small types well, so V can go smaller than K", core: true, g: "Speed and memory", label: "V cache", words: "kv cache type ctv cache-type-v quantize q8_0 q4_0 q5_1", list: kvt, def: kOf, fmt: (v, m) => v || kOf(m), cost: (v, m) => kvBytes(m, "v_per_token", v || kOf(m)), only: m => m.shape?.v_per_token },
  { k: "kv_gpu", tip: "Off frees VRAM and answers slower", g: "Speed and memory", label: "Cache on GPU", words: "kv offload nkvo no-kv-offload vram", choices: [null, false], fmt: v => onoff(v !== false) },
  { k: "ngl", tip: "Layers left off the GPU run on the CPU, slower", core: m => m.plan?.mode === "partial" || m.plan?.mode === "cpu", g: "Speed and memory", label: "GPU layers", words: "ngl offload n-gpu-layers vram", min: 0, max: nLayer, step: 1,
    def: m => m.plan?.mode === "gpu" || m.plan?.mode === "moe" ? nLayer(m) : m.plan?.ngl ?? 0, fmt: (v, m) => v >= nLayer(m) ? "all" : int(v) },
  { k: "n_cpu_moe", tip: "Expert weights of this many layers live in RAM", core: m => m.plan?.mode === "moe", g: "Speed and memory", label: "Experts on CPU", words: "moe n-cpu-moe cpu-moe experts layers offload", min: 0, max: nLayer, step: 1,
    def: m => m.plan?.n_cpu_moe || 0, fmt: (v, m) => v ? `${int(v)} of ${nLayer(m)} layers` : "none", only: isMoe },
  { k: "mmap", tip: "Off reads the whole file into RAM when loading", g: "Speed and memory", label: "Memory-map file", words: "mmap no-mmap load mode", choices: [null, false], fmt: v => onoff(v !== false) },
  { k: "mlock", tip: "Keeps the system from swapping the model out", g: "Speed and memory", label: "Keep in RAM", words: "mlock keep model in memory swap", choices: [true, null], fmt: v => onoff(v === true) },

  { k: "fa", tip: "Faster and lighter on memory where the GPU supports it", g: "Speed and memory", label: "Flash attention", words: "fa flash-attn", choices: [null, "on", "off"], fmt: v => v || "auto" },
  { k: "batch", tip: "How many prompt tokens are handed over at once; the GPU takes them a physical batch at a time", g: "Speed and memory", label: "Batch", words: "evaluation batch size n_batch -b prompt processing", log: true, min: 64, max: 8192, step: 1, snap: p2, def: m => embedB(m) || 2048, fmt: int },
  { k: "ubatch", tip: "How many prompt tokens the GPU reads at once; bigger reads long prompts faster and takes more VRAM", cost: (v, m) => ubCost(m) * (v ?? (embedB(m) || 512)), g: "Speed and memory", label: "Physical batch", words: "micro batch ubatch n_ubatch -ub", log: true, min: 32, max: m => m.settings?.batch || embedB(m) || 2048, step: 1, snap: p2, def: m => embedB(m) || 512, fmt: int },
  { k: "vision", tip: "When needed loads it with the first picture and frees it after five quiet minutes", core: true, g: "Speed and memory", label: "Vision", words: "mmproj projector image picture multimodal see eyes",
    choices: [null, "auto", false], fmt: v => v == null ? "on" : v === "auto" ? "when needed" : "off", cost: (v, m) => v == null ? m.projector_bytes : 0, only: m => m.projector },
  { k: "vision_q", tip: "Q4_0 is about half the size and sees a little less sharply", g: "Speed and memory", label: "Vision precision", words: "mmproj projector quantize q4_0 q4 smaller vision size",
    choices: [null, "q4_0"], fmt: (v, m) => v ? (m.vision_q_state === "making" ? "making Q4_0" : m.vision_q_state ? "Q4_0 failed" : "Q4_0") : (m.projector_type || "original"),
    cost: (v, m) => v ? m.projector_q4 : m.projector_bytes, only: m => m.projector && m.settings?.vision !== false && ["Q8_0", "F16", "BF16", "F32"].includes(m.projector_type) },
  { k: "get_vision", core: true, g: "Speed and memory", label: "Vision", words: "mmproj projector image picture multimodal see eyes download", get: true, fmt: () => "",
    only: m => !m.projector && m.repo && pickProj(repoGroups[m.repo]) },
  { k: "threads", tip: "Threads for the parts that run on the CPU", g: "Speed and memory", label: "CPU threads", words: "threads cores -t", min: 1, max: cores, step: 1, def: () => Math.max(1, cores() / 2), fmt: int },
  { k: "draft", tip: "A small model guesses the next words and this one checks them. Auto uses it when the whole model fits on the GPU", g: "Speed and memory", label: "Drafter", words: "speculative decoding dspark dflash draft model -md", choices: [null, true, false], fmt: v => v == null ? "auto" : onoff(v), cost: (v, m) => v === true || v == null && m.plan?.mode === "gpu" ? m.drafter_bytes : 0, only: m => m.drafter },
  { k: "mtp", tip: "Guesses ahead with the model's own draft head. Auto uses it when the whole model fits on the GPU", g: "Speed and memory", label: "Draft with MTP", words: "speculative decoding multi-token prediction draft", choices: [null, true, false], fmt: v => v == null ? "auto" : onoff(v), only: m => m.shape?.mtp && !m.drafter },
  { k: "mtp_n_max", tip: "Most words guessed ahead at once. Longer pays when most guesses are kept", g: "Speed and memory", label: "Draft length", words: "MTP dspark drafter speculative decoding draft tokens n-max spec-draft-n-max",
    min: 1, max: 8, step: 1, def: () => 3, fmt: int, core: m => m.plan?.mtp_enabled || m.plan?.draft_enabled,
    only: m => (m.shape?.mtp || m.drafter) && m.settings?.mtp !== false && m.settings?.draft !== false },
  { k: "args", tip: "Extra llama-server arguments", g: "Speed and memory", label: "Flags", words: "arguments command line cli extra llama-server", text: true, fmt: v => (v || []).join(" ") || "none" },
];
// the compute buffer grows with the physical batch: logits for every token in it, plus activations
const ubCost = m => ((["embed", "rerank"].includes(m.shape?.kind) ? 30 : 56) * (m.shape?.n_embd || 4096) + 2 * (m.plan?.ctx || 4096))
  * (m.shape?.mtp && m.settings?.mtp !== false ? 1.8 : 1);
const embedB = m => ["embed", "rerank"].includes(m.shape?.kind) ? Math.min(m.plan?.ctx || 8192, 8192) : 0;
const settingsFor = m => m.shape?.kind === "diffusion"     // a picture's seed is one of its settings
  ? SET.filter(d => d.g === "Pictures" || d.k === "seed" || d.k === "args").map(d => d.k === "seed" ? { ...d, g: "Pictures", core: true } : d)
  : SET.filter(d => d.g !== "Pictures" && (d.g !== "Answers" || m.shape?.kind === "chat") && (!d.only || d.only(m)));
const val = (d, m) => typeof d === "function" ? d(m) : d;

const moreOpen = JSON.parse(localStorage.setMore || "{}");
function setRows(m, filter) {
  if (m.repo && !m.projector && !(m.repo in repoGroups)) {     // does its repo offer vision?
    repoGroups[m.repo] = null;
    api(`/api/hf/files?repo=${enc(m.repo)}`).then(g => { repoGroups[m.repo] = g; libKey = ""; renderLib(); }, () => {});
  }
  const list = settingsFor(m).filter(d => !filter || matches(`${d.label} ${d.words || ""} ${d.k}`, filter));
  if (filter) return list.map(d => setRow(m, d));
  const out = [];
  for (const g of [...new Set(list.map(d => d.g))]) {
    const ds = list.filter(d => d.g === g);
    const shown = d => val(d.core, m) || m.settings?.[d.k] !== undefined;
    const rest = ds.filter(d => !shown(d)), open = moreOpen[g];
    out.push(h("div", { cls: "section" }, g), ...ds.filter(d => open || shown(d)).map(d => setRow(m, d)));
    if (rest.length) out.push(h("button", { cls: "more", onclick: () => {
      moreOpen[g] = !open; localStorage.setMore = JSON.stringify(moreOpen); libKey = ""; renderLib();
    } }, open ? "Less" : "More"));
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
  const row = h("div", { cls: "set", "data-k": d.k, "data-tip": d.tip || null }, h("span", { cls: "lbl" }, d.label), cost, value);
  const save = nv => {
    const now = m.settings?.[d.k];                    // the live value: an earlier change may not be redrawn yet
    if (now !== undefined ? nv === now : nv == null) return;
    setModel(m, { [d.k]: nv }, `${d.label} ${d.fmt(nv ?? def, m)}`);
  };
  row.addEventListener("contextmenu", e => { e.preventDefault(); if (has) save(null); });
  if (d.get) {           // vision the model's repo offers: one click fetches it, the pill fills as it comes
    const pr = pickProj(repoGroups[m.repo]), dl = S.downloads.find(x => x.repo === m.repo && x.paths[0] === pr.files[0] && x.status === "downloading");
    if (dl) return dlPill(dl, d.label);
    value.remove(); cost.remove?.();
    row.classList.add("seg");
    row.append(h("span", { cls: "opts" }, h("b", { onclick: () => download(m.repo, pr) }, `get ${size(pr.size)}`)));
    return row;
  }

  if (d.choices || d.seed) {
    // the options are chips: what you can pick is visible, one click picks it
    row.classList.add("seg");
    const cur = has ? s[d.k] : null, opts = d.seed ? [null, "fixed"] : d.choices;
    const shownOn = d.k === "fa" && !cur && (s.kv_v || kOf(m)).startsWith("q") ? "on" : cur;   // quantized V needs it
    value.remove();
    row.append(h("span", { cls: "opts" }, ...opts.map(c => {
      const on = d.seed ? (c === null) === !has : c === shownOn;
      const b = h("b", { cls: (on ? "on" : "") + (on && has ? " mine" : ""),
        onclick: () => save(d.seed ? (c === null ? null : has ? s.seed : Math.floor(Math.random() * 1e5)) : c) },
        d.seed && c ? (has ? int(s.seed) : "fixed") : d.fmt(c, m));
      // a fixed seed is typed with a double-click
      if (d.seed && c) b.ondblclick = () => typeIn(b, s.seed, t => save(t === "" ? null : Math.max(0, Math.round(+t) || 0)), () => has ? int(s.seed) : "fixed");
      return b;
    })));
    return row;
  }
  if (d.text) return textRow(row, d, s, save);

  // a track over the whole range: t in [0, 1] is the position, values are snapped to sensible stops
  const list = val(d.list, m);
  const min = list ? 0 : val(d.min, m), max = list ? list.length - 1 : Math.max(val(d.min, m) + d.step, val(d.max, m));
  const toT = x => {
    if (list) return Math.max(0, list.indexOf(x ?? def)) / max;
    if (x == null) return d.top ? 1 : 0;
    if (d.zero && !x) return 0;
    const r = d.log ? Math.log(x / min) / Math.log(max / min) : (x - min) / (max - min);
    return d.zero ? (r * (1 - .06) + .06) : Math.max(0, Math.min(1, r));
  };
  const fromT = (t, fine, exact) => {
    t = Math.max(0, Math.min(1, t));
    if (list) return list[Math.round(t * max)];
    if (d.top && t > .985) return null;
    if (d.zero) { if (t < .03) return 0; t = (t - .06) / (1 - .06); if (t < 0) t = 0; }
    let x = d.log ? min * (max / min) ** t : min + t * (max - min);
    if (d.snap && !fine) x = d.snap(x);
    x = Math.round(x / d.step) * d.step;
    x = +Math.max(min, Math.min(max, x)).toFixed(4);
    // a detent at the default, so it is easy to come back to
    if (!fine && !exact && def != null && Math.abs(toT(def) - t) < .025) x = def;    // dragging only: steps stay even
    return x;
  };
  row.classList.add("num");
  if (heldKey === d.k) row.classList.add("held");
  // the light is a dark-ink copy of the row, clipped to the value, so the text reads on both sides
  const lit = h("i", { cls: "lit" }, ...[...row.children].map(c => c.cloneNode(true))), mark = h("i", { cls: "mark" });
  row.append(lit, mark);
  const paint = () => {
    const t = toT(v);
    lit.style.clipPath = t > 0 ? `inset(0 ${(100 - t * 100).toFixed(2)}% 0 0 round 10px)` : "inset(0 100% 0 0)";
    mark.style.left = `clamp(8px, ${(toT(def) * 100).toFixed(2)}%, calc(100% - 8px))`;
    mark.hidden = def == null && !d.top;
  };
  paint();
  const text = (cls, t, mine) => row.querySelectorAll("." + cls).forEach(e => { e.textContent = t; if (mine != null) e.classList.toggle("mine", mine); });
  const show = x => { v = x; text("val", d.fmt(x ?? def, m), keep(x) != null); paint(); if (cost) text("cost", d.cost(x ?? def, m) ? size(d.cost(x ?? def, m)) : ""); };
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
      // a click takes hold of it: the wheel and the arrow keys move this one until you click elsewhere
      if (!moved) hold(d.k);
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  });
  let wt;
  const step = (dir, fine) => {
    if (!wt) busy++;
    const t = toT(v);
    let x;
    if (list) x = list[Math.max(0, Math.min(max, list.indexOf(v ?? def) + dir))];
    else {
      // step to the next value that differs, so snapping never swallows a turn
      for (let k = 1; k < 200; k++) { x = fromT(t + dir * k * (fine ? .005 : .025), fine, true); if (x !== (v ?? def)) break; }
    }
    show(x);
    clearTimeout(wt); wt = setTimeout(() => { wt = 0; busy--; save(keep(v)); }, 600);
  };
  row._step = step;
  row.addEventListener("wheel", e => {
    if (wheelOwner !== row || heldKey !== d.k) return;    // otherwise the wheel scrolls
    e.preventDefault(); step(-Math.sign(e.deltaY), e.shiftKey);
  }, { passive: false });
  if (!list) row.addEventListener("dblclick", () => typeIn(value, v, t => {
    row.classList.remove("typing");
    if (t === "") return save(null);
    if (/^(∞|inf|off|none|all)$/.test(t)) return save(t === "all" ? max : d.top ? null : d.zero ? 0 : null);
    const n = t.endsWith("k") ? parseFloat(t) * 1024 : parseFloat(t);
    if (isFinite(n)) save(keep(Math.max(d.zero ? 0 : min, Math.min(max, n))));
    else value.textContent = d.fmt(v, m);
  }, () => (row.classList.remove("typing"), d.fmt(v, m))) || row.classList.add("typing"));
  return row;
}

let heldKey = "";
function hold(k) {
  heldKey = k;
  document.querySelectorAll(".set.num").forEach(r => r.classList.toggle("held", r.dataset.k === k));
}
addEventListener("pointerdown", e => { if (heldKey && e.target.closest(".set.num")?.dataset.k !== heldKey) hold(""); }, true);
addEventListener("keydown", e => {
  if (!heldKey || e.target.closest?.("input, textarea, [contenteditable=true]")) return;
  const r = document.querySelector(`.set.num.held[data-k="${heldKey}"]`);
  if (!r) return;
  const dir = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
  if (dir) { e.preventDefault(); r._step(dir, e.shiftKey); }
  if (e.key === "Escape") { e.stopImmediatePropagation(); hold(""); }
}, true);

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
    busy++; row.classList.add("open");
    const ta = h("textarea", { rows: d.k === "system" ? 4 : 1, spellcheck: d.k === "system" ? "true" : "false" });
    ta.value = d.k === "args" ? (s.args || []).join(" ") : s[d.k] || "";
    row.append(ta); ta.focus();
    const grow = () => { ta.style.height = "auto"; ta.style.height = ta.scrollHeight + "px"; };
    ta.oninput = grow; grow();
    const done = ok => {
      if (!ta.isConnected || ta._done) return;
      ta._done = true;
      busy--; ta.remove(); row.classList.remove("open");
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
