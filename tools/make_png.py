#!/usr/bin/env python3
"""Build a PNG/HTML polyglot: a valid PNG whose prVt ancillary chunk holds
an HTML page (emulator WASM + BIOS + CGROM + disk + snapshot, compressed).

Rename the result to .html and it plays from the pictured moment; the page
can take a new "photo" PNG of a later moment, which plays the same way.

Layout:  PNG sig | IHDR | prVt(HTML) | IDAT... | IEND
The HTML ends with an unterminated comment opener, so all PNG bytes after
the prVt data sit inside an HTML comment and never render as text. IDAT is
split into extra chunks whenever the compressed data would otherwise
contain a comment terminator ("-->" / "--!>"); padding spaces before the
comment opener change the prVt CRC if a terminator would span a boundary.

Payloads are zlib streams encoded in base85 over HTML-safe printable ASCII
(no  " ' < > \\ ), so they survive HTML parsing byte-exactly: +25% instead
of base64's +33%. Static parts (wasm/bios/cgrom/disk) and the snapshot are
separate strings so the page can rebuild itself with a fresh snapshot.
"""
import argparse
import json
import struct
import sys
import zlib
from pathlib import Path

PNG_SIG = b"\x89PNG\r\n\x1a\n"
CHUNK_TYPE = b"prVt"  # ancillary, private, reserved-uppercase, safe-to-copy
HERE = Path(__file__).resolve().parent

# Same alphabet generation as page.js (kept in sync by the tests).
B85 = "".join(
    chr(c) for c in range(33, 127) if c not in (34, 39, 60, 62, 92)
)[:85]
B85_REV = {c: i for i, c in enumerate(B85)}


def b85encode(data: bytes) -> str:
    out = []
    for i in range(0, len(data), 4):
        chunk = data[i : i + 4]
        v = int.from_bytes(chunk.ljust(4, b"\0"), "big")
        chars = []
        for _ in range(5):
            chars.append(B85[v % 85])
            v //= 85
        out.append("".join(reversed(chars))[: len(chunk) + 1])
    return "".join(out)


def b85decode(text: str) -> bytes:
    out = bytearray()
    for i in range(0, len(text), 5):
        group = text[i : i + 5]
        v = 0
        for j in range(5):
            v = v * 85 + (B85_REV[group[j]] if j < len(group) else 84)
        out += v.to_bytes(4, "big")[: len(group) - 1]
    return bytes(out)


def container(wasm: bytes, bios: bytes, cgrom: bytes, disk: bytes) -> bytes:
    parts = [wasm, bios, cgrom, disk]
    return b"X68P1" + b"".join(struct.pack("<I", len(p)) for p in parts) + b"".join(parts)


def png_chunk(typ: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + typ
        + data
        + struct.pack(">I", zlib.crc32(typ + data) & 0xFFFFFFFF)
    )


