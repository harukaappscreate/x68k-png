#!/usr/bin/env python3
"""Build dummy-deeper.png/.html for structural tests: dummy WASM core,
clearly-fake BIOS/CGROM of realistic sizes, the real DEEPER.XDF as the disk
(if present) so the size estimate is honest, and a dummy snapshot.
The result is NOT the game; it proves the polyglot structure end to end."""
import os
import struct
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORK = ROOT / "build-dummy"
DISK = Path(os.environ.get("DEEPER_XDF", ROOT / "build-dummy/disk.dummy.xdf"))


def fake_rom(label: bytes, size: int) -> bytes:
    unit = label + bytes(range(256))
    return (unit * (size // len(unit) + 1))[:size]


def main():
    WORK.mkdir(exist_ok=True)
    wasm = WORK / "dummy_core.wasm"
    subprocess.run(
        ["clang", "--target=wasm32", "-O2", "-nostdlib", "-Wl,--no-entry",
         "-Wl,--export-memory", "-Wl,--initial-memory=16777216",
         "-o", str(wasm), str(ROOT / "tools/dummy_core.c")],
        check=True)
    bios = WORK / "bios.dummy.bin"
    bios.write_bytes(fake_rom(b"DUMMY-BIOS-NOT-REAL ", 128 * 1024))
    cgrom = WORK / "cgrom.dummy.dat"
    cgrom.write_bytes(fake_rom(b"DUMMY-CGROM-NOT-REAL ", 768 * 1024))
    disk = DISK if DISK.exists() else WORK / "disk.dummy.xdf"
    if not DISK.exists():
        disk.write_bytes(fake_rom(b"DUMMY-DISK ", 1261568))
        print("real DEEPER.XDF not found; using dummy disk", file=sys.stderr)
    state = WORK / "state.dummy.bin"
    state.write_bytes(struct.pack("<IiiI", 1234, 220, 180, 0))
    rgba = WORK / "initial.rgba"
    out = subprocess.run(
        ["node", str(ROOT / "tools/extract_fb.mjs"), str(wasm), str(bios),
         str(cgrom), str(disk), str(state), str(rgba)],
        check=True, capture_output=True, text=True)
    w, h = out.stdout.split()
    print(f"initial frame {w}x{h} from dummy core")
    subprocess.run(
        [sys.executable, str(ROOT / "tools/make_png.py"),
         "--wasm", str(wasm), "--bios", str(bios), "--cgrom", str(cgrom),
         "--disk", str(disk), "--state", str(state),
         "--rgba", str(rgba), "--width", w, "--height", h,
         "--file-base", "dummy-deeper",
         "--out", str(ROOT / "dummy-deeper.png"),
         "--html-out", str(ROOT / "dummy-deeper.html")],
        check=True)


if __name__ == "__main__":
    main()
