"""Hardware detection and "will it fit" planning.

Everything here is an estimate built from the GGUF header: exact weight
sizes per tensor, KV cache from attention shapes, plus a fixed overhead.
"""
import ctypes
import os
import platform
import re
import subprocess

from . import gguf

MB = 1 << 20
GPU_OVERHEAD = 300 * MB      # CUDA context, misc buffers (calibrated: Bonsai 2.5 27B on an RTX 3080)
AUTO_CTX_MAX = 32768         # automatic context never goes beyond this
CTX_STEPS = [131072, 98304, 65536, 49152, 32768, 24576, 16384, 12288, 8192, 4096, 2048]

_LAYER_RE = re.compile(r"^blk\.(\d+)\.")


# ---------------------------------------------------------------- hardware

def gpus():
    """[{name, total, free}] in bytes. NVIDIA via nvidia-smi; Apple uses unified memory."""
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
        res = []
        for line in out.strip().splitlines():
            name, total, free = [x.strip() for x in line.split(",")]
            res.append({"name": name, "total": int(total) * MB, "free": int(free) * MB})
        if res:
            return res
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    if platform.system() == "Darwin" and platform.machine() == "arm64":
        r = ram()
        return [{"name": "Apple GPU (unified)", "total": int(r["total"] * .75), "free": int(r["free"] * .75)}]
    return []


