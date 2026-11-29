# Lessons

- Windows Python defaults to cp1252 for `open()`. Pass `encoding="utf-8"` (or run with `PYTHONUTF8=1`, which `lm-switch.cmd` sets) for anything that may hold non-ASCII, including the UI files.
- A stale token in `~/.cache/huggingface/token` makes every HF call 401. `hf._open` retries anonymously on 401.
- Hybrid models (qwen35 / Bonsai) report `head_count_kv` for every layer, but only every `full_attention_interval`-th layer has a KV cache. Counting all layers overestimated the KV cache 4×. They also carry a fixed recurrent state per sequence.
- llama-server's automatic `--parallel` gives up to 4 slots sharing the KV cache. On a 10 GB card that cost ~1.7 GB, so we pass `--parallel 1`.
- MTP heads (`<arch>.nextn_predict_layers`) are not used unless `--spec-type draft-mtp` is passed.
- Patching files with a Python script inside a Bash heredoc turns `\n` in replacement strings into real newlines. Use the Edit tool for anything with escapes.
- Killing the server doesn't kill a running engine build on Windows (`taskkill /T` can't end cmake). Stop `cmake`/`ninja` too, or two builds will fight over one build dir. Builds resume incrementally on the next start.
- Shallow fork clones have no build number, so llama.cpp's build fetches the *latest* upstream web UI, which can fail the fork's asset check (hit with PrismML-Eng/llama.cpp). Engines build with `-DLLAMA_USE_PREBUILT_UI=OFF -DLLAMA_BUILD_UI=OFF`; lm-switch is the UI.
- Measured: Bonsai 2.5 27B PTQ1_0-mtp at 16k context, `--parallel 1`, MTP on, uses 7.7 GiB on an RTX 3080 (decode ~40–46 tok/s, ~90% draft acceptance). The planner's overhead constants are calibrated to this.
- The browser pane can run the page as hidden, which pauses the 1.5 s poll. Don't mistake an empty rail there for a bug in rendering.
- Claude Code works through `/v1/messages` (tool use and `count_tokens` too). Its system prompt and tools take ~20k tokens, so give the model 32k+ context.
- Embedding models need the whole input in one ubatch (`-b`/`-ub` ≥ longest input) or llama-server rejects it as too large. They also have no logits buffer, so the planner skips that term.
- Per-request thinking: `chat_template_kwargs.enable_thinking` and `thinking_budget_tokens` work on llama-server without a restart; `--reasoning` would need one.
- `/v1/realtime` has no server-side turn detection (`turn_detection: null`): the client decides when a turn ends (commit + response.create). Duplex models refuse commits.

- VRAM estimates were checked against llama.cpp's own buffer report (`-lv 4` prints model/KV/RS/compute
  buffer sizes). Traps: sliding-window layers keep only window + ubatch cells; the MTP head is the last
  `nextn_predict_layers` blocks, gets its own draft KV and compute buffer, and makes the recurrent state
  3 copies; `token_embd` stays in system memory when an `output.weight` exists.
- Mixed K/V cache types (q8_0 K with q5_1 V) run, but CUDA flash attention has no kernel for the pair unless
  built with GGML_CUDA_FA_ALL_QUANTS, so it falls back to f16 conversion (slow). Keep V = K by default.
- Newer llama.cpp replaced `--no-mmap`/`--mlock` with `--load-mode none|mmap|mlock|mmap+mlock`.

- llama.cpp's realtime endpoint keeps every appended audio sample in the conversation: `input_audio_buffer.clear` is a no-op and appending opens a user turn even while an answer is being generated. Stream only speech (with a short pre-roll), cancel the answer when the user talks over it, and hold audio until `response.done`, or the model hears its own voice and minutes of silence.
- Model loads: plan from `hardware(fresh=True)` before stopping the old server (free VRAM already counts back what ours holds), so no sleep is needed for the driver to report freed memory. llama-server starts below normal priority and goes back to normal once healthy.

