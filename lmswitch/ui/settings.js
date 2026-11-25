// Model settings: each row is its value. Drag the row to change it (Shift finer), wheel over it,
// right-click for the default, double-click to type. Choices and switches change on click.
const samp = (m, k, d) => m.shape?.sampling?.[k] ?? d;
const fixed2 = v => (+v).toFixed(2), int = v => String(Math.round(v));
const SET = [
  { k: "temperature", g: "Answers", label: "Temperature", words: "temp creativity randomness", min: 0, max: 2, step: .05, def: m => samp(m, "temp", .8), fmt: fixed2 },
  { k: "top_p", g: "Answers", label: "Top P", words: "nucleus sampling", min: 0, max: 1, step: .01, def: m => samp(m, "top_p", .95), fmt: fixed2 },
  { k: "top_k", g: "Answers", label: "Top K", words: "sampling", min: 0, max: 200, step: 1, def: m => samp(m, "top_k", 40), fmt: v => v ? int(v) : "off" },
  { k: "min_p", g: "Answers", label: "Min P", words: "sampling", min: 0, max: 1, step: .01, def: m => samp(m, "min_p", .05), fmt: fixed2 },
  { k: "repeat_penalty", g: "Answers", label: "Repeat penalty", words: "repetition", min: 1, max: 2, step: .01, def: m => samp(m, "penalty_repeat", 1), fmt: fixed2 },
  { k: "presence_penalty", g: "Answers", label: "Presence penalty", words: "repetition topics", min: 0, max: 2, step: .05, def: () => 0, fmt: fixed2 },
  { k: "max_tokens", g: "Answers", label: "Max length", words: "max tokens limit n_predict response length", log: true, min: 16, max: 131072, step: 1, start: 4096, def: () => null, fmt: v => v == null ? "∞" : kctx(v) },
  { k: "seed", g: "Answers", label: "Seed", words: "random deterministic", min: 0, max: 99999, step: 1, start: 42, def: () => null, fmt: v => v == null ? "random" : int(v) },
  { k: "thinking", g: "Answers", label: "Thinking", words: "reasoning think enable_thinking", choices: [null, true, false], fmt: v => v == null ? "auto" : v ? "on" : "off", only: m => m.shape?.kind === "chat" },
  { k: "thinking_budget", g: "Answers", label: "Thinking budget", words: "reasoning budget tokens", log: true, min: 64, max: 65536, step: 1, start: 2048, def: () => null, fmt: v => v == null ? "∞" : kctx(v), only: m => m.shape?.kind === "chat" },
  { k: "system", g: "Answers", label: "System prompt", words: "instructions persona", text: true, fmt: v => v || "none" },
  { k: "ngl", g: "Speed and memory", label: "GPU layers", words: "ngl offload n-gpu-layers vram", min: 0, max: m => m.shape?.n_layer || 99, step: 1, start: m => Math.min(m.plan?.ngl ?? 0, m.shape?.n_layer || 0), def: () => null,
    fmt: (v, m) => v == null ? (m.plan?.mode === "gpu" || m.plan?.mode === "moe" ? "all" : String(m.plan?.ngl ?? "auto")) : int(v) },
  { k: "kv", g: "Speed and memory", label: "KV cache", words: "cache type ctk ctv quantize kv memory", choices: [null, "q8_0", "q4_0"], fmt: v => v || "f16" },
  { k: "fa", g: "Speed and memory", label: "Flash attention", words: "fa flash-attn", choices: [null, "on", "off"], fmt: v => v || "auto" },
  { k: "batch", g: "Speed and memory", label: "Batch", words: "batch size prompt processing", log: true, min: 32, max: 8192, step: 1, start: 2048, def: () => null, fmt: v => v == null ? "2048" : int(v) },
  { k: "threads", g: "Speed and memory", label: "CPU threads", words: "threads cores -t", min: 1, max: () => navigator.hardwareConcurrency || 16, step: 1, start: () => Math.max(1, (navigator.hardwareConcurrency || 8) / 2), def: () => null, fmt: v => v == null ? "auto" : int(v) },
  { k: "mtp", g: "Speed and memory", label: "Draft with MTP", words: "speculative decoding multi-token prediction draft", choices: [null, false], fmt: v => v === false ? "off" : "on", only: m => m.shape?.mtp },
  { k: "args", g: "Speed and memory", label: "Flags", words: "arguments command line cli extra llama-server", text: true, fmt: v => (v || []).join(" ") || "none" },
];
const ANSWERS_KINDS = new Set(["chat"]);
const settingsFor = m => SET.filter(d => (d.g !== "Answers" || ANSWERS_KINDS.has(m.shape?.kind)) && (!d.only || d.only(m)));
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

