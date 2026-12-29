#!/usr/bin/env python3
"""Verify dummy-deeper.png as PNG (two independent decoders + chunk/CRC
walk) and as HTML (parser walk: stray header text, one trailing comment
holding the PNG tail, no external references), then run the Node tests
(base85/inflate vectors, embedded WASM, photo-from-photo x3) and re-verify
the generated photos with PIL. Run tools/make_dummy.py first."""
import importlib.util
import json
import os
import random
import struct
import subprocess
import sys
import zlib
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PNG = ROOT / "dummy-deeper.png"
OUT = Path("/tmp/x68k-png-tests")
spec = importlib.util.spec_from_file_location("make_png", ROOT / "tools/make_png.py")
make_png = importlib.util.module_from_spec(spec)
spec.loader.exec_module(make_png)

failures = []


def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + (f"  {detail}" if detail else ""))
    if not cond:
        failures.append(name)


def parse_chunks(data):
    assert data.startswith(make_png.PNG_SIG)
    chunks, pos = [], 8
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos : pos + 4])
        typ, body = data[pos + 4 : pos + 8], data[pos + 8 : pos + 8 + length]
        (crc,) = struct.unpack(">I", data[pos + 8 + length : pos + 12 + length])
        chunks.append((typ, body, crc, pos))
        pos += 12 + length
    assert pos == len(data), "chunk walk must end at EOF"
    return chunks


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    data = PNG.read_bytes()
    check("png == html bytes", data == (ROOT / "dummy-deeper.html").read_bytes())

    # --- PNG structure: own chunk/CRC walk ---
    chunks = parse_chunks(data)
    types = [c[0].decode() for c in chunks]
    check("chunk order IHDR,prVt,IDAT..,IEND",
          types[0] == "IHDR" and types[1] == "prVt" and types[-1] == "IEND"
          and all(t == "IDAT" for t in types[2:-1]), str(types))
    check("all chunk CRCs valid",
          all(zlib.crc32(t + b) & 0xFFFFFFFF == crc for t, b, crc, _ in chunks))
    name = b"prVt"
    check("prVt naming: ancillary/private/reserved/safe-to-copy",
          name[0:1].islower() and name[1:2].islower()
          and name[2:3].isupper() and name[3:4].islower())

    # --- PNG picture: PIL and our own decoder, vs the framebuffer ---
    from PIL import Image
    img = Image.open(PNG)
    img.load()
    check("PIL opens it", img.format == "PNG", f"{img.size} {img.mode}")
    initial = (ROOT / "build-dummy/initial.rgba").read_bytes()
    check("PIL pixels == initial framebuffer",
          img.convert("RGBA").tobytes() == initial)
    w, h, rgba = make_png.decode_png_rgba(data)
    check("own decoder pixels == initial framebuffer", rgba == initial, f"{w}x{h}")
    try:
        import png as pypng  # third decoder, if installed
        pw, ph, rows, _meta = pypng.Reader(bytes=data).read()
        check("pypng pixels == initial framebuffer",
              (pw, ph) == (w, h) and b"".join(bytes(r) for r in rows) == initial)
    except ImportError:
        print("     pypng not installed; PIL + own decoder only")
    print("     file(1):", subprocess.run(["file", str(PNG)], capture_output=True,
                                           text=True).stdout.strip())

    # --- HTML structure ---
    check("meta charset within first 1024 bytes (encoding prescan)",
          0 <= data.find(b'<meta charset="utf-8">') < 1024,
          f"at byte {data.find(b'<meta charset')}")
    html = next(b for t, b, _, _ in chunks if t == b"prVt").decode("utf-8")
    # A meta element in the page is in the body, where browsers ignore this rule: the script has to put it into the head
    check("CSP put into the head by the script, connect-src none",
          '<meta http-equiv="Content-Security-Policy"' not in html.replace('\\"', '"')
          and "document.head.append(rule)" in html and "connect-src 'none'" in html
          and "'wasm-unsafe-eval'" in html)
    check("no external references in head+script",
          all(s not in html for s in ("http://", "https://", "src=", "href=")))
    check("HTML ends with unterminated comment opener",
          html.rstrip(" ").endswith("<!--\n") or html.endswith("<!--\n")
          or "<!--\n" in html[-40:])
    tail = data[chunks[1][3] + 8 + len(chunks[1][1]):]  # prVt CRC onward
    check("no comment terminator in PNG tail", b"-->" not in tail and b"--!>" not in tail,
          f"tail {len(tail)} bytes")

    class Walk(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=False)
            self.events = []
        def handle_starttag(self, tag, attrs): self.events.append(("tag", tag))
        def handle_endtag(self, tag): self.events.append(("end", tag))
        def handle_data(self, d):
            if d.strip(): self.events.append(("text", d[:40]))
        def handle_comment(self, d): self.events.append(("comment", len(d)))

    walk = Walk()
    walk.feed(data.decode("utf-8", errors="replace"))
    first_tag = next(i for i, e in enumerate(walk.events) if e[0] == "tag")
    stray = [e[1] for e in walk.events[:first_tag] if e[0] == "text"]
    check("stray PNG-header text is only the pre-HTML bytes (CSS-hidden)",
          len(stray) == 1 and "PNG" in stray[0] and "IHDR" in stray[0],
          repr(stray[0][:30]) if stray else "none found")
    # html.parser never reports an unterminated comment; html5lib implements
    # the HTML tokenizer, which emits the comment token at EOF like browsers.
    try:
        import html5lib
        doc = html5lib.parse(data, treebuilder="dom")
        body = doc.getElementsByTagName("body")[0]
        kinds = [(n.nodeType, getattr(n, "tagName", "")) for n in body.childNodes]
        comments = [n for n in body.childNodes if n.nodeType == 8]
        check("html5lib: exactly one comment in body (the PNG tail)",
              len(comments) == 1, f"comment data {len(comments[0].data)} chars"
              if comments else str(kinds))
        check("html5lib: comment is body's last child",
              body.childNodes[-1].nodeType == 8)
        check("html5lib: app div + script present",
              any(e.getAttribute("id") == "app"
                  for e in doc.getElementsByTagName("div"))
              and len(doc.getElementsByTagName("script")) == 1)
        check("html5lib: title found", bool(doc.getElementsByTagName("title")))
    except ImportError:
        print("     html5lib not installed; comment-at-EOF unverified by parser")
    check("body font-size:0 hides stray text; JS also removes text nodes",
          "body{font-size:0" in html and "nodeType === 3" in html)

    # --- payload round-trip vs the actual input files ---
    script = html[html.index("<script>") + 8 : html.rindex("</script>")]
    def grab(var):
        start = script.index(f'const {var} = "') + len(f'const {var} = "')
        return script[start : script.index('"', start)]
    container = zlib.decompress(make_png.b85decode(grab("STATIC_B85")))
    check("container magic", container[:5] == b"X68P1")
    lens = struct.unpack("<IIII", container[5:21])
    parts, off = [], 21
    for n in lens:
        parts.append(container[off : off + n]); off += n
    disk_path = Path(os.environ.get("DEEPER_XDF", ROOT / "build-dummy/disk.dummy.xdf"))
    expected = [(ROOT / "build-dummy/dummy_core.wasm").read_bytes(),
                (ROOT / "build-dummy/bios.dummy.bin").read_bytes(),
                (ROOT / "build-dummy/cgrom.dummy.dat").read_bytes(),
                disk_path.read_bytes() if disk_path.exists()
                else (ROOT / "build-dummy/disk.dummy.xdf").read_bytes()]
    check("wasm/bios/cgrom/disk round-trip byte-exact", parts == expected,
          str([len(p) for p in parts]))
    state = zlib.decompress(make_png.b85decode(grab("STATE_B85")))
    check("state round-trip", state == (ROOT / "build-dummy/state.dummy.bin").read_bytes())

    # --- vectors + Node tests (incl. photo-from-photo x3) ---
    rng = random.Random(20261230)
    b85_vec, zlib_vec = [], []
    for n in list(range(0, 66)) + [1000, 65537]:
        blob = bytes(rng.randrange(256) for _ in range(n))
        b85_vec.append({"hex": blob.hex(), "enc": make_png.b85encode(blob)})
    samples = [b"", b"a", b"hello world" * 100,
               bytes(rng.randrange(4) for _ in range(200000)),
               bytes(rng.randrange(256) for _ in range(50000)),
               bytes(100000)]
    for blob in samples:
        for level in (0, 1, 9):
            zlib_vec.append({"hex": blob.hex(),
                             "comp": zlib.compress(blob, level).hex()})
    (OUT / "vectors.json").write_text(json.dumps({"b85": b85_vec, "zlib": zlib_vec}))
    node = subprocess.run(
        ["node", str(ROOT / "tools/test_page.mjs"), str(PNG),
         str(OUT / "vectors.json"), str(OUT)],
        capture_output=True, text=True)
    print(node.stdout, end="")
    if node.returncode:
        print(node.stderr, file=sys.stderr)
    check("node tests (vectors, WASM, photo x3, adversarial IDAT)",
          node.returncode == 0)

    # --- generated photos re-verified as PNGs by PIL ---
    for gen in (1, 2, 3):
        p = OUT / f"gen{gen}.png"
        if not p.exists():
            check(f"gen{gen} exists", False); continue
        im = Image.open(p); im.load()
        gen_chunks = parse_chunks(p.read_bytes())
        ok = (im.size == (512, 512)
              and all(zlib.crc32(t + b) & 0xFFFFFFFF == crc
                      for t, b, crc, _ in gen_chunks))
        check(f"gen{gen} photo is a valid PNG (PIL + CRCs)", ok,
              f"{p.stat().st_size:,} bytes")
    check("JS bundled deflate decompresses with Python zlib",
          zlib.decompress((OUT / "deflate-sample.z").read_bytes())
          == (OUT / "deflate-sample.raw").read_bytes())
    odd = Image.open(OUT / "odd.png"); odd.load()
    check("odd-size JS-encoded PNG pixels == source RGBA (PIL)",
          odd.convert("RGBA").tobytes() == (OUT / "odd.rgba").read_bytes(),
          str(odd.size))

    print("\n" + ("ALL TESTS PASS" if not failures else f"FAILURES: {failures}"))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
