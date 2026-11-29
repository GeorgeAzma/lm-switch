// The conversation is a tree: editing a prompt or retrying an answer adds a sibling version,
// and ‹ n/m › steps between them. Kept in IndexedDB, since attachments are big.
const db = (() => {
  let p;
  const open = () => p ||= new Promise((res, rej) => {
    const r = indexedDB.open("lm-switch", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const tx = async (mode, f) => { const d = await open(); return new Promise((res, rej) => {
    const t = d.transaction("kv", mode), q = f(t.objectStore("kv"));
    t.oncomplete = () => res(q?.result); t.onerror = () => rej(t.error); }); };
  return { get: k => tx("readonly", s => s.get(k)), set: (k, v) => tx("readwrite", s => s.put(v, k)) };
})();

const fresh = () => ({ n: { r: { id: "r", kids: [], at: 0 } } });
let T = fresh(), streaming = null, pending = [];
const uid = () => Math.random().toString(36).slice(2, 10);
function add(parent, node) {
  Object.assign(node, { id: uid(), kids: [], at: 0 });
  T.n[node.id] = node; parent.kids.push(node.id); parent.at = parent.kids.length - 1;
  return node;
}
function path() { const out = []; let n = T.n.r; while (n.kids.length) { n = T.n[n.kids[n.at]]; out.push(n); } return out; }
const parentOf = node => Object.values(T.n).find(p => p.kids.includes(node.id));
let saveT;
const save = () => { $("#new-chat").hidden = !T.n.r.kids.length; clearTimeout(saveT); saveT = setTimeout(() => db.set("chat", T).catch(() => {}), 300); };

// ---------------------------------------------------------------- prompt recall (↑ / ↓ in the composer)
const recall = JSON.parse(localStorage.recall || "[]");
let recallAt = -1, draft = "";
function remember(text) {
  const i = recall.indexOf(text); if (i >= 0) recall.splice(i, 1);
  recall.push(text); if (recall.length > 200) recall.shift();
  localStorage.recall = JSON.stringify(recall); recallAt = -1;
}

// ---------------------------------------------------------------- markdown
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

// ---------------------------------------------------------------- messages
const modelCaps = () => MODELS.find(m => m.id === current())?.caps || [];
const tool = (name, title, onclick) => h("button", { cls: "tool", title, onclick }, icon(name));

function versions(node) {
  const p = parentOf(node); if (!p || p.kids.length < 2) return null;
  const go = d => () => { p.at = (p.at + d + p.kids.length) % p.kids.length; renderChat(); };
  return h("span", { cls: "versions" }, tool("left", "Previous version", go(-1)), `${p.at + 1}/${p.kids.length}`, tool("right", "Next version", go(1)));
}

function filesEl(files) {
  if (!files?.length) return null;
  return h("div", { cls: "files" }, files.flatMap(f => f.kind === "pdf" ? pdfEl(f) : f.kind === "image" ? h("img", { src: f.url, title: f.name })
    : f.kind === "audio" ? h("audio", { src: f.url, controls: true })
    : f.kind === "video" ? h("video", { src: f.url, controls: true })
    : h("span", { cls: "chip" }, f.name)));
}
// a PDF shows its first pages; the rest are counted
const pdfEl = f => [...(f.pages || []).slice(0, 4).map((u, i) => h("img", { src: u, title: `${f.name}, page ${i + 1}` })),
  f.pages?.length > 4 ? h("span", { cls: "chip" }, `+${f.pages.length - 4} pages`) : null];

function msgEl(node) {
  const el = h("div", { cls: "msg " + (node.role === "user" ? "user" : "bot") });
  el._node = node;
  paint(el, node);
  return el;
}
function paint(el, m) {
  const kids = [];
  if (m.role === "user") {
    kids.push(filesEl(m.files), m.content ? h("div", { cls: "bubble" }, m.content) : m.voice ? h("div", { cls: "bubble" }, icon("voice")) : null,
      h("div", { cls: "tools" }, versions(m), tool("edit", "Edit", () => editMsg(el, m)), tool("copy", "Copy", () => copyText(m.content))));
    return el.replaceChildren(...kids.filter(Boolean));
  }
  if (m.reasoning) {
    // the thought folds under one line with a chevron; while it thinks, that line is its latest thought.
    // Open or shut stays with the message, through every repaint.
    const last = !m.thinkMs && m.reasoning.trim().split("\n").pop().slice(-120);
    const d = h("details", { cls: "think", ontoggle: e => { m.thinkOpen = e.target.open; save(); } },
      h("summary", {}, icon("right"), h("span", {}, m.thinkMs ? `Thought for ${Math.max(1, Math.round(m.thinkMs / 1000))}s` : "Thinking"),
        last && !m.thinkOpen ? h("span", { cls: "now" }, last) : null),
      h("div", {}, m.reasoning));
    d.open = !!m.thinkOpen;
    kids.push(d);
  }
  const body = h("div", {}); body.innerHTML = md(m.content || ""); kids.push(body);
  if (m.audio) kids.push(h("audio", { src: m.audio, controls: true }));
  if (m.error) kids.push(h("div", { cls: "err" }, m.error));
  if (m.pending && !m.content && !m.reasoning) kids.push(h("span", { cls: "caret" }));
  if (!m.pending) {
    const meta = Array.isArray(m.meta) ? m.meta : m.meta ? [m.meta] : [];
    const pills = meta.map(p => h("span", { cls: "pill" }, p));
    kids.push(h("div", { cls: "tools" }, versions(m),
      tool("retry", "Retry", () => retry(m)), tool("copy", "Copy", () => copyText(m.content)),
      modelCaps().includes("speech") && m.content && tool("speak", "Read aloud", ev => speak(m, ev.currentTarget)),
      meta.length ? h("span", { cls: "meta", "data-tip": m.metaTip || null }, pills) : null));
  }
  el.replaceChildren(...kids);
}
function renderChat() { $("#msgs").replaceChildren(...[sysLine(), ...path().map(msgEl)].filter(Boolean)); save(); scrollEnd(); }
// what the model is told comes first in the conversation, edited in place like any message
function sysLine() {
  const m = MODELS.find(x => x.id === current());
  if (!m || m.shape?.kind !== "chat") return null;
  return h("div", { cls: "sysline" }, setRow(m, SYSTEM));
}
const scrollEnd = () => { const m = $("#msgs"); m.scrollTop = m.scrollHeight; };
const copyText = t => { navigator.clipboard.writeText(t || ""); toast("Copied"); };

// edit a prompt in place: Enter sends it as a new version, Escape leaves it as it was
function editMsg(el, m) {
  if (streaming) return;
  const ta = h("textarea", { cls: "bubble edit", rows: 1 });
  ta.value = m.content || "";
  // its pictures and recordings come along as chips: × drops one, the mic records another
  const files = [...(m.files || [])], chips = h("div", { cls: "chips echips" });
  const keep = e => e.preventDefault();                     // pressing a chip button keeps the edit open
  const drawChips = () => chips.replaceChildren(...files.map((f, i) => h("span", { cls: "chip", title: f.name },
    f.kind === "image" || f.pages?.length ? h("img", { src: f.url || f.pages[0] }) : null,
    f.kind === "audio" ? h("button", { title: "Play", onpointerdown: keep, onclick: () => new Audio(f.url).play() }, icon("speak")) : null,
    h("span", {}, f.name), h("button", { title: "Remove", onpointerdown: keep, onclick: () => { files.splice(i, 1); drawChips(); } }, icon("x")))),
    !modelCaps().includes("audio") ? null : h("button", { cls: "chip rec-btn" + (rec ? " rec" : ""), title: rec ? "Stop" : "Record", onpointerdown: keep,
      onclick: () => rec ? stopRec(false) : startRec(f => { files.push(f); drawChips(); }).then(drawChips) }, icon("mic")));
  drawChips();
  el.querySelector(".files")?.replaceWith(chips);
  if (!chips.isConnected) el.prepend(chips);
  const bubble = el.querySelector(".bubble");
  bubble ? bubble.replaceWith(ta) : chips.after(ta);
  const fit = () => { ta.style.height = "auto"; ta.style.height = ta.scrollHeight + "px"; };
  fit(); ta.oninput = fit; ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  ta.onkeydown = e => {
    if (e.key === "Escape") { e.stopPropagation(); paint(el, m); }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const text = ta.value.trim(); if (!text && !files.length) return;
      const same = files.length === (m.files || []).length && files.every((f, i) => f === m.files[i]);
      if (text === m.content && same) return paint(el, m);
      if (rec) stopRec(false);
      remember(text);
      const u = add(parentOf(m), { role: "user", content: text, files });
      generate(add(u, { role: "assistant", content: "", pending: true }));
    }
  };
  ta.onblur = () => { if (ta.isConnected && !rec) paint(el, m); };
}

function retry(m) {
  if (streaming) return;
  generate(add(parentOf(m), { role: "assistant", content: "", pending: true }));
}

$("#new-chat").onclick = () => {
  if (streaming) streaming.abort();
  const prev = T; T = fresh(); renderChat();
  const undo = () => { T = prev; renderChat(); }; did(undo); toast("New chat", undo);
};

// ---------------------------------------------------------------- what the model receives
function apiContent(m) {
  const files = m.files || [];
  if (!files.length) return m.content;
  const text = [m.content, ...files.filter(f => f.kind === "text").map(f => `${f.name}:\n\`\`\`\n${f.text}\n\`\`\``)].filter(Boolean).join("\n\n");
  const parts = files.flatMap(f => f.kind === "pdf" ? f.pages.map(url => ({ type: "image_url", image_url: { url } }))
    : f.kind === "image" ? { type: "image_url", image_url: { url: f.url } }
    : f.kind === "audio" ? { type: "input_audio", input_audio: { data: f.url, format: "wav" } }
    : f.kind === "video" ? { type: "input_video", input_video: { data: f.url } } : null).filter(Boolean);
  return text ? [...parts, { type: "text", text }] : parts;
}

async function generate(m) {
  const model = current();
  if (!model) return;
  renderChat();
  const el = $("#msgs").lastChild;
  const hist = path(); hist.pop();
  streaming = new AbortController(); sendIcon();
  let tFirst = 0, n = 0, tm = null;
  try {
    const ask = hist.at(-1), files = ask?.files || [];
    await Promise.all(files.map(f => f.ready));
    // an OCR model reads a PDF one page at a time: each page alone is what it was made for, and the context stays small
    const pdf = files.find(f => f.kind === "pdf");
    if (pdf && pdf.pages.length > 1 && MODELS.find(x => x.id === model)?.ocr) {
      for (let i = 0; i < pdf.pages.length; i++) {
        if (i) m.content += "\n\n---\n\n";
        tm = await stream({ ...ask, files: [{ kind: "image", url: pdf.pages[i] }] });
      }
    } else tm = await stream(...hist);
    if (m.reasoning && !m.thinkMs) m.thinkMs = performance.now() - tFirst;
    if (tm) [m.meta, m.metaTip] = stats(tm);
    else if (tFirst) m.meta = [`${Math.round(n / ((performance.now() - tFirst) / 1000))} tok/s`];
  } catch (err) {
    if (err.name !== "AbortError") m.error = err.message;
  }
  m.pending = false; streaming = null; paint(el, m); save(); sendIcon();
  refresh(true);

  async function stream(...msgs) {
    let tm = null;
    const r = await fetch("/v1/chat/completions", { method: "POST", signal: streaming.signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, stream: true, messages: msgs.map(x => ({ role: x.role, content: x.role === "user" ? apiContent(x) : x.content })) }) });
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
        const j = JSON.parse(l.slice(6)), d = j.choices?.[0]?.delta || {};
        if (j.timings) tm = j.timings;           // llama-server's own count: prompt read, cache hits, drafts
        if (!tFirst && (d.content || d.reasoning_content)) tFirst = performance.now();
        if (d.reasoning_content) { m.reasoning = (m.reasoning || "") + d.reasoning_content; n++; }
        if (d.content) { if (m.reasoning && !m.thinkMs) m.thinkMs = performance.now() - tFirst; m.content += d.content; n++; }
      }
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { const near = $("#msgs").scrollHeight - $("#msgs").scrollTop - $("#msgs").clientHeight < 80; paint(el, m); if (near) scrollEnd(); });
    }
    return tm;
  }
}

