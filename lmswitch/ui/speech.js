// Speech models (speech.cpp): what the view offers follows what the model does.
//   dialogue: a call. Your voice streams in as you speak and its voice streams back at the same time,
//             with the words it says written as it says them. No turns: talk over it like a person.
//   synthesis: type, and hear it said.
//   recognition: record or drop a recording, and read what was said.
const SP = JSON.parse(localStorage.speech || "{}");      // per model: persona, name, voice, the text to speak
const saveSP = () => localStorage.speech = JSON.stringify(SP);
let call = null;

function renderSpeech() {
  const m = MODELS.find(x => x.id === current()), task = m?.shape?.task, v = $("#speech");
  const mine = SP[m?.id] ||= {};
  const field = (k, ph, rows) => {
    const el = h(rows ? "textarea" : "input", { cls: "sfield", placeholder: ph, rows: rows || null, spellcheck: "false",
      oninput: e => { mine[k] = e.target.value; saveSP(); } });
    el.value = mine[k] || "";
    return el;
  };
  if (task === "dialogue") {
    const btn = h("button", { cls: "callbtn" + (call ? " on" : ""), title: call ? "Hang up" : "Call", onclick: () => call ? hangUp() : dial(m, mine) },
      icon(call ? "x" : "voice"));
    v.replaceChildren(h("div", { cls: "scol" },
      h("div", { cls: "srow" }, field("name", "Its name"), field("language", "Language")),
      field("persona", "Who it is and how it talks", 3),
      h("div", { cls: "callrow" }, btn, h("span", { cls: "lvl" })),
      h("div", { cls: "said" }, ...(call?.said || []).map(t => h("p", {}, t)))));
  } else if (task === "synthesis") {
    const text = field("text", "Something to say", 5), out = h("div", { cls: "sout" });
    const go = h("button", { cls: "sgo", onclick: async () => {
      if (!text.value.trim()) return text.focus();
      go.disabled = true; out.replaceChildren(h("div", { cls: "bar busy" }));
      const t0 = performance.now();
      try {
        const r = await fetch("/v1/audio/speech", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: m.id, input: text.value, ...(mine.voice ? { voice: mine.voice } : {}), response_format: "wav" }) });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error?.message || r.statusText);
        const url = URL.createObjectURL(await r.blob()), a = h("audio", { src: url, controls: true, autoplay: true });
        out.replaceChildren(a, h("span", { cls: "pill" }, secs(performance.now() - t0)));
      } catch (e) { out.replaceChildren(h("div", { cls: "err" }, e.message)); }
      go.disabled = false;
    } }, icon("speak"), "Say it");
    text.onkeydown = e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) go.click(); };
    v.replaceChildren(h("div", { cls: "scol" }, text, h("div", { cls: "srow" }, field("voice", "Voice"), go), out));
  } else if (task === "recognition") {
    const out = h("div", { cls: "sout heard" }, mine.heard || "");
    const recBtn = h("button", { cls: "sgo", onclick: () => rec ? stopRec(false)
      : startRec(f => transcribe(m, f, out, mine)).then(() => recBtn.classList.toggle("rec", !!rec)) }, icon("mic"), "Record");
    v.replaceChildren(h("div", { cls: "scol" },
      h("div", { cls: "srow" }, recBtn, h("button", { cls: "sgo", onclick: () => $("#file").click() }, icon("attach"), "A recording")), out));
  } else {
    v.replaceChildren(h("div", { cls: "scol" }, h("div", { cls: "val" }, m ? `speech.cpp model (${task || "unknown task"})` : "")));
  }
}

