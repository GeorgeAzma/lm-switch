"""PDF pages as pictures, drawn by Windows' own PDF reader (Windows.Data.Pdf), so nothing is installed for it."""
import base64
import os
import subprocess
import tempfile

SCRIPT = os.path.join(os.path.dirname(__file__), "pdf.ps1")


def pages(data, width=1600, most=100):
    """PNG bytes of each page, first to last, at most `most` of them."""
    if os.name != "nt":
        raise RuntimeError("PDFs are read with Windows' PDF reader")
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, "in.pdf")
        with open(src, "wb") as f:
            f.write(data)
        r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT,
                            "-Pdf", src, "-Out", d, "-Width", str(width), "-Max", str(most)],
                           capture_output=True, text=True, timeout=300, creationflags=0x08000000)
        if r.returncode:
            raise RuntimeError("This PDF couldn't be read")
        out, i = [], 0
        while os.path.exists(p := os.path.join(d, f"{i}.png")):
            with open(p, "rb") as f:
                out.append(f.read())
            i += 1
        return out, int((r.stdout.strip().splitlines() or ["0"])[-1])


def data_urls(data):
    imgs, total = pages(data)
    return {"pages": ["data:image/png;base64," + base64.b64encode(b).decode() for b in imgs], "total": total}