// quiet pills: how fast it answered, how fast it read the prompt, how much the drafter got right
const secs = ms => ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
const toks = n => n >= 1000 ? `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k` : String(n);
function stats(t) {
  const pills = [`${Math.round(t.predicted_per_second)} tok/s`];
  if (t.prompt_n) {
    pills.push(`${Math.round(t.prompt_per_second)} prompt tok/s`, `${toks(t.prompt_n)} evaluated`);
    if (t.cache_n) pills.push(`${toks(t.cache_n)} reused`);
  } else if (t.cache_n) pills.push(`${toks(t.cache_n)} reused`);
  if (t.draft_n) pills.push(`${Math.round(100 * t.draft_n_accepted / t.draft_n)}% drafted`);
  const tip = [t.prompt_n && `evaluating ${toks(t.prompt_n)} in ${secs(t.prompt_ms)}`, `writing ${secs(t.predicted_ms)}`].filter(Boolean).join(", ");
  return [pills, tip];
}

// ---------------------------------------------------------------- read aloud
async function speak(m, btn) {
  if (m.audio) return btn.closest(".msg").querySelector("audio")?.play();
  btn.disabled = true;
  try {
    const r = await fetch("/v1/audio/speech", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: current(), input: m.content, response_format: "wav" }) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error?.message || j.error || r.statusText); }
    m.audio = await blobUrl(await r.blob()); save();
    const el = btn.closest(".msg"); paint(el, m); el.querySelector("audio").play();
  } catch (e) { fail(e); btn.disabled = false; }
}
const blobUrl = b => new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(b); });

