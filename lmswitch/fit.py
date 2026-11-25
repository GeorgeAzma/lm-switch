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

def describe(headers, total_size):
    """headers: [(gguf_header, file_size)] for the shards we have (maybe only the first).
    total_size: bytes of all shards. Returns the shape facts the planner needs."""
    meta = headers[0][0]["meta"]
    arch = meta.get("general.architecture", "?")
    g = lambda k, d=None: meta.get(f"{arch}.{k}", d)
    n_layer = int(g("block_count", 0) or 0)

    layer = [0] * n_layer
    expert = [0] * n_layer
    other, known, types = 0, 0, set()
    for h, size in headers:
        known += size
        for t in h["tensors"]:
            types.add(t["type"])
        for name, b in gguf.tensor_sizes(h, size).items():
            m = _LAYER_RE.match(name)
            if m and int(m.group(1)) < n_layer:
                i = int(m.group(1))
                layer[i] += b
                if "_exps" in name:
                    expert[i] += b
            else:
                other += b
    scale = total_size / known if known else 1          # missing shards: assume same proportions
    layer = [int(x * scale) for x in layer]
    expert = [int(x * scale) for x in expert]
    other = int(other * scale)

    # KV cache bytes per token (f16), summed over layers
    n_embd = g("embedding_length", 0) or 0
    n_head = g("attention.head_count", 0) or 0
    if isinstance(n_head, list):
        n_head = max(n_head) if n_head else 0
    hkv = g("attention.head_count_kv", n_head)
    hkv = hkv if isinstance(hkv, list) else [hkv] * n_layer
    k_len = g("attention.key_length", n_embd // n_head if n_head else 0)
    v_len = g("attention.value_length", k_len)
    if g("attention.kv_lora_rank"):                      # MLA (DeepSeek-style): compressed KV
        per_layer = (g("attention.kv_lora_rank") + (g("rope.dimension_count", 64) or 64)) * 2
        kv_tok = per_layer * n_layer
    else:
        # hybrid models (linear/SSM + attention) only keep KV for every Nth layer
        every = g("full_attention_interval")
        attn = [((i + 1) % every == 0) if every else True for i in range(n_layer)]
        kv_tok = sum(int(h or 0) * (k_len + v_len) * 2 for h, a in zip(hkv[:n_layer], attn) if a)

    # recurrent state (SSM / linear attention), fixed size per sequence, f32
    state = 0
    if g("ssm.state_size"):
        inner, d_state = g("ssm.inner_size", 0), g("ssm.state_size", 0)
        groups, conv = g("ssm.group_count", 1) or 1, g("ssm.conv_kernel", 4)
        every = g("full_attention_interval")
        n_rec = n_layer - (n_layer // every if every else 0)
        state = n_rec * (inner * d_state + (conv - 1) * (inner + 2 * groups * d_state)) * 4

    tokens = meta.get("tokenizer.ggml.tokens")
    n_vocab = tokens["len"] if isinstance(tokens, dict) else len(tokens or [])
    pooling = int(g("pooling_type", 0) or 0)     # 1 mean, 2 cls, 3 last, 4 rank
    kind = ("decide" if g("decision.type") else "rerank" if pooling == 4 else "embed" if pooling else "chat")
    return {
        "kind": kind,
        "sampling": {k[17:]: v for k, v in meta.items() if k.startswith("general.sampling.")},
        "arch": arch,
        "name": meta.get("general.name"),
        "n_layer": n_layer,
        "n_ctx_train": int(g("context_length", 4096) or 4096),
        "n_vocab": n_vocab,
        "kv_per_token": kv_tok,
        "state_bytes": state,
        "mtp": int(g("nextn_predict_layers", 0) or 0),
        "layer_bytes": layer,
        "expert_bytes": expert,
        "other_bytes": other,
        "total_bytes": total_size,
        "moe": bool(g("expert_count", 0)),
        "types": sorted(types),
    }


# ---------------------------------------------------------------- planning

_CTX_COMPUTE = 4096          # compute-buffer bytes per context token


def _compute_buf(shape, ctx):
    # logits + activations for a 512-token batch; grows slowly with context
    logits = 0 if shape.get("kind") in ("embed", "rerank") else 512 * shape["n_vocab"] * 4
    return logits + _CTX_COMPUTE * ctx + 128 * MB


KV_BYTES = {"f16": 2, "q8_0": 34 / 32, "q4_0": 18 / 32}     # bytes per cached element


def plan(shape, ctx, hw, extra_bytes=0, moe_offload=True, kv_type="f16", ngl=None):
    """Decide how to place the model. Returns dict with ngl / n_cpu_moe / mode / byte counts.
    `ngl` forces that many layers on the GPU."""
    if kv_type != "f16":
        shape = {**shape, "kv_per_token": int(shape["kv_per_token"] * KV_BYTES.get(kv_type, 2) / 2)}
    vram, ram_free = hw["vram_free"], hw["ram"]["free"]
    nl = shape["n_layer"]
    kv = shape["kv_per_token"] * ctx
    weights = shape["total_bytes"] + extra_bytes + shape.get("state_bytes", 0)
    need = weights + kv + _compute_buf(shape, ctx) + GPU_OVERHEAD
    # need(ctx) = fixed + per_token * ctx, so the UI can redraw fit live while a context is dragged
    per_token = shape["kv_per_token"] + _CTX_COMPUTE
    base = {"ctx": ctx, "vram_need": need, "kv_bytes": kv, "weights": weights,
            "vram_free": vram, "vram_total": hw["vram_total"], "ram_free": ram_free,
            "per_token": per_token, "fixed": need - per_token * ctx}

    if not hw["gpus"] or ngl == 0:
        return {**base, "mode": "cpu", "ngl": 0, "n_cpu_moe": 0, "gpu_bytes": 0,
                "fits": weights + kv < ram_free}
    if ngl is not None and ngl < nl:
        per = (sum(shape["layer_bytes"]) / nl if nl else 0) + kv / max(nl, 1)
        gpu_bytes = int(ngl * per) + _compute_buf(shape, ctx) + GPU_OVERHEAD
        return {**base, "mode": "partial", "ngl": ngl, "n_cpu_moe": 0, "gpu_bytes": gpu_bytes,
                "fits": gpu_bytes <= vram and weights - ngl * per < ram_free}
    if need <= vram:
        return {**base, "mode": "gpu", "ngl": 999, "n_cpu_moe": 0, "gpu_bytes": need, "fits": True}

    budget = vram - _compute_buf(shape, ctx) - GPU_OVERHEAD
    # MoE: keep attention/dense parts on GPU, push expert weights of some layers to CPU
    if shape["moe"] and moe_offload:
        dense = weights - sum(shape["expert_bytes"])
        room = budget - dense - kv
        if room >= 0:
            on_gpu, k = 0, 0
            for e in shape["expert_bytes"]:
                if on_gpu + e > room:
                    break
                on_gpu, k = on_gpu + e, k + 1
            cpu_bytes = sum(shape["expert_bytes"][k:])
            return {**base, "mode": "moe", "ngl": 999, "n_cpu_moe": nl - k,
                    "gpu_bytes": dense + kv + on_gpu + vram - budget, "fits": cpu_bytes < ram_free}
    # dense: offload whole layers
    per = (sum(shape["layer_bytes"]) / nl if nl else 0) + kv / max(nl, 1)
    ngl = max(0, min(nl, int(budget // per))) if per else 0
    gpu_bytes = int(ngl * per) + _compute_buf(shape, ctx) + GPU_OVERHEAD
    cpu_bytes = weights - int(ngl * per - ngl * kv / max(nl, 1))
    return {**base, "mode": "partial" if ngl else "cpu", "ngl": ngl, "n_cpu_moe": 0,
            "gpu_bytes": gpu_bytes if ngl else 0, "fits": cpu_bytes < ram_free}


def auto_ctx(shape, hw, extra_bytes=0, kv_type="f16"):
    """Largest standard context (<= training ctx, <= AUTO_CTX_MAX) that keeps the model fully on GPU,
    else the smallest reasonable one."""
    top = min(shape["n_ctx_train"], AUTO_CTX_MAX)
    steps = [c for c in CTX_STEPS if c <= top] or [top]
    for c in steps:
        if plan(shape, c, hw, extra_bytes, kv_type=kv_type)["mode"] == "gpu":
            return c
    return min(8192, top)
