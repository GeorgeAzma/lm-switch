import argparse
import os
import sys
import threading
import webbrowser

from . import core, server

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main():
    ap = argparse.ArgumentParser(prog="lm-switch", description="One endpoint, many llama.cpp builds.")
    ap.add_argument("--home", default=os.path.join(ROOT, "data"), help="where forks, models and config live")
    ap.add_argument("--port", type=int, help="override the port in config.json")
    ap.add_argument("--no-browser", action="store_true")
    a = ap.parse_args()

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