// ---------------------------------------------------------------- composer
const input = $("#input");
input.oninput = () => { input.style.height = "auto"; input.style.height = input.scrollHeight + "px"; };
input.onkeydown = e => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#composer").requestSubmit(); return; }
  // ↑ at the start walks back through what you sent before, ↓ walks forward to your draft
  const atStart = input.selectionStart === 0 && input.selectionEnd === 0, atEnd = input.selectionStart === input.value.length;
  if (e.key === "ArrowUp" && (atStart || !input.value || recallAt >= 0) && recall.length) {
    e.preventDefault();
    if (recallAt < 0) { draft = input.value; recallAt = recall.length; }
    recallAt = Math.max(0, recallAt - 1); input.value = recall[recallAt]; input.oninput();
  } else if (e.key === "ArrowDown" && recallAt >= 0 && atEnd) {
    e.preventDefault();
    recallAt++;
    if (recallAt >= recall.length) { recallAt = -1; input.value = draft; } else input.value = recall[recallAt];
    input.oninput();
  } else if (e.key.length === 1 || e.key === "Backspace") recallAt = -1;
};
function sendIcon() {
  const b = $("#send"); b.classList.toggle("stop", !!streaming); b.replaceChildren(icon(streaming ? "stop" : "send"));
  b.title = streaming ? "Stop" : "";
}

