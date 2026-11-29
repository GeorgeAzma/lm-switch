"""llama.cpp forks: fetch source, build llama-server, and learn what each build supports.

Support is read straight from the fork's source, so nothing is hand-maintained:
  - architectures  <- src/llama-arch.cpp   { LLM_ARCH_X, "name" }
  - tensor types   <- ggml/include/ggml.h  GGML_TYPE_X = N
  - server flags   <- every "--flag" string in common/ and the server sources
"""
import glob
import json
import os
import platform
import re
import shutil
import subprocess
import threading
import time

ARCH_RE = re.compile(r'\{\s*LLM_ARCH_\w+\s*,\s*"([^"]+)"\s*\}')
TYPE_RE = re.compile(r"\bGGML_TYPE_(\w+)\s*=\s*(\d+)")
FLAG_RE = re.compile(r'"(--?[a-z][a-z0-9-]*)"')
# option values and routes we act on, found as string literals in the source
FEATURES = ("draft-mtp", "input_audio", "input_video", "/v1/audio/speech", "/v1/realtime", "/v1/systemone",
            "/v1/messages", "/v1/embeddings", "/v1/rerank")
SCAN = 3                     # bump when _scan learns something new; built forks are rescanned
NOWIN = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def default_cmake_args(kind="llama"):
    cuda = shutil.which("nvcc") or os.environ.get("CUDA_PATH")
    if kind == "diffusion":                  # stable-diffusion.cpp: its own option names
        return ["-DCMAKE_BUILD_TYPE=Release"] + (["-DSD_CUDA=ON", "-DCMAKE_CUDA_ARCHITECTURES=native"] if cuda else [])
    # no embedded web page: lm-switch is the UI, and shallow fork clones fetch a mismatched one
    args = ["-DCMAKE_BUILD_TYPE=Release", "-DLLAMA_CURL=OFF", "-DBUILD_SHARED_LIBS=OFF",
            "-DLLAMA_USE_PREBUILT_UI=OFF", "-DLLAMA_BUILD_UI=OFF"]
    if cuda:
        # every K/V cache pair gets a flash-attention kernel: without it a mixed pair (K q8_0, V q4_0)
        # leaves the fast path and reads prompts and writes far slower
        args += ["-DGGML_CUDA=ON", "-DCMAKE_CUDA_ARCHITECTURES=native", "-DGGML_CUDA_FA_ALL_QUANTS=ON"]
    return args


def _vcvars():
    """Path to vcvars64.bat (Windows, needed so Ninja finds cl.exe)."""
    vswhere = os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe")
    if not os.path.exists(vswhere):
        return None
    out = subprocess.run([vswhere, "-latest", "-products", "*", "-property", "installationPath"],
                         capture_output=True, text=True, creationflags=NOWIN).stdout.strip()
    p = os.path.join(out, r"VC\Auxiliary\Build\vcvars64.bat")
    return p if out and os.path.exists(p) else None