- llama-server prints buffer sizes (`CUDA0 compute buffer size`) only at `-lv 4`. Measured 2026-11: the compute buffer is linear in ubatch, about 56 B x n_embd per token plus a 2 B x ctx f16 mask per token (flash attention on); MTP adds 0.8x. No vocab term, no constant. Re-measure if fit.py drifts from nvidia-smi.

- Looped models (Inkling 2) report block_count = layer applications (48) but store fewer blocks (24); weights are placed per stored block, KV per application. llama.cpp `--n-cpu-moe N` moves the experts of the FIRST N layers. GGUFs converted before an arch is merged upstream can be dead files: compare the remote header before blaming the planner.

- SenseNova-Loop-9B on the OpenSenseNova fork: MTP drafting makes it ~2.5x slower (5.6 vs 14 tok/s, 50% of drafts kept), and in the app it decayed to ~1 tok/s over a reply. Turned off per model. Speculation is not free on new forks; measure tok/s with and without before trusting it. Killing llama-server by image name also kills the app's server: kill your own PID.

- VRAM formula vs new architectures: Inkling 2 (looped, 200k vocab) had 2x the cache and 25x the compute buffer the formula gave. lm-switch now asks llama.cpp: `-lv 4 --fit on` prints `common_memory_breakdown_print: | - CUDA0 ... | total = free + (self = model + context + compute) + unaccounted |` within ~1 s, before loading tensors. Probed at 4k and 16k context, cached in data/probes.json.
- With experts on the CPU, llama.cpp copies them to the GPU for prompt batches (op offload): +6 GB compute buffer on Inkling. lm-switch passes --no-op-offload whenever weights sit on the CPU.
- Loading with mmap off copies CPU weights into RAM; Inkling ran Windows down to 1.7 GB free and stalled for 10+ min. Loads that pin RAM must fit with 3 GB to spare; a watchdog stops the server below 1 GB free.

- Mixed K/V cache types (K q8_0, V q4_0) only have flash-attention kernels when CUDA is built with GGML_CUDA_FA_ALL_QUANTS=ON (check the FA_QUANTS list in llama-server's system_info line). Without it the mixed pair runs far slower. Default cmake args now set it.
- A load that fails must not cost the running model: _start checks everything (engine, file, RAM) before stopping the old server, and reloads the old one if the new one fails after the stop.
- speech.cpp GGUFs carry speech.task (synthesis, recognition, detection, diarization, enhancement, dialogue) and speech.requires; they run with `speech serve FILE`, health at /v1/models, calls on the /v1/dialogue WebSocket (start JSON, then raw 16-bit PCM both ways, text events).

- stable-diffusion.cpp GGUFs mostly have no metadata (leejet's have none, city96/QuantStack only `general.architecture`); the family is read from tensor names (fit.diffusion_family). A diffusion GGUF is only the transformer: its text encoders and VAE live in other repos (Comfy-Org split_files, city96 t5 GGUFs, unsloth Qwen GGUFs), all ungated. sd-server auto-fits weights to VRAM itself, health is /v1/models, and `/sdcpp/v1/img_gen` is an async job with step progress and previews.
- Killing the app (Stop-Process, a crash) used to leave llama-server running with the GPU full, so the next app loaded its model on the CPU. The app now puts itself in a Windows job with KILL_ON_JOB_CLOSE (__main__.die_with_me): everything it starts ends with it. Interrupted builds restart on the next launch anyway.
- OCR models: the mmproj's clip.projector_type names the family (deepseekocr, paddleocr, dots_ocr, lightonocr, minicpm_ocr_1_0); HunyuanOCR and GLM-OCR share general projectors, so the file name decides. A picture sent with no words gets the family's own instruction (core.OCR_ASK) server-side. PDFs become page PNGs through Windows.Data.Pdf from PowerShell (lmswitch/pdf.ps1), no download.
- sd-server refuses browser requests whose Origin isn't its own ("Request origin is not allowed"); the proxy drops Origin and Referer, since the page's origin is lm-switch. Z-Image Turbo varies little between seeds: near-identical pictures are not a fixed seed (check `seed =` in a job's generation_info).