$("#composer").onsubmit = e => {
  e.preventDefault();
  if (streaming) return streaming.abort();
  if (rec) return stopRec(true);
  const text = input.value.trim();
  if ((!text && !pending.length) || !current()) return;
  if (text) remember(text);
  input.value = ""; input.oninput();
  const last = path().pop() || T.n.r;
  const u = add(last, { role: "user", content: text, files: pending });
  pending = []; renderChips();
  generate(add(u, { role: "assistant", content: "", pending: true }));
};

// ---------------------------------------------------------------- attachments: drop, paste, pick
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|html?|css|js|mjs|ts|tsx|jsx|py|rs|go|c|h|cc|cpp|hpp|java|kt|swift|rb|php|sh|ps1|bat|cmd|ya?ml|toml|ini|cfg|log|sql|tex|srt|vtt)$/i;
async function attach(fileList) {
  for (const f of fileList) {
    try {
      const t = f.type;
      if (t.startsWith("image/")) pending.push({ kind: "image", name: f.name, url: await blobUrl(f) });
      else if (t.startsWith("audio/")) pending.push({ kind: "audio", name: f.name, url: await toWav(f) });
      else if (t.startsWith("video/")) pending.push({ kind: "video", name: f.name, url: await blobUrl(f) });
      else if (t === "application/pdf" || /\.pdf$/i.test(f.name)) attachPdf(f);
      else if (t.startsWith("text/") || TEXT_EXT.test(f.name) || t === "application/json") pending.push({ kind: "text", name: f.name, text: await f.text() });
      else toast(`Can't read ${f.name}`);
    } catch (e) { fail(e); }
  }
  renderChips();
}
// a PDF becomes its pages as pictures; sending waits for them
function attachPdf(f) {
  const chip = { kind: "pdf", name: f.name, pages: [] };
  Object.defineProperty(chip, "ready", { value: fetch("/api/pdf", { method: "POST", body: f }).then(async r => {
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    chip.pages = j.pages; renderChips();
  }).catch(e => { fail(e); pending = pending.filter(x => x !== chip); renderChips(); }) });
  pending.push(chip);
}
function renderChips() {
  const caps = modelCaps(), wont = f => f.kind !== "text" && !caps.includes(f.kind === "pdf" ? "image" : f.kind);
  $("#chips").replaceChildren(...pending.map((f, i) => h("span", { cls: "chip" + (wont(f) ? " wont" : ""), title: wont(f) ? `This model can't take ${f.kind}` : f.name },
    f.kind === "image" || f.pages?.length ? h("img", { src: f.url || f.pages[0] }) : f.kind === "pdf" ? h("span", { cls: "bar busy" }) : null,
    h("span", {}, f.pages?.length > 1 ? `${f.name}, ${f.pages.length} pages` : f.name),
    h("button", { onclick: () => { pending.splice(i, 1); renderChips(); } }, icon("x")))));
  renderTools();
}
function renderTools() {
  const caps = modelCaps();
  $("#mic").hidden = !caps.includes("audio");
  $("#voice").hidden = !caps.includes("voice");
}
$("#attach").onclick = () => $("#file").click();
$("#file").onchange = e => { activeView() === "chat" ? attach(e.target.files) : viewDrop?.(e.target.files); e.target.value = ""; };
input.addEventListener("paste", e => { const fs = [...e.clipboardData.files]; if (fs.length) { e.preventDefault(); attach(fs); } });
const main = $("main");
main.addEventListener("dragover", e => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); main.classList.add("drop"); } });
main.addEventListener("dragleave", e => { if (!main.contains(e.relatedTarget)) main.classList.remove("drop"); });
main.addEventListener("drop", e => { e.preventDefault(); main.classList.remove("drop"); if (activeView() === "chat") attach(e.dataTransfer.files); else viewDrop?.(e.dataTransfer.files); });
let viewDrop = null;

