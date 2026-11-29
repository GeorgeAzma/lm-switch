# lm-switch

One local OpenAI/Anthropic-compatible endpoint, many llama.cpp builds.
When a new model needs a llama.cpp fork, lm-switch builds that fork next to upstream
and runs the model on it automatically. Everything else (VS Code, Open WebUI, Claude Code, scripts)
just talks to `http://127.0.0.1:4545/v1`.

```
python -m lmswitch            # or double-click lm-switch.vbs on Windows
```

The Windows launcher runs without a command window. Closing the app page unloads the model and exits
the background service; opening it again starts a fresh session.

Needs Python 3.10+, git, CMake, and a C++ toolchain (on Windows, Visual Studio with C++; plus the
CUDA Toolkit for NVIDIA GPUs). It uses only the Python standard library.

## How it works

| Idea | Mechanism |
|---|---|
| **Engines** are llama.cpp forks: git URL + ref | Shallow-fetched into `data/forks/<name>/src`, `llama-server` built with CMake (CUDA when `nvcc` exists, `native` GPU arch only) |
| An engine's capabilities are **read from its source** | architectures from `src/llama-arch.cpp`, tensor types from `ggml/include/ggml.h`, CLI flags from `common/` + server sources |
| A model needs whatever its **GGUF header** says | `general.architecture` + the type of every tensor |
| **Picking an engine** | The first engine in the list (upstream first) that knows the architecture and every tensor type. You can pin one per model. |
| **Missing engine** | If none fits, the llama.cpp fork linked from the model's Hugging Face card is offered; downloading the model also builds it |
| **Fit / VRAM** | Exact tensor sizes from the header (fetched remotely with an HTTP Range request before you download), KV cache from the attention shape (hybrid/SSM and MLA aware), compared with free VRAM from `nvidia-smi`. It picks the largest context that fits on the GPU (up to 32k), and offloads MoE experts or layers to the CPU when the model does not fit |
| **Defaults** | Each is used only if the engine supports the flag: `--jinja`, `--parallel 1` (one user, so all KV goes to one chat), and MTP speculative decoding when the GGUF has an MTP head. Sampling comes from the GGUF's `general.sampling.*` |
| **Switching** | One `llama-server` at a time. A request for another model waits for in-flight requests, stops the server, then starts the new model on its engine |

The UI is one screen (see `docs/ui.md`): a library rail with a draggable fit bar per model, one search
for the library and Hugging Face, and the conversation.

Everything lives in `data/`: `config.json`, `forks/`, `models/<owner>/<repo>/`, `server.log`.
To add more model folders (e.g. your LM Studio folder), add them to `model_dirs` in `config.json`.

## Connecting tools

* Base URL `http://127.0.0.1:4545/v1`, any API key. Model = a name from the library
  (unknown names use whatever is loaded). Click the address at the bottom of the rail to copy it.
* **Open WebUI**: Settings → Connections → OpenAI API → add the URL.
* **VS Code** (Continue / Cline / Roo / Copilot "OpenAI compatible"): same URL.
* **Claude Code**:
  ```powershell
  $env:ANTHROPIC_BASE_URL = "http://127.0.0.1:4545"; $env:ANTHROPIC_AUTH_TOKEN = "local"; $env:ANTHROPIC_MODEL = "<model>"; claude
  ```
  Claude Code's own prompt is about 20k tokens, so give the model 32k context or more.
* **DeepSeek Harness** (`dsh`): Settings → Models → Add model provider → Custom model API, base URL
  `http://127.0.0.1:4545/v1`, protocol OpenAI Chat Completions, then "Fetch available models".

Per-model settings (temperature, system prompt, thinking…) are filled into any request that doesn't
set them, so every client gets them. Images, audio and video go in the usual OpenAI content parts;
`/v1/embeddings`, `/v1/rerank`, `/v1/audio/speech`, `/v1/systemone` and the `/v1/realtime` WebSocket
pass through to the loaded model.

Picture and video models (FLUX, Z-Image, Qwen-Image, SD3.5, Wan GGUFs) run on stable-diffusion.cpp's
`sd-server`: `/v1/images/generations` (OpenAI) and `/sdcpp/v1/...` (its own API: `img_gen`, `vid_gen`,
`jobs/{id}` with progress) pass through, and the model's size, steps, guidance and seed fill any request
that leaves them out. Their text encoders and VAE come from other repos; lm-switch downloads them with the
model into `models/.parts/<repo>/` (the table is `DIFFUSION_PARTS` in `core.py`).

## Layout

```
lmswitch/
  gguf.py     GGUF header reader (works on a byte prefix, so it works remotely too)
  fit.py      hardware + VRAM planning
  forks.py    fetch / build / scan engines
  hf.py       Hugging Face search, files, resumable downloads, fork links from model cards
  core.py     config, model library, engine choice, the llama-server runner
  server.py   UI + /api + /v1 proxy
  ui/         one page, no build step
```
