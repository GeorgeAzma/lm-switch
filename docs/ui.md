# UI

Intent: **talk to a model that runs well on this machine**, here or from another tool.
Everything else (finding, downloading, engines, VRAM) only serves that, so it lives on the model.

One screen: what the model does fills the window, and a library rail lists models. The main area follows
the model's kind: a chat for text models, a scene and questions for decision models, a map for embedding
models, and for speech models (speech.cpp) a call (dialogue), a box to hear text said (synthesis) or a
recorder that writes down what was said (recognition). Picture and video models (stable-diffusion.cpp)
get a prompt under their settings pills (width, height, steps, guidance, seed), and everything made stays
below as a grid, newest first: a tile shows the picture forming while it samples, then the time it took.
Click a picture to see it whole.

- **Library rail.** Each row is a model and its *fit bar*. Click a row to chat with that model; it loads.
  The loaded model's row is lit.
- **Fit bar.** It is drawn to scale against the GPU. The solid part is weights, the lighter part is context
  (KV cache), the tick is free VRAM, and anything past the tick turns warm because it spills to the CPU.
  Drag the end of the context part to set the context length (log scale, Shift is finer, the wheel works,
  right-click returns to auto). The number shown is the context.
- **One search (Ctrl+K)** at the top of the rail filters the library and searches Hugging Face as you type.
  A repo opens in place as quants with the same fit bars, and the best one that fits is marked. Click a quant to download it;
  the row stays in the library and fills as it downloads. Paste a GitHub URL to add an engine.
- **Engines** are a quiet value on each model row (which build runs it). Clicking it lists the engines:
  pick one to pin it, or auto. Updating and building also happen there, and a git URL typed at the
  bottom adds one. If a model needs an engine its card names, the row says "get <engine>"; clicking
  that, downloading the model or just loading it (UI or API) builds it.
- **Delete** is undoable: files go to `data/trash` and come back with Ctrl+Z / the toast's Undo.
  Trash is emptied on the next start.
- **Endpoint** sits at the bottom of the rail. Click it to copy the URL and see the setups for other tools.
- **Settings** belong to the model: click the model you're already on and its settings open under its row,
  in two groups by intent, "Answers" (how it answers) and "Speed and memory" (how it runs). Each group shows
  what people reach for (system prompt, temperature, length, thinking; context, cache) plus anything you
  changed; the rest is under More (remembered), and Ctrl+K finds everything by name or by other apps' words
  (temp, ngl, ctk, ubatch, mmap, mlock…). GPU layers and Experts on CPU join the short list when the model
  doesn't fit and they matter.
  Every setting is one rounded pill with its name inside. A slider's pill fills with light up to its value
  (the text over the light turns dark, so it reads on both sides); the dot is the default. Drag it (Shift
  finer and unsnapped), wheel over it, double-click to type, right-click for the default; dragging back onto
  the default makes it the default again. Values snap to sensible stops and ranges are real (context to the
  training length, max length to the context with ∞ at the end, GPU layers to "all"). Choices are chips;
  text opens in place. Memory rows show what they cost. Rows that can't apply hide. Escape closes the
  settings. Load settings restart the server once changes settle; answer settings are filled into every
  request that leaves them out, so other clients get them too.
- **System prompt** is also the first line of the conversation, edited in place; voice chats send it as
  the realtime session's instructions (default: speak to the user directly).

## What the main area is

It follows the model kind (from the GGUF: `decision.type` → decide, `pooling_type` → embed / rerank).

- **Chat.** The conversation is a tree. Edit a prompt in place (Enter sends it as a new version) or retry an
  answer, and `‹ n/m ›` steps between versions. ↑ at the start of the composer recalls earlier prompts.
  Drop, paste or attach images, audio, video and text files; audio becomes 16 kHz WAV in the browser. A PDF becomes its pages as pictures (one chip); an OCR model reads them one page at a time, with a rule between pages.
  The mic records a clip into the message; the voice button holds a live conversation over `/v1/realtime`
  (a pause ends your turn, talking over the answer stops it). Answers can be read aloud with `/v1/audio/speech`.
  Buttons appear only when the model can use them (capabilities come from the projector header, then
  from the running server's own `/v1/models`). Kept in IndexedDB.
- **Decide** (decision models, `/v1/systemone`). A scene (camera, pictures, text) and a list of questions,
  each Yes or no, Pick, or Rate, answered as probability bars. With the camera on, every answer is asked
  again on the next frame.
- **Embed** (embedding and reranking models). One text per line, ranked against a query; the query may be
  arithmetic (`king - man + woman`), and the words used go last. A map places the texts by meaning (PCA),
  a grid shows every pair's similarity, and the text least like the others is warm.
