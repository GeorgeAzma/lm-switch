"""Minimal GGUF header reader (metadata + tensor infos, no tensor data).

Works on a byte prefix of a file, so it can inspect remote files from a
small HTTP Range request. Raises NeedMore if the prefix is too short.
"""
import re
import struct

class NeedMore(Exception):
    pass

_SCALAR = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f",
           7: "<?", 10: "<Q", 11: "<q", 12: "<d"}
STRING, ARRAY = 8, 9
BIG_ARRAY = 4096  # arrays longer than this (tokenizer vocab...) are kept as their length only

SHARD_RE = re.compile(r"^(.*)-(\d{5})-of-(\d{5})\.gguf$", re.I)


class _Reader:
    def __init__(self, buf):
        self.buf, self.pos = buf, 0

    def take(self, n):
        if self.pos + n > len(self.buf):
            raise NeedMore()
        b = self.buf[self.pos:self.pos + n]
        self.pos += n
        return b

    def scalar(self, fmt):
        return struct.unpack(fmt, self.take(struct.calcsize(fmt)))[0]

    def string(self):
        return self.take(self.scalar("<Q")).decode("utf-8", "replace")

    def value(self, t):
        if t in _SCALAR:
            return self.scalar(_SCALAR[t])
        if t == STRING:
            return self.string()
        if t == ARRAY:
            et, n = self.scalar("<I"), self.scalar("<Q")
            if n > BIG_ARRAY:
                if et in _SCALAR:
                    self.take(n * struct.calcsize(_SCALAR[et]))
                else:
                    for _ in range(n):
                        self.value(et)
                return {"len": n}
            return [self.value(et) for _ in range(n)]
        raise ValueError(f"bad GGUF value type {t}")


def parse(buf):
    r = _Reader(buf)
    if r.take(4) != b"GGUF":
        raise ValueError("not a GGUF file")
    version = r.scalar("<I")
    if version < 2:
        raise ValueError("GGUF v1 is not supported")
    n_tensors, n_kv = r.scalar("<Q"), r.scalar("<Q")
    meta = {}
    for _ in range(n_kv):
        key = r.string()
        meta[key] = r.value(r.scalar("<I"))
    tensors = []
    for _ in range(n_tensors):
        name = r.string()
        dims = [r.scalar("<Q") for _ in range(r.scalar("<I"))]
        tensors.append({"name": name, "dims": dims, "type": r.scalar("<I"), "offset": r.scalar("<Q")})
    align = meta.get("general.alignment", 32)
    data_start = (r.pos + align - 1) // align * align
    return {"meta": meta, "tensors": tensors, "data_start": data_start}


def read_header(read_prefix, start=1 << 20, limit=256 << 20):
    """read_prefix(n) -> first n bytes. Grows the prefix until the header parses."""
    n = start
    while True:
        buf = read_prefix(n)
        try:
            return parse(buf)
        except NeedMore:
            if len(buf) < n or n >= limit:
                raise ValueError("truncated or oversized GGUF header")
            n *= 4


def read_file_header(path):
    def prefix(n):
        with open(path, "rb") as f:
            return f.read(n)
    return read_header(prefix)


def tensor_sizes(header, file_size):
    """Byte size of each tensor, from the gaps between data offsets."""
    ts = sorted(header["tensors"], key=lambda t: t["offset"])
    end = file_size - header["data_start"]
    out = {}
    for i, t in enumerate(ts):
        nxt = ts[i + 1]["offset"] if i + 1 < len(ts) else end
        out[t["name"]] = max(0, nxt - t["offset"])
    return out


def shard_info(filename):
    """('base', index, count) for split GGUFs, else (stem, 1, 1)."""
    m = SHARD_RE.match(filename)
    if m:
        return m.group(1), int(m.group(2)), int(m.group(3))
    return re.sub(r"\.gguf$", "", filename, flags=re.I), 1, 1


def is_adapter(filename):
    """LoRA and control-vector files patch a model; they aren't one."""
    return bool(re.search(r"(?:^|[-_.])(?:lora|adapter|control[-_]?vector)(?:[-_.]|$)", filename, re.I))


def is_drafter(filename):
    """A small speculative drafter trained for the model beside it (Inkling 2 ships a DSpark one)."""
    return bool(re.search(r"(?:^|[-_.])(?:dspark|dflash2?|lilicorr|eagle3?)(?:[-_.]|$)", filename, re.I))


def pick_drafter(names):
    """Of several drafters, the current one at 8 bits: drafts are cheap, so precision beats size here."""
    ok = [n for n in names if not re.search(r"[-_.]old(?:[-_.]|$)", n, re.I)] or list(names)
    return sorted(ok, key=lambda n: (not re.search(r"q8", n, re.I), len(n)))[0] if ok else None


def is_projector(filename):
    """The vision/audio encoder beside a model: "mmproj-...", or a name ending in "-vision" / "-clip"
    (a quant may follow). "Llama-3.2-11B-Vision-Instruct" is a model, not a projector."""
    return "mmproj" in filename.lower() or bool(re.search(
        r"[-_.](?:vision|clip|projector)(?:[-_.](?:f16|bf16|f32|q\d\w*))?(?:\.gguf)?$", filename, re.I))