def ram():
    if os.name == "nt":
        class MS(ctypes.Structure):
            _fields_ = [("len", ctypes.c_ulong), ("load", ctypes.c_ulong), ("total", ctypes.c_ulonglong),
                        ("avail", ctypes.c_ulonglong), ("a", ctypes.c_ulonglong), ("b", ctypes.c_ulonglong),
                        ("c", ctypes.c_ulonglong), ("d", ctypes.c_ulonglong), ("e", ctypes.c_ulonglong)]
        m = MS()
        m.len = ctypes.sizeof(MS)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
        return {"total": m.total, "free": m.avail}
    try:
        info = dict(l.split(":", 1) for l in open("/proc/meminfo"))
        kb = lambda k: int(info[k].split()[0]) * 1024
        return {"total": kb("MemTotal"), "free": kb("MemAvailable")}
    except OSError:
        pass
    try:
        total = int(subprocess.run(["sysctl", "-n", "hw.memsize"], capture_output=True, text=True).stdout)
        return {"total": total, "free": total // 2}
    except (OSError, ValueError):
        return {"total": 0, "free": 0}


def hardware():
    g = gpus()
    return {"gpus": g, "vram_total": sum(x["total"] for x in g),
            "vram_free": sum(x["free"] for x in g), "ram": ram()}


# ---------------------------------------------------------------- model shape

def _prod(dims):
    n = 1
    for d in dims:
        n *= d
    return n


def diffusion_family(header):
    """The image/video family of a diffusion model's weights (stable-diffusion.cpp), from tensor names,
    since most of these GGUFs carry no metadata. None for llama.cpp models."""
    names = [t["name"].removeprefix("model.diffusion_model.") for t in header["tensors"]]
    if not names or any(n.startswith("blk.") for n in names[:50]):
        return None
    has = lambda p: any(n.startswith(p) for n in names)
    if has("cap_embedder.") and has("context_refiner."):
        return "z_image"
    if has("double_blocks.") and has("single_blocks.") and not has("distilled_guidance_layer.") \
            and not has("double_stream_modulation"):
        return "flux"
    if has("txt_norm.") and has("img_in.") and has("transformer_blocks."):
        return "qwen_image"
    if has("joint_blocks."):
        return "sd3"
    if has("blocks.0.cross_attn."):
        pe = next((t for t in header["tensors"] if t["name"].endswith("patch_embedding.weight")), None)
        return "wan22_5b" if pe and 48 in pe["dims"] else "wan"
    return None


def describe(headers, total_size):
    """headers: [(gguf_header, file_size)] for the shards we have (maybe only the first).
    total_size: bytes of all shards. Returns the shape facts the planner needs."""
    meta = headers[0][0]["meta"]
    fam = diffusion_family(headers[0][0])
    if fam:                                   # stable-diffusion.cpp places its own weights
        params = sum(_prod(t["dims"]) for h, _ in headers for t in h["tensors"])
        return {"kind": "diffusion", "family": fam, "video": fam.startswith("wan"), "arch": fam,
                "task": "video" if fam.startswith("wan") else "image",
                "name": meta.get("general.name"), "n_ctx_train": 0, "total_bytes": total_size, "params": params,
                "types": sorted({t["type"] for h, _ in headers for t in h["tensors"]})}
    arch = meta.get("general.architecture", "?")
    g = lambda k, d=None: meta.get(f"{arch}.{k}", d)
    n_layer = int(g("block_count", 0) or 0)

    layer = [0] * n_layer
    expert = [0] * n_layer
    other, known, types, params, exp_params = 0, 0, set(), 0, 0
    for h, size in headers:
        known += size
        for t in h["tensors"]:
            types.add(t["type"])
            n = 1
            for d in t["dims"]:
                n *= d
            params += n
            if "_exps" in t["name"]:
                exp_params += n
        for name, b in gguf.tensor_sizes(h, size).items():
            m = _LAYER_RE.match(name)
            if m and int(m.group(1)) < n_layer:
                i = int(m.group(1))
                layer[i] += b
                if "_exps" in name:
                    expert[i] += b
            else:
                other += b
    stored = max((i + 1 for i, b in enumerate(layer) if b), default=n_layer)
    scale = total_size / known if known else 1          # missing shards: assume same proportions
    layer = [int(x * scale) for x in layer]
    expert = [int(x * scale) for x in expert]
    other = int(other * scale)

    # KV cache bytes per token (f16), summed over layers. An MTP head is extra blocks at the end:
    # it is not in the main cache, the draft context gets its own small one.
    nextn = int(g("nextn_predict_layers", 0) or 0)
    n_main = n_layer - nextn
    n_embd = g("embedding_length", 0) or 0
    n_head = g("attention.head_count", 0) or 0
    if isinstance(n_head, list):
        n_head = max(n_head) if n_head else 0
    hkv = g("attention.head_count_kv", n_head)
    hkv = hkv if isinstance(hkv, list) else [hkv] * n_layer
    hkv = [int(x or 0) for x in hkv] + [0] * max(0, n_layer - len(hkv))
    k_len = g("attention.key_length", n_embd // n_head if n_head else 0)
    v_len = g("attention.value_length", k_len)
    # sliding-window layers keep only the window (plus one batch), whatever the context
    swa_n = int(g("attention.sliding_window", 0) or 0)
    pat = g("attention.sliding_window_pattern")
    if not swa_n:
        swa = [False] * n_layer
    elif isinstance(pat, list):
        swa = [bool(x) for x in pat] + [False] * n_layer
    elif isinstance(pat, int) and pat > 1:
        swa = [(i + 1) % pat != 0 for i in range(n_layer)]
    else:
        swa = [False] * n_layer
    # hybrid models (linear/SSM + attention) only keep KV for every Nth layer
    every = g("full_attention_interval")
    attn = [((i + 1) % every == 0) if every else True for i in range(n_layer)]
    if g("attention.kv_lora_rank"):                      # MLA (DeepSeek-style): compressed latent, no V
        k_tok = (g("attention.kv_lora_rank") + (g("rope.dimension_count", 64) or 64)) * 2 * n_main
        v_tok = swa_tok = mtp_tok = 0
    else:
        full = [i for i in range(n_main) if attn[i] and hkv[i] and not swa[i]]
        k_tok = sum(hkv[i] * k_len * 2 for i in full)
        v_tok = sum(hkv[i] * v_len * 2 for i in full)
        swa_tok = sum(hkv[i] * (k_len + v_len) * 2 for i in range(n_main) if attn[i] and swa[i])
        mtp_tok = sum((hkv[i] or max(hkv)) * (k_len + v_len) * 2 for i in range(n_main, n_layer))

    # recurrent state (SSM / linear attention), fixed size per sequence, f32
    state = 0
    if g("ssm.state_size"):
        inner, d_state = g("ssm.inner_size", 0), g("ssm.state_size", 0)
        groups, conv = g("ssm.group_count", 1) or 1, g("ssm.conv_kernel", 4)
        n_rec = n_main - (n_main // every if every else 0)
        heads = g("ssm.time_step_rank", 0) or 0
        # gated delta net (Qwen3.5-style hybrids) keeps a d x d matrix per head
        s_bytes = heads * (inner // heads) ** 2 if heads and every else inner * d_state
        state = n_rec * (s_bytes + (conv - 1) * (inner + 2 * groups * d_state)) * 4

    # the input embedding table stays in system memory unless the output layer reuses it
    names = {t["name"] for h, _ in headers for t in h["tensors"]}
    embd_cpu = 0
    if "output.weight" in names:
        embd_cpu = int(gguf.tensor_sizes(headers[0][0], headers[0][1]).get("token_embd.weight", 0) * scale)

    tokens = meta.get("tokenizer.ggml.tokens")
    n_vocab = tokens["len"] if isinstance(tokens, dict) else len(tokens or [])
    pooling = int(g("pooling_type", 0) or 0)     # 1 mean, 2 cls, 3 last, 4 rank
    kind = ("speech" if meta.get("speech.task") else "decide" if g("decision.type") else "rerank" if pooling == 4
            else "embed" if pooling else "chat")
    return {
        "kind": kind,
        "task": meta.get("speech.task"),          # speech.cpp: synthesis, recognition, dialogue, ...
        "speech_requires": meta.get("speech.requires"),
        "sampling": {k[17:]: v for k, v in meta.items() if k.startswith("general.sampling.")},
        "arch": arch,
        "name": meta.get("general.name"),
        # weights are placed per stored block; a looped model (Inkling) runs some blocks more than once,
        # so it reports more layers (block_count, which sizes the KV cache) than it stores
        "n_layer": stored,
        "n_ctx_train": int(g("context_length", 4096) or 4096),
        "n_vocab": n_vocab,
        "n_embd": n_embd,
        "n_head": n_head,
        "k_per_token": k_tok,
        "v_per_token": v_tok,
        "kv_per_token": k_tok + v_tok,
        "swa_per_token": swa_tok,
        "swa_window": swa_n,
        "mtp_per_token": mtp_tok,
        "state_bytes": state,
        "embd_cpu": embd_cpu,
        "mtp": nextn,
        "layer_bytes": layer[:stored],
        "expert_bytes": expert[:stored],
        "other_bytes": other,
        "total_bytes": total_size,
        "moe": bool(g("expert_count", 0)),
        "params": int(params * scale),
        # active per word: all but the experts it doesn't pick
        "active_params": int((params - exp_params * (1 - (g("expert_used_count", 0) or 0) / (g("expert_count", 0) or 1))) * scale)
                         if g("expert_count", 0) else int(params * scale),
        "types": sorted(types),
    }


# ---------------------------------------------------------------- planning
# Checked against llama.cpp's own buffer report (Qwen3 0.6B, LFM3 Omni 2B, Bonsai 27B on an RTX 3080):
# KV, sliding-window KV and recurrent state are exact; the compute buffer is fitted with flash attention on.

KV_TYPES = ["f32", "f16", "bf16", "q8_0", "q5_1", "q5_0", "q4_1", "q4_0", "iq4_nl"]
KV_BYTES = {"f32": 4, "f16": 2, "bf16": 2, "q8_0": 34 / 32, "q5_1": 24 / 32, "q5_0": 22 / 32,
            "q4_1": 20 / 32, "q4_0": 18 / 32, "iq4_nl": 18 / 32, "pq2_0m": 36 / 128}       # bytes per cached element


def _compute_buf(shape, ctx, ubatch=512, fa=True):
    # measured on llama.cpp (Qwen3 0.6B, LFM2 3B, Qwen3.5 27B, EmbeddingGemma): linear in the batch,
    # ~56 bytes per embedding width per token, plus the f16 attention mask of one batch against the context
    per = 30 if shape.get("kind") in ("embed", "rerank") else 56
    b = ubatch * (per * (shape.get("n_embd") or 4096) + 2 * ctx)
    if not fa:                                   # attention scores for one batch against the whole context
        b += ubatch * ctx * (shape.get("n_head") or 32) * 4
    return int(b)


def plan(shape, ctx, hw, extra_bytes=0, moe_offload=True, s=None):
    """The VRAM bar shows only what sits on the GPU: experts or layers left in RAM don't fill it."""
    s = s or {}
    auto_mtp = s.get("mtp") is None and bool(shape.get("mtp")) and s.get("ngl") != 0
    if auto_mtp:
        base = _plan(shape, ctx, hw, extra_bytes, moe_offload, {**s, "mtp": False})
        drafted = _plan(shape, ctx, hw, extra_bytes, moe_offload, s) if base.get("mode") == "gpu" else None
        p = drafted if drafted and drafted.get("mode") == "gpu" else base
        p["mtp_enabled"] = bool(drafted and drafted.get("mode") == "gpu")
    else:
        p = _plan(shape, ctx, hw, extra_bytes, moe_offload, s)
        p["mtp_enabled"] = bool(shape.get("mtp")) and s.get("mtp", True) is not False and s.get("ngl") != 0
    if p.get("mode") in ("moe", "partial"):
        p["fixed"] = max(0, int(p["gpu_bytes"] - p["per_token"] * p["ctx"]))
    # what lives in RAM: weights left off the GPU, and the cache when it's kept there
    p["cpu_bytes"] = int(p["weights"] if p["mode"] == "cpu" else max(0, p["vram_need"] - p["gpu_bytes"])) \
        + (p["kv_bytes"] if (s or {}).get("kv_gpu") is False else 0)
    return p


def _plan(shape, ctx, hw, extra_bytes=0, moe_offload=True, s=None):
    """Place the model. `s` holds the load settings that change memory:
    kv / kv_v (cache types), ngl, n_cpu_moe, kv_gpu, ubatch, fa, mtp.
    Returns ngl / n_cpu_moe / mode and byte counts; vram_need(ctx) = fixed + per_token * ctx."""
    s = s or {}
    kb = KV_BYTES.get(s.get("kv") or "f16", 2) / 2
    vb = KV_BYTES.get(s.get("kv_v") or s.get("kv") or "f16", 2) / 2
    ub = int(s.get("ubatch") or 512)
    fa = s.get("fa") != "off"
    mtp = bool(shape.get("mtp")) and s.get("mtp", True) is not False and s.get("ngl") != 0
    kv_tok = shape.get("k_per_token", shape["kv_per_token"] / 2) * kb + shape.get("v_per_token", shape["kv_per_token"] / 2) * vb
    if mtp:
        kv_tok += shape.get("mtp_per_token", 0) * (kb + vb) / 2
    kv_fixed = shape.get("swa_per_token", 0) * (kb + vb) / 2 * (shape.get("swa_window", 0) + ub)
    state = shape.get("state_bytes", 0) * (3 if mtp else 1)     # speculative drafts keep rollback copies
    compute = _compute_buf(shape, ctx, ub, fa) * (1.8 if mtp else 1)   # the draft has its own graph
    cmp_tok = ub * 2 * (1.8 if mtp else 1)
    pr = shape.get("probe")
    if pr:      # llama.cpp's own projection (f16 cache, 512 batch): cache and state, compute buffer
        q = (kb + vb) / 2
        kv_tok = pr["kv_b"] * q + (shape.get("mtp_per_token", 0) * q if mtp else 0)
        kv_fixed, state = pr["kv_a"] * q, shape.get("state_bytes", 0) * (2 if mtp else 0)
        cmp_tok = pr["cmp_b"] * ub / 512 * (1.8 if mtp else 1)
        compute = pr["cmp_a"] * ub / 512 * (1.8 if mtp else 1) + cmp_tok * ctx \
            + (0 if fa else ub * ctx * (shape.get("n_head") or 32) * 4)
    kv_gpu = s.get("kv_gpu", True) is not False
    kv = int(kv_tok * ctx + kv_fixed)

    vram, ram_free = hw["vram_free"], hw["ram"]["free"]
    nl = shape["n_layer"]
    weights = shape["total_bytes"] + extra_bytes - shape.get("embd_cpu", 0)
    gpu_kv = kv if kv_gpu else 0
    need = weights + state + gpu_kv + compute + GPU_OVERHEAD
    per_token = (kv_tok if kv_gpu else 0) + cmp_tok + (0 if fa else ub * (shape.get("n_head") or 32) * 4)
    base = {"ctx": ctx, "vram_need": int(need), "kv_bytes": kv, "weights": weights,
            "vram_free": vram, "vram_total": hw["vram_total"], "ram_free": ram_free,
            "per_token": per_token, "fixed": int(need - per_token * ctx)}
    ngl, cpu_moe = s.get("ngl"), s.get("n_cpu_moe")
    layers = sum(shape["layer_bytes"])
    layer = layers / nl if nl else 0
    per_layer = layer + (gpu_kv + state) / max(nl, 1)
    over = compute + GPU_OVERHEAD + weights - layers        # output layer and the rest stay on the GPU

    if not hw["gpus"] or ngl == 0:
        return {**base, "mode": "cpu", "ngl": 0, "n_cpu_moe": 0, "gpu_bytes": 0,
                "fits": weights + kv < ram_free}
    if ngl is not None and ngl < nl:
        gpu_bytes = int(ngl * per_layer + over)
        return {**base, "mode": "partial", "ngl": ngl, "n_cpu_moe": 0, "gpu_bytes": gpu_bytes,
                "fits": gpu_bytes <= vram and weights - ngl * layer < ram_free}
    if cpu_moe is not None and shape["moe"]:
        cpu_bytes = sum(shape["expert_bytes"][:cpu_moe])        # --n-cpu-moe N: the first N layers
        return {**base, "mode": "moe" if cpu_moe else "gpu", "ngl": 999, "n_cpu_moe": cpu_moe,
                "gpu_bytes": int(need - cpu_bytes), "fits": need - cpu_bytes <= vram and cpu_bytes < ram_free}
    if need <= vram:
        return {**base, "mode": "gpu", "ngl": 999, "n_cpu_moe": 0, "gpu_bytes": int(need), "fits": True}

    budget = vram - compute - GPU_OVERHEAD
    # MoE: keep attention/dense parts on GPU, push expert weights of some layers to CPU
    if shape["moe"] and moe_offload:
        dense = weights + state - sum(shape["expert_bytes"])
        room = budget - dense - gpu_kv
        if room >= 0:
            on, k = 0, 0                            # the GPU keeps the last layers' experts, the CPU the first
            for e in reversed(shape["expert_bytes"]):
                if on + e > room:
                    break
                on, k = on + e, k + 1
            cpu_bytes = sum(shape["expert_bytes"]) - on
            return {**base, "mode": "moe", "ngl": 999, "n_cpu_moe": nl - k,
                    "gpu_bytes": int(dense + gpu_kv + on + compute + GPU_OVERHEAD), "fits": cpu_bytes < ram_free}
    # dense: offload whole layers
    ngl = max(0, min(nl, int((vram - over) // per_layer))) if per_layer else 0
    gpu_bytes = int(ngl * per_layer + over)
    return {**base, "mode": "partial" if ngl else "cpu", "ngl": ngl, "n_cpu_moe": 0,
            "gpu_bytes": gpu_bytes if ngl else 0, "fits": weights - ngl * layer < ram_free}


def auto_ctx(shape, hw, extra_bytes=0, s=None):
    """Largest standard context (<= training ctx, <= AUTO_CTX_MAX) that keeps the model fully on GPU,
    else the smallest reasonable one."""
    s = {k: v for k, v in (s or {}).items() if k not in ("ngl", "n_cpu_moe")}
    top = min(shape["n_ctx_train"], AUTO_CTX_MAX)
    steps = [c for c in CTX_STEPS if c <= top] or [top]
    for c in steps:
        if plan(shape, c, hw, extra_bytes, s=s)["mode"] == "gpu":
            return c
    return min(8192, top)
