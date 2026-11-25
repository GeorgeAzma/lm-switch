# UI

Intent: **talk to a model that runs well on this machine**, here or from another tool.
Everything else (finding, downloading, engines, VRAM) only serves that, so it lives on the model.

One screen: the conversation fills the window, and a library rail lists models.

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
  pick one to pin it, or auto. Updating and building also happen there. If a model needs an engine you
  don't have, the row says which one and builds it.
- **Delete** is undoable: files go to `data/trash` and come back with Ctrl+Z / the toast's Undo.
  Trash is emptied on the next start.
- **Endpoint** sits at the bottom of the rail. Click it to copy the URL and see the setups for other tools.
