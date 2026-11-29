// The main area is what the model does: chat models talk, decision models answer about a scene,
// embedding models compare texts, diffusion models draw.
let view = "";
const activeView = () => view;
function showView() {
  const kind = MODELS.find(m => m.id === current())?.shape?.kind || "chat";
  const next = kind === "decide" ? "decide" : kind === "embed" || kind === "rerank" ? "embed" : kind === "speech" ? "speech" : kind === "diffusion" ? "images" : "chat";
  const key = next + current();
  const sl = $("#msgs .sysline");
  if (next === "chat" && !sl?.querySelector("textarea, [contenteditable=true]")) {
    const nl = sysLine();
    if (sl) sl.replaceWith(nl || ""); else if (nl) $("#msgs").prepend(nl);
  }
  if (next === "images") paintImageSets(MODELS.find(m => m.id === current()));
  if (key === showView.key) return;
  showView.key = key; view = next;
  $("#chatview").hidden = next !== "chat"; $("#decide").hidden = next !== "decide"; $("#embed").hidden = next !== "embed";
  $("#speech").hidden = next !== "speech"; $("#images").hidden = next !== "images";
  if (next !== "speech") hangUp?.();
  $("#new-chat").hidden = next !== "chat" || !T.n.r.kids.length;
  if (next !== "decide" && scene.cam) camOff();
  viewDrop = next === "decide" ? decideDrop : next === "embed" ? embedDrop : next === "speech" ? speechDrop : null;
  if (next === "speech") renderSpeech();
  if (next === "images") renderImages();
  if (next === "decide") { renderDecide(); ask(); }
  if (next === "embed") renderEmbed();
}
async function embedDrop(files) {
  for (const f of files) if (f.type.startsWith("text/") || TEXT_EXT.test(f.name)) {
    E.lines = (E.lines.trim() + "\n" + (await f.text())).trim(); saveE();
  }
  renderEmbed();
}
