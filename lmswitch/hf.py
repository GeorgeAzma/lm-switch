"""Hugging Face: search GGUF repos, list files, peek at remote headers, download with resume."""
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from . import gguf

HF = "https://huggingface.co"


def _token():
    t = os.environ.get("HF_TOKEN")
    if t:
        return t.strip()
    p = os.path.join(os.path.expanduser("~"), ".cache", "huggingface", "token")
    return open(p).read().strip() if os.path.exists(p) else None


def _open(url, headers=None, timeout=60):
    """urlopen with the saved HF token; falls back to anonymous if the token is rejected."""
    h = {"User-Agent": "lm-switch/1.0", **(headers or {})}
    t = _token()
    if t:
        try:
            return urllib.request.urlopen(urllib.request.Request(url, headers={**h, "Authorization": f"Bearer {t}"}), timeout=timeout)
        except urllib.error.HTTPError as e:
            if e.code != 401:
                raise
    return urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=timeout)


def _json(url):
    with _open(url, timeout=30) as r:
        return json.load(r)


def search(q, limit=40):
    qs = urllib.parse.urlencode({"search": q, "filter": "gguf", "sort": "downloads",
                                 "direction": -1, "limit": limit})
    return [{"repo": m["id"], "downloads": m.get("downloads", 0), "likes": m.get("likes", 0),
             "updated": m.get("lastModified", "")[:10]}
            for m in _json(f"{HF}/api/models?{qs}")]


def files(repo):
    """GGUF files grouped into downloadable units (split shards become one entry)."""
    tree = _json(f"{HF}/api/models/{repo}/tree/main?recursive=1")
    groups = {}
    for f in tree:
        path = f.get("path", "")
        if f.get("type") != "file" or not path.lower().endswith(".gguf") or gguf.is_adapter(path):
            continue
        d, name = os.path.split(path)
        base, idx, count = gguf.shard_info(name)
        key = os.path.join(d, base).replace("\\", "/")
        g = groups.setdefault(key, {"name": base, "files": [], "size": 0,
                                    "projector": gguf.is_projector(name), "drafter": gguf.is_drafter(name)})
        g["files"].append(path)
        g["size"] += (f.get("lfs") or {}).get("size") or f.get("size", 0)
        g["sizes"] = g.get("sizes", {}) | {path: (f.get("lfs") or {}).get("size") or f.get("size", 0)}
    out = sorted(groups.values(), key=lambda g: (g["projector"], g["size"]))
    for g in out:
        g["files"].sort()
    return out


_FORK_RE = re.compile(r"github\.com/([\w.-]+)/([\w.-]*llama[\w.-]*?)(?:\.git)?(?=[/)\s\"'#?]|$)", re.I)
_readmes = {}


def fork_links(repo):
    """llama.cpp forks the model card links to, most-mentioned first (excluding upstream)."""
    if repo not in _readmes:
        try:
            with _open(url(repo, "README.md"), timeout=20) as r:
                _readmes[repo] = r.read().decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            _readmes[repo] = ""
    counts = {}
    for owner, name in _FORK_RE.findall(_readmes[repo]):
        if owner.lower() in ("ggml-org", "ggerganov") or name.lower().endswith(("-demo", "python")):
            continue
        u = f"https://github.com/{owner}/{name}"
        counts[u] = counts.get(u, 0) + 1
    return sorted(counts, key=counts.get, reverse=True)


_sizes = {}


def size(repo, path):
    """Bytes of one file in a repo (listed once per folder)."""
    if (repo, path) not in _sizes:
        d = os.path.dirname(path)
        for f in _json(f"{HF}/api/models/{repo}/tree/main/{urllib.parse.quote(d)}" if d else f"{HF}/api/models/{repo}/tree/main"):
            if f.get("type") == "file":
                _sizes[(repo, f["path"])] = (f.get("lfs") or {}).get("size") or f.get("size", 0)
    return _sizes.get((repo, path), 0)


def url(repo, path):
    return f"{HF}/{repo}/resolve/main/{urllib.parse.quote(path)}"


def remote_header(repo, path):
    def prefix(n):
        with _open(url(repo, path), {"Range": f"bytes=0-{n - 1}"}) as r:
            return r.read()
    return gguf.read_header(prefix, start=4 << 20)


