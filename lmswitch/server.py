"""HTTP: the web UI, a small JSON API for it, and an OpenAI/Anthropic-compatible /v1 proxy
that loads the right model on the right llama.cpp build per request."""
import http.client
import json
import mimetypes
import os
import socket
import threading
import traceback
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import core, hf, pdf

UI = os.path.join(os.path.dirname(__file__), "ui")
HOP = {"connection", "keep-alive", "transfer-encoding", "content-length", "host"}
MEDIA = {"image_url", "input_image", "image", "input_audio", "audio", "video", "video_url", "input_video"}


def has_media(x, depth=0):
    """Does the request carry an image, sound or video anywhere (old turns too: they still need the projector)?"""
    if depth > 8:
        return False
    if isinstance(x, dict):
        if x.get("type") in MEDIA or x.get("files"):
            return True
        return any(has_media(v, depth + 1) for k, v in x.items() if k in ("messages", "content", "input", "files")
                   or isinstance(v, (list, dict)) and depth)
    if isinstance(x, list):
        return any(has_media(v, depth + 1) for v in x)
    return False


def make_handler(app: core.App, on_exit=None, on_active=None):
    hf_cache = {}

    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"     # close-delimited bodies: simple streaming

        def log_message(self, *a):
            pass

        # ---------------------------------------------------------- helpers
        def send(self, obj, code=200):
            body = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def body(self):
            n = int(self.headers.get("Content-Length") or 0)
            return self.rfile.read(n) if n else b""

        def jbody(self):
            b = self.body()
            return json.loads(b) if b else {}

        def static(self, rel):
            p = os.path.normpath(os.path.join(UI, rel or "index.html"))
            if not p.startswith(UI) or not os.path.isfile(p):
                return self.send({"error": "not found"}, 404)
            with open(p, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", mimetypes.guess_type(p)[0] or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(data)

        def route(self, method):
            u = urllib.parse.urlparse(self.path)
            path, q = u.path, dict(urllib.parse.parse_qsl(u.query))
            try:
                if path.startswith(("/v1/", "/sdcpp/v1/")) or path == "/v1":    # sdcpp: stable-diffusion.cpp's own (video, progress)
                    return self.proxy(method, path, u.query)
                if path.startswith("/api/"):
                    return self.api(method, path[5:].split("/"), q)
                if method == "GET":
                    return self.static(path.lstrip("/"))
                self.send({"error": "not found"}, 404)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            except LookupError as e:
                self.send({"error": str(e)}, 404)
            except Exception as e:  # noqa: BLE001
                traceback.print_exc()
                try:
                    self.send({"error": str(e)}, 500)
                except OSError:
                    pass

        do_GET = lambda self: self.route("GET")
        do_POST = lambda self: self.route("POST")
        do_DELETE = lambda self: self.route("DELETE")
        do_PUT = lambda self: self.route("PUT")

        def do_OPTIONS(self):
            self.send_response(204)
            for k, v in (("Access-Control-Allow-Origin", "*"), ("Access-Control-Allow-Headers", "*"),
                         ("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")):
                self.send_header(k, v)
            self.end_headers()

        # ---------------------------------------------------------- /api (UI)
        def api(self, method, parts, q):
            a = parts[0]
            if a == "exit" and method == "POST":
                if on_exit:
                    on_exit()
                return self.send({"ok": True})
            if on_active:
                on_active()
            if a == "state":
                return self.send({"hardware": app.hardware(), "runner": app.runner.public(),
                                  "forks": [f.public() for f in app.forks.values()],
                                  "downloads": app.downloads.public(),
                                  "api": f"http://{app.cfg['host']}:{app.cfg['port']}/v1"})
            if a == "models" and method == "GET":
                return self.send(app.models())
            if a == "models" and method == "POST":
                app.set_model(parts[1], self.jbody())
                return self.send({"ok": True})
            if a == "models" and method == "DELETE":
                return self.send({"undo": app.delete_model(urllib.parse.unquote(parts[1]))})
            if a == "load":
                mid = self.jbody()["model"]
                threading.Thread(target=lambda: _quiet(app.runner.load, mid), daemon=True).start()
                return self.send({"ok": True})
            if a == "unload":
                app.runner.stop()
                return self.send({"ok": True})
            if a == "restore":
                app.restore(self.jbody()["token"])
                return self.send({"ok": True})
            if a == "reveal":                      # show the model's file in Explorer
                m = app.scan().get(q.get("id", ""))
                if not m:
                    return self.send({"error": "no such model"}, 404)
                import subprocess
                f = os.path.normpath(m["files"][0])
                if os.name == "nt":
                    subprocess.Popen(["explorer", "/select,", f])
                else:
                    subprocess.Popen(["xdg-open" if os.uname().sysname != "Darwin" else "open", m["dir"]])
                return self.send({"ok": True})
            if a == "server-log":
                return self.send({"log": app.runner.log_tail()})
            if a == "forks" and method == "POST" and len(parts) == 1:
                b = self.jbody()
                name = (b.get("name") or core.fork_name(b["url"])).strip()
                if not name or not name.replace("-", "").replace("_", "").replace(".", "").isalnum():
                    return self.send({"error": "name: letters, digits, - _ . only"}, 400)
                app.add_fork(name, b["url"].strip(), b.get("ref", "").strip(),
                             b.get("cmake_args"), b.get("server_args"))
                return self.send({"ok": True})
            if a == "forks" and len(parts) == 3:
                f = app.forks[parts[1]]
                if parts[2] == "build":
                    f.install()
                    return self.send({"ok": True})
                if parts[2] == "log":
                    return self.send({"log": f.log_tail()})
            if a == "forks" and method == "DELETE":
                return self.send({"undo": app.remove_fork(urllib.parse.unquote(parts[1]))})
            if a == "hf":
                if parts[1] == "search":
                    return self.send(hf.search(q.get("q", "")))
                if parts[1] == "files":
                    hf_cache[q["repo"]] = hf.files(q["repo"])
                    return self.send(hf_cache[q["repo"]])
                if parts[1] in ("inspect", "download"):
                    repo, name = q["repo"], q.get("name")
                    groups = hf_cache.get(repo) or hf_cache.setdefault(repo, hf.files(repo))
                    g = next(g for g in groups if g["name"] == name or not name and not g["projector"])
                    if parts[1] == "inspect":
                        return self.send(app.inspect_remote(repo, g))
                    try:
                        info = app.inspect_remote(repo, g) if not g["projector"] else {}
                    except Exception:  # noqa: BLE001
                        info = {}
                    fam = info.get("shape", {}).get("family")
                    # a diffusion model brings the encoders and VAE it lacks in the same download
                    jid = app.fetch_parts(fam, repo, g["files"], g["sizes"]) if fam else \
                        app.downloads.start(repo, g["files"], g["sizes"])
                    try:                      # the model needs an engine we lack: build it meanwhile
                        sug = info.get("suggest_fork")
                        if sug and sug["name"] not in app.forks:
                            app.add_fork(sug["name"], sug["url"])
                    except Exception:  # noqa: BLE001
                        pass
                    return self.send({"id": jid})
            if a == "downloads" and method == "DELETE":
                app.downloads.cancel(q["id"])
                return self.send({"ok": True})
            if a == "pdf" and method == "POST":           # a PDF's pages as pictures
                return self.send(pdf.data_urls(self.body()))
            if a == "downloads" and len(parts) == 2 and parts[1] in ("pause", "resume"):
                getattr(app.downloads, parts[1])(q["id"])
                return self.send({"ok": True})
            self.send({"error": "unknown api"}, 404)

        # ---------------------------------------------------------- /v1 proxy
        def proxy(self, method, path, query):
            if path.rstrip("/") == "/v1/models" and method == "GET":
                ids = list(app.scan())
                return self.send({"object": "list", "data": [
                    {"id": i, "object": "model", "owned_by": "local", "created": 0} for i in ids]})
            if self.headers.get("Upgrade", "").lower() == "websocket":
                return self.websocket(path, query)
            body = self.body()
            name, data = "", None
            if body:
                try:
                    data = json.loads(body)
                    name = data.get("model", "")
                except (ValueError, AttributeError):
                    data = None
            name = name or dict(urllib.parse.parse_qsl(query)).get("model", "")    # a file upload names it in the URL
            port = app.runner.acquire(name, media=has_media(data))
            if isinstance(data, dict) and method == "POST":
                if path.startswith("/sdcpp/") and isinstance(data.get("model"), str):
                    del data["model"]          # there "model" picks files; ours is already loaded
                data = app.request_defaults(app.runner.current["model"], path, data)
                body = json.dumps(data).encode()
            try:
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3600)
                # the browser's origin is this app, not the engine: sd-server refuses foreign origins
                hdrs = {k: v for k, v in self.headers.items() if k.lower() not in HOP | {"origin", "referer"}}
                conn.request(method, path + (f"?{query}" if query else ""), body=body or None, headers=hdrs)
                r = conn.getresponse()
                self.send_response(r.status)
                for k, v in r.getheaders():
                    if k.lower() not in HOP:
                        self.send_header(k, v)
                self.send_header("Connection", "close")
                self.end_headers()
                while chunk := r.read1(65536):
                    self.wfile.write(chunk)
                    self.wfile.flush()
                conn.close()
            finally:
                app.runner.release(port)

        def websocket(self, path, query):
            """/v1/realtime: after the handshake, bytes go both ways untouched."""
            name = dict(urllib.parse.parse_qsl(query)).get("model", "")
            port = app.runner.acquire(name, media=True)            # a voice call hears
            up = None
            try:
                up = socket.create_connection(("127.0.0.1", port))
                head = [f"GET {path}{'?' + query if query else ''} HTTP/1.1", f"Host: 127.0.0.1:{port}"]
                head += [f"{k}: {v}" for k, v in self.headers.items() if k.lower() != "host"]
                up.sendall(("\r\n".join(head) + "\r\n\r\n").encode())
                down = self.connection

                def pipe(a, b):
                    try:
                        while d := a.recv(65536):
                            b.sendall(d)
                    except OSError:
                        pass
                    for s in (a, b):
                        try:
                            s.shutdown(socket.SHUT_RDWR)
                        except OSError:
                            pass
                t = threading.Thread(target=pipe, args=(up, down), daemon=True)
                t.start()
                pipe(down, up)
                t.join()
            finally:
                if up:
                    up.close()
                app.runner.release(port)
                self.close_connection = True

    return H


def _quiet(fn, *a):
    try:
        fn(*a)
    except Exception:  # noqa: BLE001 - error is recorded on the runner
        pass


def serve(app):
    srv = ThreadingHTTPServer((app.cfg["host"], app.cfg["port"]), make_handler(app))
    srv.daemon_threads = True
    lock = threading.Lock()
    close_timer = None

    def cancel_close():
        nonlocal close_timer
        with lock:
            if close_timer:
                close_timer.cancel()
                close_timer = None

    def close_app():
        nonlocal close_timer
        with lock:
            close_timer = None
        app.runner.stop()
        srv.shutdown()

    def schedule_close():
        nonlocal close_timer
        with lock:
            if close_timer:
                close_timer.cancel()
            close_timer = threading.Timer(2, close_app)
            close_timer.daemon = True
            close_timer.start()

    srv.RequestHandlerClass = make_handler(app, schedule_close, cancel_close)
    return srv
