// Talk with the model: the mic streams to /v1/realtime, a pause ends your turn, the answer is
// spoken back, and talking over it stops it. The words land in the conversation as usual.
let V = null;
$("#voice").onclick = () => V ? voiceOff() : voiceOn();

async function voiceOn() {
  const model = current();
  try {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/realtime?model=${enc(model)}`);
    const ac = new AudioContext();
    V = { ws, mic, ac, inRate: 16000, outRate: 24000, playAt: 0, sources: [], speaking: false, quiet: 0, heard: 0, floor: .005,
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
    proc.onaudioprocess = e => {
      if (!V || ws.readyState !== 1) return;
      const x = e.inputBuffer.getChannelData(0);
      let rms = 0; for (const s of x) rms += s * s; rms = Math.sqrt(rms / x.length);
      // energy voice detection against a slowly adapting noise floor
      const loud = rms > Math.max(.012, V.floor * 3);
      if (!loud) V.floor = V.floor * .98 + rms * .02;
      $("#voice").style.setProperty("--lvl", Math.min(1, rms * 12).toFixed(2));
      if (loud) {
        V.quiet = 0;
        if (!V.speaking && ++V.heard > 2) { V.speaking = true; bargeIn(); }
      } else {
        V.heard = 0;
        if (V.speaking && (V.quiet += x.length / ac.sampleRate) > .7) { V.speaking = false; endTurn(); }
      }
      ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: pcm16(resample(x, ac.sampleRate, V.inRate)) }));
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

function endTurn() {
  if (V.duplex) return;
  V.ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
  V.ws.send(JSON.stringify({ type: "response.create" }));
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
  } else if (t === "error") {
    if (/answers while it listens/.test(ev.error?.message || "")) { V.duplex = true; return; }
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
