"""The app state: config, forks, model library, and the one running llama-server."""
import collections
import re
import json
import os
import socket
import subprocess
import threading
import shutil
import time
import urllib.request

from . import fit, forks, gguf, hf

MAINLINE = {"url": "https://github.com/ggml-org/llama.cpp", "ref": "master"}

# per-model settings. Load settings restart the server; request settings are filled into
# requests that leave them out, so every client gets them without a restart.
LOAD_KEYS = ("vision_q", "fork", "ctx", "args", "ngl", "n_cpu_moe", "kv", "kv_v", "kv_gpu", "fa", "batch", "ubatch",
             "threads", "mmap", "mlock", "mtp", "mtp_n_max", "vision", "draft")
REQUEST_KEYS = ("temperature", "top_p", "top_k", "min_p", "repeat_penalty", "presence_penalty",
                "max_tokens", "seed", "system", "thinking", "thinking_budget", "width", "height", "steps", "cfg")


class App:
    def __init__(self, home):
        self.home = os.path.abspath(home)
        self.cfg_path = os.path.join(self.home, "config.json")
        self.cfg = {"host": "127.0.0.1", "port": 4545,
                    "model_dirs": [os.path.join(self.home, "models")],
                    "forks": {"llama.cpp": dict(MAINLINE)}, "models": {}}
        if os.path.exists(self.cfg_path):
            with open(self.cfg_path) as f:
                self.cfg.update(json.load(f))
        self.save()
        os.makedirs(self.cfg["model_dirs"][0], exist_ok=True)
        self.forks = collections.OrderedDict(
            (n, forks.Fork(os.path.join(self.home, "forks"), n, c)) for n, c in self.cfg["forks"].items())
        self.downloads = hf.Downloads(self.cfg["model_dirs"][0], os.path.join(self.home, "downloads.json"))
        self.runner = Runner(self)
        self._headers = {}       # path -> (mtime, header)
        self._remote = {}        # (repo, file) -> header
        self._probe_path = os.path.join(self.home, "probes.json")
        try:
            with open(self._probe_path) as f:
                self._probes = json.load(f)        # llama.cpp's own memory projections, per model and engine
        except (OSError, ValueError):
            self._probes = {}
        self._probing, self._probe_lock = set(), threading.Lock()
        self.ocr = {}            # model id -> OCR family, so a picture alone gets the words it expects
        self._q4_jobs = {}       # projector path -> "making" | "failed: ..."
        self.trash = {}          # token -> (moved paths, restore fn)
        shutil.rmtree(os.path.join(self.home, "trash"), ignore_errors=True)
        self._hw = (0, None)

    def save(self):
        os.makedirs(self.home, exist_ok=True)
        with open(self.cfg_path, "w") as f:
            json.dump(self.cfg, f, indent=2)

    def hardware(self, fresh=False):
        """Free VRAM counts what our own llama-server holds, since it is freed before a switch."""
        if fresh or time.time() - self._hw[0] > 3:
            hw = fit.hardware()
            mine = (self.runner.current or {}).get("vram_used", 0)
            hw["vram_free"] = min(hw["vram_total"], hw["vram_free"] + mine)
            hw["vram_ours"] = mine
            self._hw = (time.time(), hw)
        return self._hw[1]

    # ------------------------------------------------------------ trash (undoable deletes)
    def _trash(self, paths, restore_cfg):
        token = f"{time.time_ns()}"
        moved = []
        for p in paths:
            dst = os.path.join(self.home, "trash", token, f"{len(moved)}_{os.path.basename(p)}")
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            os.replace(p, dst)
            moved.append((p, dst))
        self.trash[token] = (moved, restore_cfg)
        return token

    def restore(self, token):
        moved, restore_cfg = self.trash.pop(token)
        for src, dst in moved:
            os.makedirs(os.path.dirname(src), exist_ok=True)
            os.replace(dst, src)
        restore_cfg()
        self.save()

    # ------------------------------------------------------------ forks
    def add_fork(self, name, url, ref="", cmake_args=None, server_args=None):    # no ref: the repo's default branch
        c = {"url": url, "ref": ref or "HEAD"}
        if cmake_args:
            c["cmake_args"] = cmake_args
        if server_args:
            c["server_args"] = server_args
        self.cfg["forks"][name] = c
        self.save()
        f = self.forks[name] = forks.Fork(os.path.join(self.home, "forks"), name, c)
        f.install()
        return f

    def remove_fork(self, name):
        if self.runner.current and self.runner.current["fork"] == name:
            self.runner.stop()
        f = self.forks.pop(name)
        c = self.cfg["forks"].pop(name)
        self.save()

        def back():
            self.cfg["forks"][name] = c
            self.forks[name] = forks.Fork(os.path.join(self.home, "forks"), name, c)
        return self._trash([f.dir] if os.path.isdir(f.dir) else [], back)

    def pick_fork(self, shape, override=None):
        """The first built fork (in list order, mainline first) whose source knows this architecture
        and every tensor type in the file. Returns (fork|None, explanation)."""
        kind = shape.get("kind")
        if kind in ("speech", "diffusion"):            # its own engine: any built one runs it
            f = next((f for f in self.forks.values() if f.ready and f.kind == kind), None)
            if f:
                return f, "auto"
            building = [f.name for f in self.forks.values() if f.status == "working"]
            return None, (f"waiting for {', '.join(building)} to finish building" if building
                          else f"runs on {'speech.cpp' if kind == 'speech' else 'stable-diffusion.cpp'}, which isn't added yet")
        if override:
            f = self.forks.get(override)
            if not f or not f.ready:
                return None, f"pinned fork '{override}' is not built"
            return f, "pinned"
        for f in self.forks.values():
            if f.supports(shape["arch"], shape["types"]):
                return f, "auto"
        knows = [f.name for f in self.forks.values() if shape["arch"] in f.info.get("archs", [])]
        if knows:
            return None, f"'{shape['arch']}' is in {', '.join(knows)} but its quant types are not; try updating"
        building = [f.name for f in self.forks.values() if f.status == "working"]
        if building:
            return None, f"waiting for {', '.join(building)} to finish building"
        if not any(f.ready for f in self.forks.values()):
            return None, "no llama.cpp engine is built yet"
        return None, f"no engine supports '{shape['arch']}' yet: update llama.cpp or add a fork that does"

    # ------------------------------------------------------------ measured memory
    PROBE_CTX = (4096, 16384)

    def probe(self, path, fork, wait=False):
        """What llama.cpp itself projects for this model's cache and compute buffer, at two contexts
        (f16 cache, 512 batch). New architectures break any formula; this is read, not guessed.
        Returns {kv_a, kv_b, cmp_a, cmp_b} (bytes = a + b * ctx) or None while unknown."""
        if not fork or not fork.ready or not fork.has_flag("--fit") or not self.hardware()["gpus"]:
            return None
        key = f"{path}|{os.path.getsize(path)}|{fork.name}|{fork.info.get('commit')}"
        if key in self._probes:
            return self._probes[key]
        if not wait:
            with self._probe_lock:
                if key in self._probing:
                    return None
                self._probing.add(key)
            threading.Thread(target=lambda: self._probe(key, path, fork), daemon=True).start()
            return None
        return self._probe(key, path, fork)

    def _probe(self, key, path, fork):
        pts = []
        try:
            for c in self.PROBE_CTX:
                args = [fork.info["server"], "-m", path, "-c", str(c), "-ngl", "999", "-ub", "512", "-b", "512",
                        "-fa", "on", "--parallel", "1", "--port", "1", "-lv", "4", "--fit", "on"]
                if fork.has_flag("--no-op-offload"):
                    args.append("--no-op-offload")
                p = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                     errors="replace", creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                row, t0 = None, time.time()
                try:
                    for line in p.stdout:
                        # | - CUDA0 (RTX 3080) | total = free + (self = model + context + compute) + unaccounted |
                        if "memory_breakdown_print" in line and "CUDA" in line and "(" in line.split("|")[-3]:
                            nums = [int(x) for x in __import__("re").findall(r"\d+", line.split("|")[-2])]
                            if len(nums) >= 6:
                                row = nums
                                break
                        if "exiting" in line or time.time() - t0 > 60:
                            break
                finally:
                    p.kill()
                    p.wait()
                if not row:
                    return None
                # total = free + ( self = model + context + compute ) + unaccounted
                pts.append((c, row[4] << 20, row[5] << 20))
            (c0, k0, m0), (c1, k1, m1) = pts
            kb, mb = (k1 - k0) / (c1 - c0), (m1 - m0) / (c1 - c0)
            r = {"kv_a": int(k0 - kb * c0), "kv_b": kb, "cmp_a": int(m0 - mb * c0), "cmp_b": mb}
            self._probes[key] = r
            with open(self._probe_path, "w") as f:
                json.dump(self._probes, f)
            return r
        except Exception:  # noqa: BLE001 - no projection: the formula stands
            return None
        finally:
            self._probing.discard(key)

    # ------------------------------------------------------------ smaller vision
    def projector(self, m):
        """The projector a load uses: the Q4_0 copy once it's made, if that's what the model asks for."""
        p = m.get("projector")
        if p and self.cfg["models"].get(m["id"], {}).get("vision_q") == "q4_0":
            q = self._q4_path(p)
            if os.path.exists(q):
                return q
            self.make_q4(p)
        return p

    def _q4_path(self, p):
        name = os.path.splitext(os.path.basename(p))[0]
        return os.path.join(self.home, "derived", f"{name}-{os.path.getsize(p)}-Q4_0.gguf")

    def ocr_family(self, m):
        """Which OCR family a model is, by its projector, or by its name when the projector is a general one."""
        try:
            pt = self._header(m["projector"])["meta"].get("clip.projector_type") or ""
        except Exception:  # noqa: BLE001
            pt = ""
        if pt in OCR_ASK and pt not in ("hunyuanvl", "glm"):
            return pt
        name = os.path.basename(m["files"][0]).lower()
        if not re.search(r"ocr", name):
            return None
        if "hunyuan" in name: return "hunyuanvl"
        if "glm" in name: return "glm"
        if "nanonets" in name: return "nanonets"
        return pt if pt in OCR_ASK else "ocr"

    def projector_types(self, p):
        """The precision most of the projector's weights are stored in, e.g. 'Q8_0', 'F16'."""
        try:
            ts = self._header(p)["tensors"]
        except Exception:  # noqa: BLE001
            return None
        names = {0: "F32", 1: "F16", 2: "Q4_0", 8: "Q8_0", 30: "BF16"}
        big = collections.Counter(t["type"] for t in ts if len(t["dims"]) >= 2)
        return names.get(big.most_common(1)[0][0], "other") if big else None

    def make_q4(self, p):
        """Quantize a projector to Q4_0 in the background with llama-quantize."""
        q = self._q4_path(p)
        if os.path.exists(q) or p in self._q4_jobs:
            return
        self._q4_jobs[p] = "making"

        def go():
            try:
                tool = next((t for f in self.forks.values() if f.ready and (t := f.quantizer())), None)
                if not tool:
                    raise RuntimeError("no build has llama-quantize")
                os.makedirs(os.path.dirname(q), exist_ok=True)
                r = subprocess.run([tool, "--allow-requantize", p, q + ".tmp", "Q4_0"], capture_output=True, text=True,
                                   errors="replace", creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                if r.returncode or not os.path.exists(q + ".tmp"):
                    raise RuntimeError((r.stdout + r.stderr).strip().splitlines()[-1:] or ["failed"])
                os.replace(q + ".tmp", q)
                self._q4_jobs.pop(p, None)
                c = self.runner.current                   # the running model switches to the small copy
                if c and c["sig"] != self.runner.sig(c["model"]):
                    _quiet(self.runner.load, c["model"])
            except Exception as e:  # noqa: BLE001
                self._q4_jobs[p] = f"failed: {e}"
                try:
                    os.remove(q + ".tmp")
                except OSError:
                    pass
        threading.Thread(target=go, daemon=True).start()

    # ------------------------------------------------------------ models
    def _header(self, path):
        m = os.path.getmtime(path)
        c = self._headers.get(path)
        if not c or c[0] != m:
            c = self._headers[path] = (m, gguf.read_file_header(path))
        return c[1]

    def scan(self):
        """{id: model} for every complete GGUF in the model dirs."""
        found = {}
        for root in self.cfg["model_dirs"]:
            for d, subdirs, names in os.walk(root):
                if ".parts" in subdirs:               # a diffusion model's encoders and VAE: shown with it
                    subdirs.remove(".parts")
                ggufs = sorted(n for n in names if n.lower().endswith(".gguf"))
                proj = [n for n in ggufs if gguf.is_projector(n)]
                draft = gguf.pick_drafter([n for n in ggufs if gguf.is_drafter(n)])
                for n in ggufs:
                    if gguf.is_projector(n) or gguf.is_adapter(n) or gguf.is_drafter(n):
                        continue
                    base, idx, count = gguf.shard_info(n)
                    if idx != 1:
                        continue
                    parts = [n] if count == 1 else [f"{base}-{i:05d}-of-{count:05d}.gguf" for i in range(1, count + 1)]
                    if not all(p in names for p in parts):
                        continue                      # still downloading
                    mid = base if base not in found else f"{os.path.basename(d)}/{base}"
                    found[mid] = {"id": mid, "dir": d, "files": [os.path.join(d, p) for p in parts],
                                  "projector": os.path.join(d, proj[0]) if proj else None,
                                  "drafter": os.path.join(d, draft) if draft else None}
        return found

    def model_info(self, m, hw=None, wait=False):
        hw = hw or self.hardware()
        s = self.cfg["models"].get(m["id"], {})
        try:
            heads = [(self._header(p), os.path.getsize(p)) for p in m["files"]]
        except Exception as e:  # noqa: BLE001
            return {**m, "error": f"unreadable GGUF: {e}", "settings": s}
        shape = fit.describe(heads, sum(sz for _, sz in heads))
        if shape["kind"] == "diffusion":
            parts = self.parts(shape["family"])
            shape["defaults"] = diffusion_defaults(shape["family"], os.path.basename(m["files"][0]))
            info = self.evaluate(shape, s, hw, sum(p["size"] for p in parts))
            info["caps"] = []                    # it makes pictures; it takes none in (caps are inputs)
            return {**m, **self.with_suggestion(info, self.repo_of(m)), "settings": s, "repo": self.repo_of(m),
                    "parts": parts, "projector_bytes": 0, "drafter_bytes": 0}
        proj = self.projector(m)
        extra = os.path.getsize(proj) if proj and s.get("vision", True) is not False else 0
        dr = int(os.path.getsize(m["drafter"]) * 1.3) if m.get("drafter") and s.get("draft") is not False else 0
        if dr and s.get("draft") is None:
            base = self.evaluate(shape, s, hw, extra, m["files"][0], wait)
            drafted = self.evaluate(shape, s, hw, extra + dr, m["files"][0], wait) if base["plan"]["mode"] == "gpu" else None
            if drafted and drafted["plan"]["mode"] == "gpu":
                info = drafted
                info["plan"]["draft_enabled"] = True
            else:
                info = base
                info["plan"]["draft_enabled"] = False
        else:
            info = self.evaluate(shape, s, hw, extra + dr, m["files"][0], wait)
        info["caps"] = self.caps(m, shape, self.forks.get(info["fork"]))
        if "image" in info["caps"] and (fam := self.ocr_family(m)):
            self.ocr[m["id"]] = fam
            info["ocr"] = True
        return {**m, **self.with_suggestion(info, self.repo_of(m)), "settings": s, "repo": self.repo_of(m),
                "projector_bytes": os.path.getsize(proj) if proj else 0,
                "projector_type": self.projector_types(m["projector"]) if m["projector"] else None,
                "projector_q4": (os.path.getsize(self._q4_path(m["projector"])) if os.path.exists(self._q4_path(m["projector"]))
                                 else int(os.path.getsize(m["projector"]) * 0.56)) if m["projector"] else 0,
                "vision_q_state": self._q4_jobs.get(m["projector"]) if m["projector"] else None,
                "drafter_bytes": os.path.getsize(m["drafter"]) if m.get("drafter") else 0}

    def parts(self, family):
        """A diffusion model's other files: [{flag, repo, path, file (None until downloaded), size}].
        A copy downloaded on its own (models/<repo>/<path>) counts as well."""
        out = []
        for flag, repo, path in DIFFUSION_PARTS.get(family, []):
            mine = os.path.join(self.cfg["model_dirs"][0], repo, path)
            local = next((p for p in (mine, self.downloads.part_path(repo, path)) if os.path.exists(p)), None)
            try:
                size = os.path.getsize(local) if local else hf.size(repo, path)
            except Exception:  # noqa: BLE001 - offline: the size shows once it's known
                size = 0
            out.append({"flag": flag, "repo": repo, "path": path, "file": local, "size": size})
        return out

    def fetch_parts(self, family, repo=None, paths=(), sizes=None):
        """Download a diffusion model's missing parts, with its own files if given, as one job."""
        missing = [{"repo": p["repo"], "path": p["path"], "size": p["size"]} for p in self.parts(family) if not p["file"]]
        if not missing and not paths:
            return None
        if not paths:
            jid = f"{missing[0]['repo']}/{missing[0]['path']}"
            j = self.downloads.jobs.get(jid)
            if j and j["status"] == "downloading":
                return jid
        return self.downloads.start(repo or missing[0]["repo"], list(paths), sizes or {}, parts=missing)

    def caps(self, m, shape, fork):
        """What the model takes and gives besides text. The running server's own report wins."""
        if shape.get("kind") == "speech":
            return {"dialogue": ["dialogue"], "synthesis": ["tts"], "recognition": ["asr"]}.get(shape.get("task"), [])
        live = self.runner.live_caps.get(m["id"])
        if live and live[0] == m["projector"]:    # what it reported, unless a projector came or went since
            return live[1]
        c = []
        if m["projector"]:
            try:
                pm = self._header(m["projector"])["meta"]
            except Exception:  # noqa: BLE001
                pm = {}
            has = lambda f: not fork or fork.has_feature(f)
            if pm.get("clip.has_vision_encoder"):
                c += ["image"] + (["video"] if has("input_video") and shutil.which("ffmpeg") else [])
            if pm.get("clip.has_audio_encoder") and has("input_audio"):
                c += ["audio"]
            if pm.get("clip.has_gen_audio_encoder"):
                c += ["speech"]
        if "audio" in c and fork and fork.has_feature("/v1/realtime"):
            c += ["voice"]
        return c

    def evaluate(self, shape, settings, hw, extra=0, path=None, wait=False):
        fork, why = self.pick_fork(shape, settings.get("fork"))
        if path:
            shape = {**shape, "probe": self.probe(path, fork, wait)}
        if shape.get("kind") == "diffusion":
            # stable-diffusion.cpp places its own weights (auto-fit): what doesn't fit waits in RAM and is
            # streamed in per step. Weights are every file; the light part is the work buffer for one picture.
            work = (3 << 30) if shape.get("video") else (3 << 29)
            weights = shape["total_bytes"] + extra
            need = weights + work + fit.GPU_OVERHEAD
            over = max(0, need - hw["vram_free"])
            p = {"ctx": 0, "auto_ctx": 0, "mode": "gpu" if not over else "partial", "ngl": 999, "n_cpu_moe": 0,
                 "gpu_bytes": need - over, "vram_need": need, "fixed": need, "per_token": 0, "weights": weights,
                 "kv_bytes": work, "cpu_bytes": over, "vram_free": hw["vram_free"], "ram_free": hw["ram"]["free"],
                 "fits": not over, "kv": "f16"}
            shape = {k: v for k, v in shape.items() if k != "types"}
            return {"shape": shape, "plan": p, "fork": fork.name if fork else None, "fork_reason": why, "kv_types": None}
        if shape.get("kind") == "speech":
            # speech.cpp places its own weights; a dialogue holds ~0.4 GB more for a 15 minute call
            need = shape["total_bytes"] + extra + (450 << 20 if shape.get("task") == "dialogue" else 0) + fit.GPU_OVERHEAD
            p = {"ctx": 0, "auto_ctx": 0, "mode": "gpu", "ngl": 999, "n_cpu_moe": 0, "gpu_bytes": need, "vram_need": need,
                 "fixed": need, "per_token": 0, "weights": shape["total_bytes"], "kv_bytes": 0, "cpu_bytes": 0,
                 "vram_free": hw["vram_free"], "ram_free": hw["ram"]["free"], "fits": need <= hw["vram_free"], "kv": "f16"}
            shape = {k: v for k, v in shape.items() if k not in ("layer_bytes", "expert_bytes", "types")}
            return {"shape": shape, "plan": p, "fork": fork.name if fork else None, "fork_reason": why, "kv_types": None}
        moe_ok = not fork or fork.has_flag("--n-cpu-moe")
        auto = fit.auto_ctx(shape, hw, extra, settings)
        gpu = lambda s, a: fit.plan(shape, settings.get("ctx") or a, hw, extra, moe_offload=moe_ok, s=s)["mode"] == "gpu"
        if not settings.get("kv") and not settings.get("kv_v") and shape.get("kind") == "chat" and \
                (auto < min(shape["n_ctx_train"], fit.AUTO_CTX_MAX) or not gpu(settings, auto)):
            # short on VRAM: an 8-bit cache holds twice the context at practically the same answers
            q8 = {**settings, "kv": "q8_0"}
            a8 = fit.auto_ctx(shape, hw, extra, q8)
            if a8 > auto or gpu(q8, a8) and not gpu(settings, auto):
                settings, auto = q8, a8
        p = fit.plan(shape, settings.get("ctx") or auto, hw, extra, moe_offload=moe_ok, s=settings)
        p["auto_ctx"], p["kv"] = auto, settings.get("kv") or "f16"
        shape = {k: v for k, v in shape.items() if k not in ("layer_bytes", "expert_bytes", "types")}
        return {"shape": shape, "plan": p, "fork": fork.name if fork else None, "fork_reason": why,
                "kv_types": fork.info.get("kv_types") if fork else None}

    def models(self):
        hw = self.hardware()
        return [self.model_info(m, hw) for m in self.scan().values()]

    def inspect_remote(self, repo, group):
        first = group["files"][0]
        key = (repo, first)
        if key not in self._remote:
            self._remote[key] = hf.remote_header(repo, first)
        head = self._remote[key]
        shape = fit.describe([(head, group["sizes"][first])], group["size"])
        extra = sum(p["size"] for p in self.parts(shape["family"])) if shape["kind"] == "diffusion" else 0
        return self.with_suggestion(self.evaluate(shape, {}, self.hardware(), extra), repo)

    def with_suggestion(self, info, repo):
        """No engine can run it: offer the llama.cpp fork the model card links to."""
        kind = info["shape"].get("kind")
        if not info.get("fork") and (repo or kind in ("speech", "diffusion")):
            known = {f.cfg["url"].rstrip("/").lower().removesuffix(".git"): f for f in self.forks.values()}
            links = [SPEECH_CPP] if kind == "speech" else [SD_CPP] if kind == "diffusion" else hf.fork_links(repo)
            for u in links:
                f = known.get(u.lower())
                if f:                                   # we have it, it just isn't built yet
                    info["pending_fork"] = {"name": f.name, "status": f.status, "progress": f.progress()}
                    info["fork_reason"] = f"{f.name} isn't built yet" if f.status != "working" else f"{f.name} is building"
                    break
                info["suggest_fork"] = {"url": u, "name": fork_name(u)}
                break
        return info

    def repo_of(self, m):
        """'owner/name' for models we downloaded (they live at <models>/<owner>/<name>/...)."""
        rel = os.path.relpath(m["dir"], self.cfg["model_dirs"][0]).replace("\\", "/").split("/")
        return "/".join(rel[:2]) if len(rel) >= 2 and not rel[0].startswith("..") else None

    def delete_model(self, mid):
        m = self.scan().get(mid)
        if not m:
            return
        if self.runner.current and self.runner.current["model"] == mid:
            self.runner.stop()
        settings = self.cfg["models"].pop(mid, None)
        self.save()

        def back():
            if settings:
                self.cfg["models"][mid] = settings
        return self._trash(m["files"], back)

    def set_model(self, mid, settings):
        """None (or empty) puts a setting back to its default."""
        s = self.cfg["models"].setdefault(mid, {})
        for k in LOAD_KEYS + REQUEST_KEYS:
            if k in settings:
                if settings[k] in (None, "", []):
                    s.pop(k, None)
                else:
                    s[k] = settings[k]
        if not s:
            self.cfg["models"].pop(mid)
        self.save()
        cur = self.runner.current
        if cur and cur["model"] == mid and cur["sig"] != self.runner.sig(mid):
            # a few quick changes restart the model once, after they settle
            if getattr(self, "_reload", None):
                self._reload.cancel()
            def again():
                c = self.runner.current
                if c and c["model"] == mid and c["sig"] != self.runner.sig(mid):
                    _quiet(self.runner.load, mid)
            self._reload = threading.Timer(1.2, again)
            self._reload.daemon = True
            self._reload.start()

    def request_defaults(self, mid, path, body):
        """Fill the model's request settings into a request that doesn't set them itself."""
        s = self.cfg["models"].get(mid, {})
        if not isinstance(body, dict):
            return body
        if path.startswith(("/v1/images/", "/sdcpp/v1/")):
            return image_defaults(s, path, body)
        anthropic = path.startswith("/v1/messages")
        ask = OCR_ASK.get(self.ocr.get(mid))
        if ask and (c := image_only(body)) is not None:
            c.append({"type": "text", "text": ask})
        for k in ("temperature", "top_p", "top_k", "min_p", "repeat_penalty", "presence_penalty", "seed"):
            if k in s and k not in body:
                body[k] = s[k]
        if "max_tokens" in s and "max_tokens" not in body and "max_completion_tokens" not in body:
            body["max_tokens"] = s["max_tokens"]
        if "thinking" in s:
            kw = body.setdefault("chat_template_kwargs", {})
            kw.setdefault("enable_thinking", bool(s["thinking"]))
        if "thinking_budget" in s and "thinking_budget_tokens" not in body and "reasoning_budget_tokens" not in body:
            body["thinking_budget_tokens"] = s["thinking_budget"]
        if s.get("system"):
            if anthropic and not body.get("system"):
                body["system"] = s["system"]
            elif not anthropic and isinstance(body.get("messages"), list) and \
                    not any(isinstance(m, dict) and m.get("role") in ("system", "developer") for m in body["messages"]):
                body["messages"] = [{"role": "system", "content": s["system"]}] + body["messages"]
        return body


# OCR models read a page and want their own words for it: given only a picture, they get these.
OCR_ASK = {
    "deepseekocr": "Free OCR.", "deepseekocr2": "Free OCR.",
    "paddleocr": "OCR:", "dots_ocr": "Extract the text content from this image.",
    "hunyuanvl": "Extract the text in the image.", "glm": "Text Recognition:",
    "minicpm_ocr_1_0": "OCR", "lightonocr": "", "ocr": "Read all the text in the image.", "nanonets": "Extract the text from the above document as if you were reading it naturally.",
}


def image_only(body):
    """The last user message carries a picture and no words."""
    msgs = body.get("messages")
    if not isinstance(msgs, list) or not msgs or not isinstance(msgs[-1], dict) or msgs[-1].get("role") != "user":
        return None
    c = msgs[-1].get("content")
    if not isinstance(c, list):
        return None
    pic = any(isinstance(x, dict) and x.get("type") in ("image_url", "image", "input_image") for x in c)
    words = any(isinstance(x, dict) and x.get("type") in ("text", "input_text") and (x.get("text") or "").strip() for x in c)
    return c if pic and not words else None


def image_defaults(s, path, body):
    """A picture request gets the model's size, steps, guidance and seed unless it sets them itself.
    The OpenAI route takes stable-diffusion.cpp's own fields as JSON inside the prompt."""
    if path.startswith("/sdcpp/"):                    # the native API: the fields themselves
        if "width" in s and "width" not in body:
            body["width"], body["height"] = s["width"], s.get("height", s["width"])
        sp = body.setdefault("sample_params", {})
        if "steps" in s:
            sp.setdefault("sample_steps", s["steps"])
        if "cfg" in s:
            sp.setdefault("guidance", {}).setdefault("txt_cfg", s["cfg"])
        if "seed" in s:
            body.setdefault("seed", s["seed"])
        return body
    if ("width" in s or "height" in s) and "size" not in body:
        body["size"] = f"{s.get('width', 1024)}x{s.get('height', 1024)}"
    prompt = body.get("prompt")
    if not isinstance(prompt, str) or "<sd_cpp_extra_args>" in prompt:
        return body
    extra = {}
    if "steps" in s:
        extra.setdefault("sample_params", {})["sample_steps"] = s["steps"]
    if "cfg" in s:
        extra.setdefault("sample_params", {})["guidance"] = {"txt_cfg": s["cfg"]}
    if "seed" in s:
        extra["seed"] = s["seed"]
    if extra:
        body["prompt"] = f"{prompt} <sd_cpp_extra_args>{json.dumps(extra)}</sd_cpp_extra_args>"
    return body


# A voice call (/v1/realtime) samples with the server's own defaults: no request carries them, so a model
# that talks gets its sampling settings on the command line (and changing them restarts it).
SAMPLING_FLAGS = {"temperature": "--temp", "top_p": "--top-p", "top_k": "--top-k", "min_p": "--min-p",
                  "repeat_penalty": "--repeat-penalty", "presence_penalty": "--presence-penalty", "seed": "--seed"}


def voice_sampling(s):
    return [a for k, f in SAMPLING_FLAGS.items() if k in s for a in (f, str(s[k]))]


SPEECH_CPP = "https://github.com/nyosegawa/speech.cpp"
SD_CPP = "https://github.com/leejet/stable-diffusion.cpp"

# What a diffusion model needs besides its own weights, per family (stable-diffusion.cpp's docs/models):
# (sd-server flag, repo, file). Text encoders at 4 bits, since the picture is the diffusion model's work;
# every source is ungated, so a download never stops for a login.
_AE = ("--vae", "Comfy-Org/z_image_turbo", "split_files/vae/ae.safetensors")
_CLIP_L = ("--clip_l", "comfyanonymous/flux_text_encoders", "clip_l.safetensors")
_T5 = ("--t5xxl", "city96/t5-v1_1-xxl-encoder-gguf", "t5-v1_1-xxl-encoder-Q4_K_M.gguf")
_UMT5 = ("--t5xxl", "city96/umt5-xxl-encoder-gguf", "umt5-xxl-encoder-Q4_K_M.gguf")
DIFFUSION_PARTS = {
    "z_image": [_AE, ("--llm", "unsloth/Qwen3-4B-Instruct-2507-GGUF", "Qwen3-4B-Instruct-2507-Q4_K_M.gguf")],
    "flux": [_AE, _CLIP_L, _T5],
    "qwen_image": [("--vae", "Comfy-Org/Qwen-Image_ComfyUI", "split_files/vae/qwen_image_vae.safetensors"),
                   ("--llm", "unsloth/Qwen2.5-VL-7B-Instruct-GGUF", "Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf")],
    "sd3": [_CLIP_L, ("--clip_g", "Comfy-Org/stable-diffusion-3.5-fp8", "text_encoders/clip_g.safetensors"), _T5,
            ("--tae", "madebyollin/taesd3", "diffusion_pytorch_model.safetensors")],
    "wan": [("--vae", "Comfy-Org/Wan_2.1_ComfyUI_repackaged", "split_files/vae/wan_2.1_vae.safetensors"), _UMT5],
    "wan22_5b": [("--vae", "Comfy-Org/Wan_2.2_ComfyUI_Repackaged", "split_files/vae/wan2.2_vae.safetensors"), _UMT5],
}


def diffusion_defaults(family, filename):
    """Steps, guidance and size the family's own recipe uses; distilled (turbo, schnell) models need few steps."""
    fast = any(w in filename.lower() for w in ("turbo", "schnell", "lightning", "distill"))
    steps, cfg = {"z_image": (9, 1) if fast else (20, 4), "flux": (4, 1) if fast else (20, 1), "qwen_image": (20, 2.5),
                  "sd3": (20, 4.5)}.get(family, (20, 5))
    w, h = (832, 480) if family.startswith("wan") else (1024, 1024)
    return {"steps": steps, "cfg": cfg, "width": w, "height": h}


def spec_on(v, plan, auto_key=None):
    """Speculative drafting: on/off if set, else on when every weight is on the GPU (experts on the
    CPU make each drafted word cost a full step: Inkling went 13.5 -> 1.8 tok/s)."""
    if v is not None:
        return bool(v)
    return plan.get(auto_key, plan["mode"] == "gpu") if auto_key else plan["mode"] == "gpu"


def load_sig(settings):
    return json.dumps({k: settings[k] for k in LOAD_KEYS if k in settings}, sort_keys=True)


def _quiet(fn, *a):
    try:
        fn(*a)
    except Exception:  # noqa: BLE001 - the error is recorded on the runner
        pass


def fork_name(url):
    owner, name = url.rstrip("/").split("/")[-2:]
    return f"{owner}-{name}" if name.lower() == "llama.cpp" else name


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Cancelled(Exception):
    """A load that gave way to a newer pick."""


def _normal_priority(proc):
    if os.name != "nt":
        return
    try:
        import ctypes
        k = ctypes.windll.kernel32
        h = k.OpenProcess(0x0200, False, proc.pid)          # PROCESS_SET_INFORMATION
        if h:
            k.SetPriorityClass(h, 0x20)                     # NORMAL_PRIORITY_CLASS
            k.CloseHandle(h)
    except Exception:  # noqa: BLE001
        pass


VISION_IDLE = 300


class Runner:
    """Exactly one llama-server at a time. Requests for another model wait for in-flight ones,
    then the server is swapped."""

    def __init__(self, app):
        self.app = app
        self.cond = threading.Condition()
        self.current = None      # {model, fork, proc, port, inflight, args, plan}
        self.loading = None
        self.error = None
        self.live_caps = {}      # model id -> modalities the server reported when it loaded
        self.media_at = {}       # model id -> when a request last brought an image or sound
        self.want = None         # the model last asked for: a load of any other one gives way to it
        self.log_path = os.path.join(app.home, "server.log")
        threading.Thread(target=self._guard_ram, daemon=True).start()

    RAM_FLOOR = 1 << 30          # below this much free RAM Windows starts swapping hard, then freezes

    def _guard_ram(self):
        """The safety net: a model that runs the machine out of RAM is stopped before Windows locks up."""
        while True:
            time.sleep(2)
            c = self.current
            if c and (c["plan"].get("cpu_bytes") or 0) > self.RAM_FLOOR and fit.ram()["free"] < self.RAM_FLOOR:
                with self.cond:
                    if self.current is c:
                        self._stop()
                        self.error = f"{c['model']}: stopped, RAM ran out"

    def public(self):
        c = self.current
        return {"loading": self.loading, "error": self.error,
                "current": c and {k: c[k] for k in ("model", "fork", "port", "inflight", "args", "plan", "vram_used")}}

    def log_tail(self, n=80):
        try:
            with open(self.log_path, encoding="utf-8", errors="replace") as f:
                return "".join(f.readlines()[-n:])
        except OSError:
            return ""

    def resolve(self, name):
        models = self.app.scan()
        if name in models:
            return name
        if self.current:                         # clients that send placeholder names
            return self.current["model"]
        if models:
            return next(iter(models))
        raise LookupError("no models downloaded yet")

    def vision(self, mid, media=False):
        """Whether the server should hold the model's projector. 'auto' loads it when a request
        brings an image or sound and lets it go once none has come for VISION_IDLE seconds."""
        m = self.app.scan().get(mid)
        v = self.app.cfg["models"].get(mid, {}).get("vision", True)
        if not m or not m["projector"] or v is False:
            return False
        if v != "auto":
            return True
        now = time.time()
        if media:
            self.media_at[mid] = now
        return now - self.media_at.get(mid, 0) < VISION_IDLE

    def sig(self, mid, media=False):
        """What the running server was started with; a change means a restart."""
        m = self.app.scan().get(mid) or {}
        draft = f"|{m['drafter']}" if m.get("drafter") else ""      # a drafter that arrives later restarts it
        s = self.app.cfg["models"].get(mid, {})
        talks = "voice" in (self.live_caps.get(mid) or (None, []))[1]
        return load_sig(s) + (f"|vision:{self.app.projector(m)}" if self.vision(mid, media) else "") + draft + \
            ("|" + " ".join(voice_sampling(s)) if talks else "")

    def acquire(self, name, pick=False, media=False):
        """Ensure `name` is loaded; returns its port. Must be paired with release(port).
        A pick (you chose a model) cuts off whatever the old server is doing, an open voice call included;
        an API request waits for it to finish."""
        mid = self.resolve(name)
        self.want = mid                          # the newest ask wins: a load of another model gives way
        with self.cond:
            while True:
                c = self.current
                want = self.sig(mid, media)
                if c and c["proc"].poll() is None and c["model"] == mid and c["sig"] == want:
                    break
                if pick and self.want != mid:     # you picked yet another model while this one waited
                    raise Cancelled(mid)
                if c and c["inflight"] and not pick:   # another model or old settings: let it finish
                    self.cond.wait()
                    continue
                self._start(mid)
                break
            self.current["inflight"] += 1
            return self.current["port"]

    def release(self, port):
        with self.cond:
            c = self.current
            if c and c["port"] == port:          # a request to a server since replaced counts for nothing
                c["inflight"] = max(0, c["inflight"] - 1)
            self.cond.notify_all()

    def load(self, mid):
        """Load the model you picked. Picking another while this one loads stops this load at once."""
        last = self.resolve(mid)
        if self.app.cfg.get("last") != last:
            self.app.cfg["last"] = last            # loaded first next time the app starts
            self.app.save()
        port = self.acquire(mid, pick=True)
        self.release(port)
        return port

    def stop(self):
        with self.cond:
            self._stop()

    def _stop(self):
        if not self.current:
            return
        p = self.current["proc"]
        self.current = None
        if p.poll() is None:
            p.terminate()
            try:
                p.wait(15)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()

    @staticmethod
    def default_args(fork, shape, plan, s=None):
        """Sensible defaults, each only if this build understands it, then the model's load settings."""
        s, a = s or {}, []
        kind = shape.get("kind")
        if fork.has_flag("--jinja") and kind == "chat":
            a += ["--jinja"]                         # use the model's own chat template (tools, reasoning)
        if fork.has_flag("--parallel"):
            a += ["--parallel", "1"]                 # one user: one slot, all KV for one conversation
        if (plan.get("n_cpu_moe") or plan.get("mode") == "partial") and fork.has_flag("--no-op-offload"):
            # otherwise prompt batches copy the CPU's weights into a GPU buffer: ~6 GB on Inkling 2,
            # VRAM better spent keeping more of the model there for every word
            a += ["--no-op-offload"]
        if kind in ("embed", "rerank"):
            # a whole input is embedded in one batch, so the batch is the longest input
            n = str(min(plan["ctx"], 8192))
            a += ["--rerank" if kind == "rerank" else "--embedding", "-b", n, "-ub", n]
        k = s.get("kv") or (plan.get("kv") if plan.get("kv") != "f16" else None)   # the plan may pick 8-bit when VRAM is short
        v = s.get("kv_v") or k
        if k and fork.has_flag("-ctk"):
            a += ["-ctk", k]
        if v and fork.has_flag("-ctv"):
            a += ["-ctv", v]
        s = dict(s)
        if v and v not in ("f16", "bf16", "f32"):
            s["fa"] = "on"                           # a quantized V cache needs flash attention
        for key, flag in (("fa", "-fa"), ("batch", "-b"), ("ubatch", "-ub"), ("threads", "-t")):
            if key in s and fork.has_flag(flag):
                a += [flag, str(s[key])]
        if s.get("kv_gpu") is False and fork.has_flag("--no-kv-offload"):
            a += ["--no-kv-offload"]
        mmap, mlock = s.get("mmap") is not False, s.get("mlock") is True
        if (not mmap or mlock) and fork.has_flag("--load-mode"):      # newer builds: one option
            a += ["--load-mode", ("mmap+mlock" if mmap else "mlock") if mlock else "none"]
        else:
            a += (["--no-mmap"] if not mmap and fork.has_flag("--no-mmap") else []) +                  (["--mlock"] if mlock and fork.has_flag("--mlock") else [])
        # drafts only pay when checking 4 words costs what 1 does: all weights on the GPU
        if spec_on(s.get("mtp"), plan, "mtp_enabled") and shape.get("mtp") and fork.has_feature("draft-mtp"):
            # built-in multi-token-prediction head: ~1.5x faster decode on GPU, same output
            a += ["--spec-type", "draft-mtp", "--spec-draft-n-max", str(s.get("mtp_n_max", 3)),
                  "--spec-draft-p-min", "0.1"]
            # The planner prices MTP's draft KV using the selected target K/V types.
            if k and fork.has_flag("-ctkd"):
                a += ["-ctkd", k]
            if v and fork.has_flag("-ctvd"):
                a += ["-ctvd", v]
        return a

    def _start(self, mid):
        # plan before stopping: free VRAM already counts back what the running server holds,
        # so there's no waiting for the driver to report it freed
        self.loading, self.error = mid, None
        prev = self.current and self.current["model"]
        stopped = False
        try:
            m = self.app.scan()[mid]
            info = self.app.model_info(m, self.app.hardware(fresh=True), wait=True)
            # everything that can refuse the load is checked first, so a model that can't load
            # never costs you the one that is running
            if "error" in info:
                raise RuntimeError(info["error"])
            fork = self.app.forks.get(info["fork"])
            if not fork and info.get("suggest_fork"):        # the card names an engine: get it now
                sug = info["suggest_fork"]
                self.app.add_fork(sug["name"], sug["url"])
                raise RuntimeError(f"building {sug['name']}, it loads once that's done")
            if not fork:
                raise RuntimeError(info["fork_reason"])
            plan, s = info["plan"], info["settings"]
            # weights copied into RAM can't be dropped when it runs short (no mmap, or locked): they must fit
            pinned = (plan.get("cpu_bytes") or 0) if s.get("mmap") is False or s.get("mlock") else \
                (plan.get("kv_bytes") or 0) if s.get("kv_gpu") is False else 0
            held = (self.current["plan"].get("cpu_bytes") or 0) if self.current else 0   # freed by the stop below
            free = fit.ram()["free"] + held
            if pinned + 3 * self.RAM_FLOOR > free:            # and room for everything else
                raise RuntimeError(f"needs {pinned / 2**30:.1f} GB of RAM, {free / 2**30:.1f} GB is free")
            kind = info["shape"].get("kind")
            if kind == "diffusion":
                missing = [p for p in info["parts"] if not p["file"]]
                if missing:                              # its encoders and VAE come first
                    self.app.fetch_parts(info["shape"]["family"])
                    raise RuntimeError("downloading " + ", ".join(os.path.basename(p["path"]) for p in missing))
            self._stop()
            stopped = True
            port = _free_port()
            speech = kind in ("speech", "diffusion")      # health at /v1/models
            cwd = None
            if kind == "diffusion":                      # stable-diffusion.cpp: the model and each of its parts
                d = info["shape"]["defaults"]
                args = [fork.info["server"], "--listen-ip", "127.0.0.1", "--listen-port", str(port),
                        "--model-dir", m["dir"], "--diffusion-model", m["files"][0]]
                for p in info["parts"]:
                    args += [p["flag"], p["file"]]
                # what API clients get when they don't say: the family's own recipe
                args += ["--steps", str(d["steps"]), "--cfg-scale", str(d["cfg"]), "--sampling-method", "euler",
                         "-W", str(d["width"]), "-H", str(d["height"])]
                args += fork.cfg.get("server_args", []) + s.get("args", [])
                cwd, vision = fork.dir, False            # its output/ and dgl/ folders stay out of the way
            elif kind == "speech":                       # speech.cpp: one command serves the file
                args = [fork.info["server"], "serve", m["files"][0], "--host", "127.0.0.1", "--port", str(port)]
                if info["shape"].get("task") == "dialogue":
                    args += ["--max-seconds", "900"]     # a call holds memory for its whole length: 15 min, not 60
                args += fork.cfg.get("server_args", []) + s.get("args", [])
                vision = False
            else:
                args = [fork.info["server"], "-m", m["files"][0], "--host", "127.0.0.1", "--port", str(port),
                        "-c", str(plan["ctx"]), "-ngl", str(plan["ngl"]), "--alias", mid]
                if plan["n_cpu_moe"]:
                    args += ["--n-cpu-moe", str(plan["n_cpu_moe"])]
                vision = self.vision(mid)
                if vision and fork.has_flag("--mmproj"):
                    args += ["--mmproj", self.app.projector(m)]
                # a drafter trained for this model guesses a few tokens ahead and the model checks them all at once:
                # faster answers, the same output. It takes the place of a built-in MTP head.
                draft = m.get("drafter") and spec_on(s.get("draft"), plan, "draft_enabled") and fork.has_flag("-md")
                if draft:
                    args += ["-md", m["drafter"], "-ngld", "999", "--spec-draft-n-max", str(s.get("mtp_n_max", 3))]
                args += self.default_args(fork, info["shape"], plan, {**s, "mtp": False} if draft else s)
                if "voice" in (info.get("caps") or []) and self.vision(mid):
                    args += voice_sampling(s)
                args += fork.cfg.get("server_args", []) + s.get("args", [])

            log = open(self.log_path, "w", encoding="utf-8")
            log.write(subprocess.list2cmdline(args) + "\n\n")
            log.flush()
            proc = subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT, cwd=cwd,
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)
                                    # loading reads gigabytes and repacks weights; below normal keeps the desktop smooth
                                    | getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0))
            deadline = time.time() + 900
            while True:
                if proc.poll() is not None:
                    raise RuntimeError("llama-server exited while loading:\n" + self.log_tail(25))
                if self.want and self.want != mid:      # you picked another model meanwhile
                    proc.kill()
                    proc.wait()
                    raise Cancelled(mid)
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/{'v1/models' if speech else 'health'}", timeout=2) as r:
                        if r.status == 200:
                            break
                except OSError:
                    pass
                if time.time() > deadline:
                    proc.kill()
                    raise RuntimeError("llama-server did not become ready in 15 minutes")
                if fit.ram()["free"] < self.RAM_FLOOR:
                    proc.kill()
                    proc.wait()
                    raise RuntimeError("stopped loading, RAM ran out")
                time.sleep(0.1)
            _normal_priority(proc)                       # loaded: answers at full speed
            used = int(plan.get("gpu_bytes") or 0)       # the plan matches llama.cpp's own report within ~15 MB
            self.live_caps.pop(mid, None)
            try:                                     # the server knows its modalities best
                if not vision and m["projector"]:
                    raise OSError("vision loads on demand")
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/v1/models", timeout=5) as r:
                    d = json.load(r)
                arch = next((x.get("architecture") for x in d.get("data", []) + d.get("models", [])
                             if isinstance(x, dict) and x.get("architecture")), None)
                if arch:
                    ins, outs = arch.get("input_modalities", []), arch.get("output_modalities", [])
                    c = [x for x in ("image", "video", "audio") if x in ins] + (["speech"] if "audio" in outs else [])
                    if "audio" in ins and fork.has_feature("/v1/realtime"):
                        c.append("voice")
                    self.live_caps[mid] = (m["projector"], c)
            except (OSError, ValueError):
                pass
            self.current = {"model": mid, "fork": fork.name, "proc": proc, "port": port, "inflight": 0,
                            "args": args, "plan": plan, "vram_used": used,
                            "sig": load_sig(s) + (f"|vision:{self.app.projector(m)}" if vision else "") + (f"|{m['drafter']}" if m.get("drafter") else "")
                            + ("|" + " ".join(voice_sampling(s)) if "voice" in (self.live_caps.get(mid) or (None, []))[1] else "")}
        except Cancelled:
            raise
        except Exception as e:
            self.error = f"{mid}: {e}"
            if stopped and prev and prev != mid and prev in self.app.scan():
                # it failed after the old model made room: bring that one back rather than leave nothing
                def back():
                    with self.cond:
                        if not self.current and not self.loading and self.want == mid:
                            err = self.error
                            try:
                                self._start(prev)
                            except Exception:  # noqa: BLE001
                                pass
                            self.error = err
                threading.Thread(target=back, daemon=True).start()
            raise
        finally:
            self.loading = None