// any audio the browser can decode becomes 16 kHz mono WAV, which every engine reads
async function toWav(blob, rate = 16000) {
  const ac = new AudioContext(), buf = await ac.decodeAudioData(await blob.arrayBuffer()); ac.close();
  const off = new OfflineAudioContext(1, Math.ceil(buf.duration * rate), rate);
  const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
  return blobUrl(wavBlob((await off.startRendering()).getChannelData(0), rate));
}
function wavBlob(samples, rate) {
  const b = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const str = (o, s) => [...s].forEach((c, i) => b.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); b.setUint32(4, 36 + samples.length * 2, true); str(8, "WAVEfmt "); b.setUint32(16, 16, true);
  b.setUint16(20, 1, true); b.setUint16(22, 1, true); b.setUint32(24, rate, true); b.setUint32(28, rate * 2, true);
  b.setUint16(32, 2, true); b.setUint16(34, 16, true); str(36, "data"); b.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) b.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 0x7fff, true);
  return new Blob([b], { type: "audio/wav" });
}

// ---------------------------------------------------------------- microphone: click to record, click again (or send) to stop
let rec = null;
$("#mic").onclick = () => rec ? stopRec(false) : startRec();
const toComposer = f => { pending.push(f); renderChips(); };
async function startRec(onFile = toComposer) {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mr = new MediaRecorder(stream), parts = [];
    mr.ondataavailable = e => parts.push(e.data);
    rec = { mr, stream, parts, t0: Date.now(), send: false };
    mr.onstop = async () => {
      const r = rec; rec = null; stream.getTracks().forEach(t => t.stop());
      $("#mic").classList.remove("rec"); clearInterval(r.tick); $("#mic").title = "Record";
      const secs = Math.round((Date.now() - r.t0) / 1000);
      onFile({ kind: "audio", name: `Recording ${secs}s`, url: await toWav(new Blob(r.parts, { type: mr.mimeType })) });
      if (r.send) $("#composer").requestSubmit();
    };
    mr.start();
    $("#mic").classList.add("rec");
    rec.tick = setInterval(() => $("#mic").title = `${Math.round((Date.now() - rec.t0) / 1000)}s`, 500);
  } catch (e) { fail(e); }
}
function stopRec(send) { if (rec) { rec.send = send; rec.mr.stop(); } }

// ---------------------------------------------------------------- start
(async () => {
  const saved = await db.get("chat").catch(() => null);
  if (saved?.n?.r) T = saved;
  else if (localStorage.chat) {                     // older flat history
    let p = T.n.r;
    for (const m of JSON.parse(localStorage.chat)) p = add(p, { ...m });
    delete localStorage.chat;
  }
  renderChat(); sendIcon();
  $("#attach").append(icon("attach")); $("#mic").append(icon("mic")); $("#voice").append(icon("voice"));
})();