async function transcribe(m, f, out, mine) {
  out.replaceChildren(h("div", { cls: "bar busy" }));
  $("#speech .sgo.rec")?.classList.remove("rec");
  try {
    const blob = await (await fetch(f.url)).blob(), fd = new FormData();
    fd.append("file", blob, "audio.wav"); fd.append("model", m.id);
    const r = await fetch(`/v1/audio/transcriptions?model=${enc(m.id)}`, { method: "POST", body: fd });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error?.message || r.statusText);
    mine.heard = j.text || ""; saveSP();
    out.replaceChildren(mine.heard);
  } catch (e) { out.replaceChildren(h("div", { cls: "err" }, e.message)); }
}
async function speechDrop(files) {
  const m = MODELS.find(x => x.id === current());
  if (m?.shape?.task !== "recognition") return;
  for (const f of files) if (f.type.startsWith("audio/") || f.type.startsWith("video/"))
    return transcribe(m, { url: await toWav(f) }, $("#speech .sout"), SP[m.id] ||= {});
}

// ---------------------------------------------------------------- a call
async function dial(m, mine) {
  try {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/dialogue?model=${enc(m.id)}`);
    ws.binaryType = "arraybuffer";
    const ac = new AudioContext();
    call = { ws, mic, ac, rate: 24000, playAt: 0, said: [""], started: false };
    renderSpeech();
    ws.onopen = () => ws.send(JSON.stringify({ type: "start", sample_rate: call.rate,
      ...Object.fromEntries(["name", "persona", "language"].filter(k => mine[k]?.trim()).map(k => [k, mine[k].trim()])) }));
    ws.onmessage = e => {
      if (!call) return;
      if (typeof e.data !== "string") return playFrame(e.data);
      const ev = JSON.parse(e.data);
      if (ev.type === "started") { call.rate = ev.sample_rate || call.rate; call.started = true; }
      else if (ev.type === "text") { call.said[call.said.length - 1] += ev.text; paintSaid(); }
      else if (ev.type === "error") { toast(ev.error?.message || "Call failed"); hangUp(); }
    };
    ws.onclose = () => call && hangUp(true);
    ws.onerror = () => { toast("Couldn't reach the model"); hangUp(true); };
    const src = ac.createMediaStreamSource(mic), proc = ac.createScriptProcessor(2048, 1, 1);
    src.connect(proc); proc.connect(ac.destination);
    call.proc = proc;
    proc.onaudioprocess = e => {           // everything it hears goes to it, silence too: that is how it knows to talk
      if (!call?.started || ws.readyState !== 1) return;
      const x = e.inputBuffer.getChannelData(0);
      let rms = 0; for (const s of x) rms += s * s;
      $("#speech .lvl")?.style.setProperty("--lvl", Math.min(1, Math.sqrt(rms / x.length) * 12).toFixed(2));
      const pcm = resample(x, ac.sampleRate, call.rate), b = new Int16Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) b[i] = Math.max(-1, Math.min(1, pcm[i])) * 0x7fff;
      ws.send(b.buffer);
    };
  } catch (e) { fail(e); hangUp(true); }
}
function playFrame(buf) {
  const s16 = new Int16Array(buf), b = call.ac.createBuffer(1, s16.length, call.rate), ch = b.getChannelData(0);
  for (let i = 0; i < s16.length; i++) ch[i] = s16[i] / 32768;
  const s = call.ac.createBufferSource(); s.buffer = b; s.connect(call.ac.destination);
  call.playAt = Math.max(call.playAt, call.ac.currentTime + .05); s.start(call.playAt); call.playAt += b.duration;
}
function paintSaid() {
  const box = $("#speech .said"); if (!box) return;
  const last = call.said[call.said.length - 1];
  if (/[.!?。！？]\s*$/.test(last)) call.said.push("");
  box.replaceChildren(...call.said.filter(Boolean).map(t => h("p", {}, t)));
  box.scrollTop = box.scrollHeight;
}
function hangUp(gone) {
  if (!call) return;
  const c = call; call = null;
  try { if (!gone && c.ws.readyState === 1) c.ws.send(JSON.stringify({ type: "hang_up" })); } catch {}
  setTimeout(() => { try { c.ws.close(); } catch {} }, gone ? 0 : 1500);
  try { c.proc?.disconnect(); } catch {}
  c.mic?.getTracks().forEach(t => t.stop());
  setTimeout(() => c.ac.close(), 1500);
  if (activeView() === "speech") renderSpeech();
}
