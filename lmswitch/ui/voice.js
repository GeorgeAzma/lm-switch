// Talk with the model: your speech streams to /v1/realtime, a pause ends your turn, the answer is
// spoken back, and talking over it stops it. The words land in the conversation as usual.
let V = null;
$("#voice").onclick = () => V ? voiceOff() : voiceOn();

async function voiceOn() {
  const model = current();
  try {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/realtime?model=${enc(model)}`);
    const ac = new AudioContext();
    V = { ws, mic, ac, inRate: 16000, outRate: 24000, playAt: 0, sources: [], floor: .005,
      heard: 0, quiet: 0, voiced: 0, cand: false, speaking: false, pre: [], held: [], responding: false, endPending: false,
      duplex: false, user: null, bot: null };
    $("#voice").classList.add("on"); $("#voice").title = "End";
    ws.onmessage = e => onEvent(JSON.parse(e.data));
    ws.onclose = () => V && voiceOff();
    ws.onerror = () => { toast("Voice connection failed"); voiceOff(); };
    await new Promise((res, rej) => { ws.onopen = res; setTimeout(() => rej(new Error("No answer from the model")), 600000); });
    // spoken answers with their words, so the conversation keeps a transcript
    // the model's system prompt, or by default: talk to the person, not about them
    const sys = MODELS.find(x => x.id === model)?.settings?.system || "You are talking with the user by voice. Speak to them directly as \"you\", in short, natural sentences.";
    ws.send(JSON.stringify({ type: "session.update", session: { instructions: sys,
      output_modalities: modelCaps().includes("speech") ? ["text", "audio"] : ["text"] } }));

    const src = ac.createMediaStreamSource(mic), proc = ac.createScriptProcessor(2048, 1, 1);
    src.connect(proc); proc.connect(ac.destination);
    V.proc = proc;
    // Only your speech is sent: everything sent stays in the conversation for good, so silence and the
    // model's own voice coming back through the mic would fill it and confuse it.
    proc.onaudioprocess = e => {
      if (!V || ws.readyState !== 1) return;
      const x = e.inputBuffer.getChannelData(0), dur = x.length / ac.sampleRate;
      let rms = 0; for (const s of x) rms += s * s; rms = Math.sqrt(rms / x.length);
      $("#voice").style.setProperty("--lvl", Math.min(1, rms * 12).toFixed(2));
      const pcm = resample(x, ac.sampleRate, V.inRate);
      if (V.duplex) return send({ type: "input_audio_buffer.append", audio: pcm16(pcm) });
      // energy voice detection against a slowly adapting noise floor, stricter while the model talks
      const loud = rms > Math.max(.012, V.floor * 3) * (V.sources.length ? 2 : 1);
      if (!loud && !V.cand) V.floor = V.floor * .98 + rms * .02;
      if (loud) {
        V.quiet = 0;
        if (V.cand) V.voiced += dur;
        else if (++V.heard >= 3) { V.cand = true; V.voiced = 3 * dur; }
      } else {
        V.heard = 0;
        if (V.cand && (V.quiet += dur) > .8) { V.speaking ? endTurn() : (V.pre = []); V.cand = V.speaking = false; }
      }
      if (V.cand && !V.speaking && V.voiced > .3) startTurn();      // a real utterance, not a click or a cough
      if (V.speaking) out(pcm);
      else { V.pre.push(pcm); if (!V.cand && V.pre.length > 8) V.pre.shift(); }
    };
  } catch (e) { fail(e); voiceOff(); }
}

function voiceOff() {
  if (!V) return;
  const v = V; V = null;
  try { v.proc?.disconnect(); } catch {}
  v.mic?.getTracks().forEach(t => t.stop());
  v.sources.forEach(s => { try { s.stop(); } catch {} });
  if (v.ws.readyState <= 1) v.ws.close();
  v.ac.close();
  for (const n of [v.user, v.bot]) if (n) n.pending = false;
  $("#voice").classList.remove("on"); $("#voice").title = "Talk";
  renderChat();
}

const send = o => V.ws.readyState === 1 && V.ws.send(JSON.stringify(o));
// audio waits while a cut-off answer winds down, so it never lands in the middle of it
const out = pcm => V.responding ? V.held.push(pcm) : send({ type: "input_audio_buffer.append", audio: pcm16(pcm) });

function startTurn() {
  V.speaking = true;
  if (V.responding) { bargeIn(); send({ type: "response.cancel" }); }
  const pre = V.pre; V.pre = [];
  pre.forEach(out);
}

function endTurn() {
  if (V.responding) { V.endPending = true; return; }
  send({ type: "input_audio_buffer.commit" });
  send({ type: "response.create" });
  V.responding = true;
  V.user = add(path().pop() || T.n.r, { role: "user", content: "", voice: true });
  V.bot = null; renderChat();
}

function bargeIn() {
  V.sources.forEach(s => { try { s.stop(); } catch {} }); V.sources = []; V.playAt = 0;
}

function onEvent(ev) {
  if (!V) return;
  const t = ev.type;
  if (t === "session.created" || t === "session.updated") {
    V.inRate = ev.session?.audio?.input?.format?.rate || V.inRate;
    V.outRate = ev.session?.audio?.output?.format?.rate || V.outRate;
  } else if (t === "conversation.item.input_audio_transcription.delta" && V.user) {
    V.user.content += ev.delta || ""; renderChat();
  } else if (t === "response.output_text.delta" || t === "response.output_audio_transcript.delta") {
    if (!V.bot) V.bot = add(V.user || path().pop() || T.n.r, { role: "assistant", content: "", pending: true });
    V.bot.content += ev.delta || ""; paintLast();
  } else if (t === "response.output_audio.delta") {
    if (!V.bot) { V.bot = add(V.user || path().pop() || T.n.r, { role: "assistant", content: "", pending: true }); renderChat(); }
    play(ev.delta);
  } else if (t === "response.done") {
    if (V.bot) V.bot.pending = false;
    V.bot = null; renderChat();
    V.responding = false;
    const held = V.held; V.held = [];
    held.forEach(out);
    if (V.endPending) { V.endPending = false; endTurn(); }
  } else if (t === "error") {
    if (/answers while it listens/.test(ev.error?.message || "")) { V.duplex = true; V.responding = false; return; }
    if (V.responding && /response\.create|commit/.test(ev.error?.message || "")) {   // no answer is coming
      V.responding = false; const held = V.held; V.held = []; held.forEach(out);
    }
    toast(ev.error?.message || "Voice error");
  }
}
const paintLast = () => { const el = $("#msgs").lastChild; if (el?._node === V?.bot) paint(el, V.bot); else renderChat(); scrollEnd(); };

function play(b64) {
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0)), n = bytes.length >> 1, dv = new DataView(bytes.buffer);
  const buf = V.ac.createBuffer(1, n, V.outRate), ch = buf.getChannelData(0);
  for (let i = 0; i < n; i++) ch[i] = dv.getInt16(i * 2, true) / 32768;
  const s = V.ac.createBufferSource(); s.buffer = buf; s.connect(V.ac.destination);
  V.playAt = Math.max(V.playAt, V.ac.currentTime + .05); s.start(V.playAt); V.playAt += buf.duration;
  V.sources.push(s); s.onended = () => V && (V.sources = V.sources.filter(x => x !== s));
}

function resample(x, from, to) {
  if (from === to) return x;
  const n = Math.floor(x.length * to / from), out = new Float32Array(n), k = from / to;
  for (let i = 0; i < n; i++) { const p = i * k, j = Math.floor(p), f = p - j; out[i] = x[j] * (1 - f) + (x[j + 1] ?? x[j]) * f; }
  return out;
}
function pcm16(x) {
  const b = new Uint8Array(x.length * 2), dv = new DataView(b.buffer);
  for (let i = 0; i < x.length; i++) dv.setInt16(i * 2, Math.max(-1, Math.min(1, x[i])) * 0x7fff, true);
  let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}
