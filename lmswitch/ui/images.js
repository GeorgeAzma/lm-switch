// Picture and video models (stable-diffusion.cpp): describe it, see it. The model's own settings
// (size, steps, guidance, seed) sit above the prompt as the same pills as everywhere; every result
// stays below, newest first, with the time it took. A tile shows the picture forming while it samples.
const IM = {};                 // model id -> [{prompt, url, video, ms, w, h, job, stage, preview, error}]
let imgSig = "";

function renderImages() {
  const m = MODELS.find(x => x.id === current()), v = $("#images");
  if (!m) return v.replaceChildren();
  const prompt = h("textarea", { cls: "sfield iprompt", rows: 3, spellcheck: "false",
    placeholder: m.shape?.video ? "A video of…" : "A picture of…" });
  prompt.value = localStorage["iprompt:" + m.id] || "";
  prompt.oninput = () => localStorage["iprompt:" + m.id] = prompt.value;
  prompt.onkeydown = e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); make(m, prompt.value.trim()); } };
  const go = h("button", { cls: "sgo", onclick: () => make(m, prompt.value.trim()) }, m.shape?.video ? "Film it" : "Draw it");
  v.replaceChildren(h("div", { cls: "icol" },
    h("div", { cls: "isets" }), h("div", { cls: "srow" }, prompt, go), h("div", { cls: "igrid" })));
  imgSig = "";
  paintImageSets(m); paintGrid(m);
}

// the pills follow the model's settings, which change from here or from its row
function paintImageSets(m) {
  const sig = m.id + JSON.stringify(m.settings || {}) + JSON.stringify(m.shape?.defaults || {});
  if (sig === imgSig || !$("#images .isets")) return;
  imgSig = sig;
  $("#images .isets").replaceChildren(...SET.filter(d => d.g === "Pictures" || d.k === "seed").map(d => setRow(m, d)));
}

function paintGrid(m) {
  const g = $("#images .igrid"); if (!g || m.id !== current()) return;
  g.replaceChildren(...(IM[m.id] || []).map(r => {
    const frame = h("div", { cls: "itile" + (r.url ? "" : " busy"), style: `aspect-ratio:${r.w}/${r.h}` });
    if (r.url) frame.append(r.video ? h("video", { src: r.url, controls: true, loop: true, autoplay: true, muted: true })
      : h("img", { src: r.url, alt: r.prompt, onclick: () => frame.classList.toggle("big") }));
    else if (r.preview) frame.append(h("img", { src: r.preview }));
    const what = r.error ? h("span", { cls: "err" }, r.error) : h("span", { cls: "val" }, r.url ? secs(r.ms) : r.stage || "waiting");
    return h("figure", { cls: "icell", "data-tip": r.prompt }, frame, h("figcaption", {}, what));
  }));
}

async function make(m, prompt) {
  if (!prompt) return $("#images .iprompt").focus();
  const s = m.settings || {}, d = m.shape?.defaults || {};
  const r = { prompt, w: s.width || d.width || 1024, h: s.height || d.height || 1024, video: !!m.shape?.video, stage: "waiting" };
  (IM[m.id] ||= []).unshift(r); paintGrid(m);
  const t0 = performance.now();
  try {
    // the model's settings are filled in on the way (request defaults), so only the words go
    const res = await fetch(`/sdcpp/v1/${r.video ? "vid_gen" : "img_gen"}?model=${enc(m.id)}`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: m.id, prompt }) });
    const job = await res.json().catch(() => ({}));
    if (!res.ok || !job.id) throw new Error(job.error?.message || job.error || res.statusText);
    for (;;) {
      await new Promise(ok => setTimeout(ok, 700));
      const j = await (await fetch(`/sdcpp/v1/jobs/${job.id}?model=${enc(m.id)}`)).json();
      const p = j.progress || {};
      r.stage = p.unit === "steps" && p.total ? `step ${p.completed} of ${p.total}` : p.stage === "vae_decode" ? "finishing" : p.stage || j.status;
      if (j.preview?.b64_json) r.preview = "data:image/png;base64," + j.preview.b64_json;
      if (j.status === "completed") {
        const res = j.result || {}, b = res.images?.[0]?.b64_json || res.b64_json;
        r.url = `data:${res.mime_type || "image/" + (res.output_format || "png")};base64,${b}`;
        r.ms = j.started && j.completed ? j.completed - j.started : performance.now() - t0;
        break;
      }
      if (j.status === "failed" || j.status === "cancelled") throw new Error(j.error?.message || j.status);
      paintGrid(m);
    }
  } catch (e) { r.error = e.message; }
  paintGrid(m);
}