# ---------- initial picture: PNG file or raw RGBA ----------
def decode_png_rgba(data: bytes):
    """Minimal PNG decoder: 8/16-bit, colour types 0/2/3/4/6, no interlace."""
    if not data.startswith(PNG_SIG):
        raise ValueError("initial image is not a PNG")
    pos, idat, plte, trns, ihdr = 8, bytearray(), None, None, None
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos : pos + 4])
        typ, body = data[pos + 4 : pos + 8], data[pos + 8 : pos + 8 + length]
        if typ == b"IHDR":
            ihdr = body
        elif typ == b"PLTE":
            plte = body
        elif typ == b"tRNS":
            trns = body
        elif typ == b"IDAT":
            idat += body
        elif typ == b"IEND":
            break
        pos += 12 + length
    w, h, depth, ctype, _comp, _filt, interlace = struct.unpack(">IIBBBBB", ihdr)
    if interlace:
        raise ValueError("interlaced initial PNG not supported; convert it first")
    if depth not in (8, 16):
        raise ValueError(f"initial PNG bit depth {depth} not supported (want 8 or 16)")
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ctype]
    bpp = channels * (depth // 8)
    stride = w * bpp
    raw = zlib.decompress(bytes(idat))
    rows, prev, p = [], bytearray(stride), 0
    for _y in range(h):
        ftype, line = raw[p], bytearray(raw[p + 1 : p + 1 + stride])
        p += 1 + stride
        for i in range(stride):
            a = line[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if ftype == 1:
                line[i] = (line[i] + a) & 255
            elif ftype == 2:
                line[i] = (line[i] + b) & 255
            elif ftype == 3:
                line[i] = (line[i] + (a + b) // 2) & 255
            elif ftype == 4:
                pp = a + b - c
                pa, pb, pc = abs(pp - a), abs(pp - b), abs(pp - c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
            elif ftype != 0:
                raise ValueError(f"bad PNG filter {ftype}")
        rows.append(bytes(line))
        prev = line
    step = depth // 8  # sample stride; for 16-bit take the high byte
    rgba = bytearray(w * h * 4)
    for y, row in enumerate(rows):
        for x in range(w):
            src = row[x * bpp :: step][:channels] if step > 1 else row[x * bpp : (x + 1) * bpp]
            dst = (y * w + x) * 4
            if ctype == 6:
                rgba[dst : dst + 4] = src
            elif ctype == 2:
                rgba[dst : dst + 3] = src
                rgba[dst + 3] = 255
            elif ctype == 4:
                rgba[dst : dst + 3] = bytes([src[0]]) * 3
                rgba[dst + 3] = src[1]
            elif ctype == 0:
                rgba[dst : dst + 3] = bytes([src[0]]) * 3
                rgba[dst + 3] = 255
            elif ctype == 3:
                idx = src[0]
                rgba[dst : dst + 3] = plte[idx * 3 : idx * 3 + 3]
                rgba[dst + 3] = trns[idx] if trns and idx < len(trns) else 255
    return w, h, bytes(rgba)


_ABS = bytes(v if v < 128 else 256 - v for v in range(256))


def filter_scanlines(rgba: bytes, w: int, h: int) -> bytes:
    stride = w * 4
    out = bytearray()
    prev = bytes(stride)
    for y in range(h):
        row = rgba[y * stride : (y + 1) * stride]
        left = b"\0\0\0\0" + row[:-4]
        candidates = [
            (0, row),
            (1, bytes((a - b) & 255 for a, b in zip(row, left))),
            (2, bytes((a - b) & 255 for a, b in zip(row, prev))),
            # Average: predictor is (left + up) // 2
            (3, bytes((a - (b + c) // 2) & 255 for a, b, c in zip(row, left, prev))),
        ]
        ftype, best = min(candidates, key=lambda t: sum(map(_ABS.__getitem__, t[1])))
        out.append(ftype)
        out += best
        prev = row
    return bytes(out)


def assemble(html_text: str, rgba: bytes, w: int, h: int, idat_zlib: bytes) -> bytes:
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    parts = [idat_zlib[i : i + 65536] for i in range(0, len(idat_zlib), 65536)] or [b""]
    for attempt in range(200):
        pad = min(attempt, 16)
        html = (html_text + " " * pad + "<!--\n").encode("utf-8")
        head = PNG_SIG + png_chunk(b"IHDR", ihdr) + png_chunk(CHUNK_TYPE, html)
        chunks, regions, offset = [], [], len(head)
        for i, part in enumerate(parts):
            ch = png_chunk(b"IDAT", part)
            regions.append((offset + 8, offset + 8 + len(part), i))
            chunks.append(ch)
            offset += len(ch)
        blob = head + b"".join(chunks) + png_chunk(b"IEND", b"")
        comment_start = len(head) - 4  # prVt CRC is first byte inside the comment
        bad = -1
        for i in range(comment_start, len(blob) - 2):
            if blob[i : i + 2] == b"--" and (
                blob[i + 2 : i + 3] == b">" or blob[i + 2 : i + 4] == b"!>"
            ):
                bad = i
                break
        if bad < 0:
            return blob
        region = next((r for r in regions if r[0] <= bad and bad + 1 < r[1]), None)
        if region:
            start, _end, idx = region
            at = bad - start + 1
            parts[idx : idx + 1] = [parts[idx][:at], parts[idx][at:]]
        elif attempt >= 16 and len(parts[0]) > 1:
            parts[0:1] = [parts[0][:1], parts[0][1:]]
    raise RuntimeError("could not hide PNG tail in HTML comment")


def build(args) -> bytes:
    wasm = Path(args.wasm).read_bytes()
    bios = Path(args.bios).read_bytes()
    cgrom = Path(args.cgrom).read_bytes()
    disk = Path(args.disk).read_bytes()
    state = Path(args.state).read_bytes() if args.state else b""
    if args.image:
        w, h, rgba = decode_png_rgba(Path(args.image).read_bytes())
    else:
        w, h = args.width, args.height
        rgba = Path(args.rgba).read_bytes()
        if len(rgba) != w * h * 4:
            raise ValueError(f"RGBA file is {len(rgba)} bytes, want {w*h*4} for {w}x{h}")

    static_raw = container(wasm, bios, cgrom, disk)
    static_z = zlib.compress(static_raw, 9)
    static_b85 = b85encode(static_z)
    state_z = zlib.compress(state, 9) if state else b""
    state_b85 = b85encode(state_z) if state else ""

    head = Path(args.head).read_text(encoding="utf-8")
    script = Path(args.page_js).read_text(encoding="utf-8")
    for placeholder, value in [
        ("__STATIC_B85__", static_b85),
        ("__STATE_B85__", state_b85),
        ("__HEAD_JSON__", json.dumps(head, ensure_ascii=False)),
        ("__FILE_BASE__", args.file_base),
    ]:
        if script.count(placeholder) != 1:
            raise ValueError(f"placeholder {placeholder} not found exactly once in page.js")
        script = script.replace(placeholder, value)
    if "</script" in script.lower() or "<!--" in script:
        raise ValueError("page.js contains a sequence that would break the HTML embedding")
    html = head + "<script>" + script + "</script>"
    idat_z = zlib.compress(filter_scanlines(rgba, w, h), 9)
    blob = assemble(html, rgba, w, h, idat_z)

    rows = [
        ("wasm", len(wasm)), ("bios", len(bios)), ("cgrom", len(cgrom)),
        ("disk", len(disk)), ("static container raw", len(static_raw)),
        ("static zlib", len(static_z)), ("static base85", len(static_b85)),
        ("state raw", len(state)), ("state zlib", len(state_z)),
        ("state base85", len(state_b85)),
        ("head+script (excl. payloads)", len(html.encode()) - len(static_b85) - len(state_b85)),
        ("picture IDAT zlib", len(idat_z)),
        (f"picture {w}x{h}", w * h * 4),
        ("TOTAL file", len(blob)),
    ]
    for name, size in rows:
        print(f"{name:34s} {size:>10,} bytes")
    if len(blob) > 2_000_000:
        print(f"WARNING: over the 2MB target by {len(blob)-2_000_000:,} bytes", file=sys.stderr)
    return blob


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--wasm", required=True)
    ap.add_argument("--bios", required=True)
    ap.add_argument("--cgrom", required=True)
    ap.add_argument("--disk", required=True)
    ap.add_argument("--state", help="snapshot bytes (omit for cold boot)")
    ap.add_argument("--image", help="initial picture as a PNG file")
    ap.add_argument("--rgba", help="initial picture as raw RGBA32 (needs --width/--height)")
    ap.add_argument("--width", type=int)
    ap.add_argument("--height", type=int)
    ap.add_argument("--out", default="deeper.png")
    ap.add_argument("--html-out", help="also write identical bytes under this .html name")
    ap.add_argument("--file-base", default="deeper", help="base name for photo downloads")
    ap.add_argument("--page-js", default=str(HERE / "page.js"))
    ap.add_argument("--head", default=str(HERE / "head.html"))
    args = ap.parse_args()
    if bool(args.image) == bool(args.rgba):
        ap.error("give exactly one of --image / --rgba")
    if args.rgba and not (args.width and args.height):
        ap.error("--rgba needs --width and --height")
    if not all(c.isalnum() or c in "-_" for c in args.file_base):
        ap.error("--file-base must be [A-Za-z0-9_-]+")
    blob = build(args)
    Path(args.out).write_bytes(blob)
    print(f"wrote {args.out} ({len(blob):,} bytes)")
    if args.html_out:
        Path(args.html_out).write_bytes(blob)
        print(f"wrote {args.html_out} (identical bytes)")


if __name__ == "__main__":
    main()