class Downloads:
    """Background downloads into <models_dir>/<repo>/<path>, resumable via .part files.
    A job may bring parts from other repos (a diffusion model's VAE and text encoders): they go to
    <models_dir>/.parts/<repo>/<path>, shared by every model that needs them, out of the library."""

    def __init__(self, models_dir, state_path):
        self.dir = models_dir
        self.jobs = {}          # id -> job dict
        self.lock = threading.Lock()
        self.state_path = state_path
        if os.path.exists(state_path):     # resume what was downloading when we last stopped
            with open(state_path) as f:
                for j in json.load(f):
                    self.start(j["repo"], j["paths"], j["sizes"], paused=j.get("paused", False), parts=j.get("parts"))

    def _save(self):
        live = [{"repo": j["repo"], "paths": j["paths"], "sizes": j["sizes"], "paused": j["status"] == "paused",
                 "parts": j["parts"]}
                for j in self.jobs.values() if j["status"] in ("downloading", "paused")]
        with open(self.state_path, "w") as f:
            json.dump(live, f)

    def part_path(self, repo, path):
        return os.path.join(self.dir, ".parts", repo, path)

    def _items(self, j):
        """(repo, path, size, destination) for every file of a job."""
        return [(j["repo"], p, j["sizes"].get(p, 0), os.path.join(self.dir, j["repo"], p)) for p in j["paths"]] + \
            [(x["repo"], x["path"], x["size"], self.part_path(x["repo"], x["path"])) for x in j["parts"]]

    def start(self, repo, paths, sizes, paused=False, parts=None):
        jid = f"{repo}/{paths[0]}" if paths else f"{parts[0]['repo']}/{parts[0]['path']}"
        with self.lock:
            if jid in self.jobs and self.jobs[jid]["status"] == "downloading":
                return jid
            job = {"id": jid, "repo": repo, "paths": paths, "parts": list(parts or []),
                   "status": "paused" if paused else "downloading", "error": None, "speed": 0,
                   "cancel": False, "sizes": {p: sizes.get(p, 0) for p in paths}}
            items = self._items(job)
            job["total"] = sum(x[2] for x in items)
            # what's already on disk, so a paused pill shows it
            job["done"] = sum(os.path.getsize(d) if os.path.exists(d) else
                              os.path.getsize(d + ".part") if os.path.exists(d + ".part") else 0 for *_, d in items)
            self.jobs[jid] = job
            self._save()
        if not paused:
            threading.Thread(target=self._run, args=(job, job["sizes"]), daemon=True).start()
        return jid

    def cancel(self, jid):
        """Stop and forget it: the partial file goes too."""
        j = self.jobs.get(jid)
        if not j:
            return
        if j["status"] == "downloading":
            j["cancel"] = True
        else:
            j["status"] = "cancelled"
            self._drop_parts(j)
        with self.lock:
            self._save()

    def _drop_parts(self, j):
        for *_, dest in self._items(j):
            try:
                os.remove(dest + ".part")
            except OSError:
                pass

    def pause(self, jid):
        j = self.jobs.get(jid)
        if j and j["status"] == "downloading":
            j["cancel"] = "pause"

    def resume(self, jid):
        j = self.jobs.get(jid)
        if j and j["status"] in ("paused", "error"):
            self.start(j["repo"], j["paths"], j["sizes"], parts=j["parts"])

    def public(self):
        return [{k: v for k, v in j.items() if k not in ("cancel", "sizes")} for j in self.jobs.values()]

    def _run(self, job, sizes):
        try:
            self._go(job, sizes)
        finally:
            with self.lock:
                self._save()

    def _go(self, job, sizes):
        try:
            base_done = 0
            t0, b0 = time.time(), 0
            for repo, p, size, dest in self._items(job):
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                if os.path.exists(dest) and os.path.getsize(dest) == size:
                    base_done += size
                    job["done"] = base_done
                    continue
                part = dest + ".part"
                have = os.path.getsize(part) if os.path.exists(part) else 0
                hdr = {"Range": f"bytes={have}-"} if have else {}
                with _open(url(repo, p), hdr) as r:
                    if have and r.status != 206:
                        have = 0                        # server ignored Range: start over
                    with open(part, "ab" if have else "wb") as f:
                        while chunk := r.read(1 << 20):
                            if job["cancel"]:
                                f.close()
                                job["speed"] = 0
                                job["status"] = "paused" if job["cancel"] == "pause" else "cancelled"
                                if job["status"] == "cancelled":
                                    self._drop_parts(job)
                                return
                            f.write(chunk)
                            have += len(chunk)
                            job["done"] = base_done + have
                            dt = time.time() - t0
                            if dt > 1:
                                job["speed"] = (job["done"] - b0) / dt
                                t0, b0 = time.time(), job["done"]
                os.replace(part, dest)
                base_done += have
            job["status"] = "done"
        except Exception as e:  # noqa: BLE001
            job["status"], job["error"] = "error", str(e)