class Fork:
    def __init__(self, root, name, cfg):
        self.name, self.cfg = name, cfg
        self.dir = os.path.join(root, name)
        self.src = os.path.join(self.dir, "src")
        self.build = os.path.join(self.dir, "build")
        self.log_path = os.path.join(self.dir, "build.log")
        self.info_path = os.path.join(self.dir, "info.json")
        self.status = "idle"     # idle | working | error
        self.step = ""
        self.info = {}
        if os.path.exists(self.info_path):
            with open(self.info_path) as f:
                self.info = json.load(f)
            if self.info.get("scan") != SCAN and os.path.isdir(self.src):
                self.info.update(self._scan())
                with open(self.info_path, "w") as f:
                    json.dump(self.info, f)

    # -------------------------------------------------------------- facts
    @property
    def ready(self):
        if not self.info and self.status != "working" and os.path.exists(self.info_path):
            with open(self.info_path) as f:
                self.info = json.load(f)
        return bool(self.info.get("server")) and os.path.exists(self.info["server"])

    @property
    def kind(self):
        return self.info.get("kind", "llama")

    def supports(self, arch, types):
        if not self.ready or self.kind != "llama":
            return False
        return arch in self.info["archs"] and set(types) <= set(self.info["types"])

    def quantizer(self):
        """llama-quantize from this build; older builds compile it on first use (a minute or two)."""
        q = self.info.get("quantize")
        if q and os.path.exists(q):
            return q
        if not self.ready or self.status == "working" or not os.path.isdir(self.build):
            return None
        with open(self.log_path, "a", encoding="utf-8") as log:
            try:
                self._run(log, ["cmake", "--build", self.build, "--config", "Release", "--target", "llama-quantize",
                                "-j", str(os.cpu_count() or 4)], msvc=True)
            except RuntimeError:
                return None
        q = glob.glob(os.path.join(self.build, "**", "llama-quantize" + (".exe" if os.name == "nt" else "")), recursive=True)
        if q:
            self.info["quantize"] = os.path.abspath(q[0])
            with open(self.info_path, "w") as f:
                json.dump(self.info, f)
        return self.info.get("quantize")

    def has_flag(self, flag):
        return flag in self.info.get("flags", [])

    def has_feature(self, name):
        return name in self.info.get("features", [])

    def public(self):
        return {"name": self.name, "url": self.cfg["url"], "ref": self.cfg.get("ref") or "default branch",
                "cmake_args": self.cfg.get("cmake_args"), "server_args": self.cfg.get("server_args", []),
                "status": self.status, "step": self.step, "ready": self.ready, "progress": self.progress(),
                "commit": self.info.get("commit"), "built_at": self.info.get("built_at"),
                "n_archs": len(self.info.get("archs", [])), "archs": self.info.get("archs", [])}

    def progress(self):
        """0..1 from the build tool's last [n/m] line while compiling."""
        if self.status != "working" or not self.step.startswith("compiling"):
            return None
        m = re.findall(r"\[(\d+)/(\d+)\]", self.log_tail(20))
        return int(m[-1][0]) / int(m[-1][1]) if m else 0

    def log_tail(self, n=60):
        try:
            with open(self.log_path, encoding="utf-8", errors="replace") as f:
                return "".join(f.readlines()[-n:])
        except OSError:
            return ""

    # -------------------------------------------------------------- install / update
    def install(self):
        """Fetch ref + build in the background. Safe to call again to update."""
        if self.status == "working":
            return
        self.status, self.step = "working", "starting"
        threading.Thread(target=self._install, daemon=True).start()

    def _run(self, log, cmd, cwd=None, msvc=False):
        if msvc and os.name == "nt" and (vc := _vcvars()):
            cmd = f'call "{vc}" >nul && ' + subprocess.list2cmdline(cmd)
            shell = True
        else:
            shell = False
        log.write(f"\n$ {cmd if shell else subprocess.list2cmdline(cmd)}\n")
        log.flush()
        # builds are background work: at idle priority a model load you wait on is never starved by thirty compilers
        p = subprocess.run(cmd, cwd=cwd, stdout=log, stderr=subprocess.STDOUT, shell=shell,
                           creationflags=NOWIN | getattr(subprocess, "IDLE_PRIORITY_CLASS", 0))
        if p.returncode:
            raise RuntimeError(f"command failed ({p.returncode}); see build log")

    def _install(self):
        os.makedirs(self.dir, exist_ok=True)
        ref = self.cfg.get("ref") or "HEAD"
        try:
            with open(self.log_path, "w", encoding="utf-8") as log:
                self.step = "fetching source"
                if not os.path.isdir(os.path.join(self.src, ".git")):
                    os.makedirs(self.src, exist_ok=True)
                    self._run(log, ["git", "init", "-q"], self.src)
                    self._run(log, ["git", "remote", "add", "origin", self.cfg["url"]], self.src)
                self._run(log, ["git", "remote", "set-url", "origin", self.cfg["url"]], self.src)
                self._run(log, ["git", "fetch", "--depth", "1", "origin", ref], self.src)
                self._run(log, ["git", "checkout", "-q", "--force", "FETCH_HEAD"], self.src)
                if os.path.exists(os.path.join(self.src, ".gitmodules")):     # speech.cpp keeps its ggml there
                    self._run(log, ["git", "submodule", "update", "--init", "--depth", "1", "--recursive"], self.src)
                # what kind of engine: llama.cpp and its forks serve text models, speech.cpp speech models,
                # stable-diffusion.cpp pictures and video
                has = lambda *p: os.path.exists(os.path.join(self.src, *p))
                kind = "speech" if has("include", "speech.h") else "diffusion" if has("include", "stable-diffusion.h") else "llama"
                targets, main = {"speech": (["speech-cli"], "speech"), "diffusion": (["sd-server"], "sd-server")}.get(
                    kind, (["llama-server", "llama-quantize"], "llama-server"))
                commit = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=self.src,
                                        capture_output=True, text=True, creationflags=NOWIN).stdout.strip()

                self.step = "configuring"
                args = self.cfg.get("cmake_args") or default_cmake_args(kind)
                gen = ["-G", "Ninja"] if shutil.which("ninja") else []
                self._run(log, ["cmake", "-S", self.src, "-B", self.build, *gen, *args], msvc=True)
                self.step = "compiling"
                self._run(log, ["cmake", "--build", self.build, "--config", "Release",
                                "--target", *targets, "-j", str(os.cpu_count() or 4)], msvc=True)

                exe = main + (".exe" if os.name == "nt" else "")
                found = glob.glob(os.path.join(self.build, "**", exe), recursive=True)
                if not found:
                    raise RuntimeError(f"build finished but {main} was not found")
                q = glob.glob(os.path.join(self.build, "**", "llama-quantize" + (".exe" if os.name == "nt" else "")), recursive=True)
                self.info = {"commit": commit, "built_at": time.strftime("%Y-%m-%d %H:%M"), "kind": kind,
                             "server": os.path.abspath(found[0]), "quantize": os.path.abspath(q[0]) if q else None,
                             **self._scan()}
                with open(self.info_path, "w") as f:
                    json.dump(self.info, f)
                log.write(f"\nOK: {len(self.info['archs'])} architectures, server at {found[0]}\n")
            self.status, self.step = "idle", ""
        except Exception as e:  # noqa: BLE001 - surface anything to the UI
            self.status, self.step = "error", str(e)
            with open(self.log_path, "a", encoding="utf-8") as log:
                log.write(f"\nBUILD FAILED: {e}\n")

    def _scan(self):
        def read(*pats):
            text = ""
            for pat in pats:
                for p in glob.glob(os.path.join(self.src, pat), recursive=True):
                    with open(p, encoding="utf-8", errors="replace") as f:
                        text += f.read()
            return text
        archs = sorted(set(ARCH_RE.findall(read("src/llama-arch.cpp", "src/llama.cpp"))))
        types = sorted({int(n) for _, n in TYPE_RE.findall(read("ggml/include/ggml.h"))})
        cli = read("common/*.cpp", "tools/server/*.cpp", "examples/server/*.cpp")
        flags = sorted(set(FLAG_RE.findall(cli)))
        features = [v for v in FEATURES if f'"{v}"' in cli]
        # the cache types this build takes (forks add their own, e.g. PrismML's 2-bit pq2_0m)
        m = re.search(r"kv_cache_types\s*=\s*\{(.*?)\};", read("common/arg.cpp"), re.S)
        kv = [t.lower() for t in re.findall(r"GGML_TYPE_(\w+)", m.group(1))] if m else []
        return {"archs": archs, "types": types, "flags": flags, "features": features, "kv_types": kv, "scan": SCAN}

    def remove(self):
        shutil.rmtree(self.dir, ignore_errors=True)


def system_name():
    return f"{platform.system()} {platform.machine()}"
