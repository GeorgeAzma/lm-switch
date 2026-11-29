import argparse
import os
import sys
import threading
import webbrowser

from . import core, server

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def die_with_me():
    """Put lm-switch in a Windows job that ends everything it started when it ends, however it ends,
    so a model server never outlives it holding the GPU."""
    if os.name != "nt":
        return
    import ctypes
    from ctypes import wintypes as w
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateJobObjectW.restype = w.HANDLE
    k.GetCurrentProcess.restype = w.HANDLE
    k.SetInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD]
    k.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]

    class IO(ctypes.Structure):
        _fields_ = [(n, ctypes.c_ulonglong) for n in ("r", "w", "o", "rb", "wb", "ob")]

    class Basic(ctypes.Structure):
        _fields_ = [("a", ctypes.c_longlong), ("b", ctypes.c_longlong), ("flags", w.DWORD), ("c", ctypes.c_size_t),
                    ("d", ctypes.c_size_t), ("e", w.DWORD), ("f", ctypes.c_size_t), ("g", w.DWORD), ("h", w.DWORD)]

    class Ext(ctypes.Structure):
        _fields_ = [("basic", Basic), ("io", IO), ("p", ctypes.c_size_t), ("j", ctypes.c_size_t),
                    ("pp", ctypes.c_size_t), ("pj", ctypes.c_size_t)]

    job = k.CreateJobObjectW(None, None)
    info = Ext()
    info.basic.flags = 0x2000                        # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if job and k.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
        k.AssignProcessToJobObject(job, k.GetCurrentProcess())
    die_with_me.job = job                            # the handle stays open for as long as we live


def main():
    ap = argparse.ArgumentParser(prog="lm-switch", description="One endpoint, many llama.cpp builds.")
    ap.add_argument("--home", default=os.path.join(ROOT, "data"), help="where forks, models and config live")
    ap.add_argument("--port", type=int, help="override the port in config.json")
    ap.add_argument("--no-browser", action="store_true")
    a = ap.parse_args()
    die_with_me()

    app = core.App(a.home)
    if a.port:
        app.cfg["port"] = a.port
    # build engines that aren't built yet (first run, or a build cut short), but don't retry failures
    for f in app.forks.values():
        if not f.ready and "BUILD FAILED" not in f.log_tail(3):
            f.install()
    srv = server.serve(app)
    # the model you used last starts loading right away, so it's ready by the time you look
    last = app.cfg.get("last")
    if last and last in app.scan():
        threading.Thread(target=lambda: core._quiet(app.runner.load, last), daemon=True).start()
    url = f"http://{app.cfg['host']}:{app.cfg['port']}"
    if sys.stdout:
        print(f"lm-switch  UI {url}   API {url}/v1   data {app.home}")
    if not a.no_browser:
        webbrowser.open(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        app.runner.stop()
        srv.server_close()


if __name__ == "__main__":
    main()