function setRow(m, d) {
  const s = m.settings || {}, has = s[d.k] !== undefined;
  let v = has ? s[d.k] : d.def ? d.def(m) : null;
  const value = h("span", { cls: "val" + (has ? " mine" : "") }, d.fmt(v, m));
  const row = h("div", { cls: "set", "data-k": d.k }, h("span", { cls: "lbl" }, d.label), value);
  const save = nv => {
    if (nv === (s[d.k] ?? null) && has === (nv != null)) return;
    setModel(m, { [d.k]: nv }, nv == null ? `${d.label} ${d.fmt(d.def ? d.def(m) : null, m)}` : `${d.label} ${d.fmt(nv, m)}`);
  };
  row.addEventListener("contextmenu", e => { e.preventDefault(); if (has) save(null); });

  if (d.choices) {
    row.classList.add("click");
    row.onclick = () => { const i = d.choices.indexOf(has ? s[d.k] : null); save(d.choices[(i + 1) % d.choices.length]); };
    return row;
  }
  if (d.text) {
    row.classList.add("click");
    row.onclick = () => {
      if (row.querySelector("textarea")) return;
      busy++;
      const ta = h("textarea", { rows: d.k === "system" ? 4 : 1, spellcheck: d.k === "system" ? "true" : "false" });
      ta.value = d.k === "args" ? (s.args || []).join(" ") : s[d.k] || "";
      row.append(ta); ta.focus();
      const done = ok => {
        if (!ta.isConnected) return;
        busy--; ta.remove();
        if (!ok) return;
        const t = ta.value.trim();
        save(d.k === "args" ? (t ? t.split(/\s+/) : null) : t || null);
      };
      ta.onkeydown = e => {
        if (e.key === "Escape") { e.stopPropagation(); done(false); }
        if (e.key === "Enter" && (d.k === "args" || e.ctrlKey)) { e.preventDefault(); done(true); }
      };
      ta.onblur = () => done(true);
    };
    return row;
  }

  // numbers
  const min = val(d.min, m), max = val(d.max, m);
  const clamp = x => Math.max(min, Math.min(max, Math.round(x / d.step) * d.step));
  const show = x => { v = x; value.textContent = d.fmt(x, m); value.classList.add("mine"); };
  const from = () => v ?? val(d.start, m) ?? min;
  row.classList.add("num");
  row.addEventListener("pointerdown", e => {
    if (e.button !== 0 || value.isContentEditable) return;
    e.preventDefault(); busy++;
    const x0 = e.clientX, v0 = from(), w = row.offsetWidth;
    let moved = false;
    const move = ev => {
      if (!ev.buttons) return up();
      const dx = (ev.clientX - x0) * (ev.shiftKey ? .2 : 1);
      if (Math.abs(ev.clientX - x0) > 2) moved = true;
      if (!moved) return;
      show(clamp(d.log ? Math.max(v0, 1) * 2 ** (dx / 40) : v0 + dx / w * (max - min)));
    };
    const up = () => {
      removeEventListener("pointermove", move); removeEventListener("pointerup", up); busy--;
      if (moved) save(v);
    };
    addEventListener("pointermove", move); addEventListener("pointerup", up);
  });
  let wt;
  row.addEventListener("wheel", e => {
    if (wheelOwner !== row) return;
    e.preventDefault();
    if (!wt) busy++;
    const dir = -Math.sign(e.deltaY), x = from();
    show(clamp(d.log ? x * 2 ** (dir / (e.shiftKey ? 8 : 2)) : x + dir * (e.shiftKey ? d.step : Math.max(d.step, (max - min) / 40))));
    clearTimeout(wt); wt = setTimeout(() => { wt = 0; busy--; save(v); }, 600);
  }, { passive: false });
  row.addEventListener("dblclick", () => {
    value.contentEditable = "true"; value.focus(); busy++;
    document.getSelection().selectAllChildren(value);
    const done = ok => {
      value.contentEditable = "false"; busy--; value.onblur = value.onkeydown = null;
      const t = value.textContent.trim().toLowerCase();
      const n = t.endsWith("k") ? parseFloat(t) * 1024 : parseFloat(t);
      if (ok && t === "") save(null);
      else if (ok && isFinite(n)) save(clamp(n));
      else value.textContent = d.fmt(v, m);
    };
    value.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); done(true); } if (e.key === "Escape") { e.stopPropagation(); done(false); } };
    value.onblur = () => done(true);
  });
  return row;
}
