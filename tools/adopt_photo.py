#!/usr/bin/env python3
"""Adopt a photo taken while playing as the distribution deeper.png.

The author plays the page, presses "Take a photo", and hands the saved
PNG to this tool. It verifies that file using only what is embedded in
it (tools/verify_embedded.mjs: picture pixels vs the embedded moment,
snapshot identity, 600 frames three ways, input divergence), then
copies it to deeper.png / deeper.html and rewrites the size, SHA-256
and scene notes in README.md, README.ja.md and CHECKED.md.

With --new-page the picture, the saved moment, the emulator and the disk of
the photo are kept, and the page around them is made again from
tools/head.html and tools/page.js, for a page that was corrected after the
photo was taken. With --say-again the sentence that the voice was in the
middle of begins again at its start (tools/say_again.py: one byte of the
memory). The result is verified like the photo itself.

Nothing is overwritten unless every check passes. The handed-in file
itself is left untouched.

Usage:
  python3 tools/adopt_photo.py <photo.png> [--scene "short scene note"]
                               [--scene-ja "..."] [--new-page] [--say-again]
                               [--date YYYY-MM-DD] [--dry-run]
Run from the repository root (the folder holding README.md).
"""
import argparse
import datetime
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def replace_between(text: str, begin: str, end: str, body: str, where: str) -> str:
    pat = re.compile(re.escape(begin) + r".*?" + re.escape(end), re.S)
    if not pat.search(text):
        raise SystemExit(f"marker {begin!r} not found in {where}; not touching anything")
    return pat.sub(begin + "\n" + body.rstrip() + "\n" + end, text, count=1)


def sub_required(text: str, pat: str, repl: str, where: str) -> str:
    new, n = re.subn(pat, repl, text, count=1)
    if n != 1:
        raise SystemExit(f"pattern {pat!r} not found in {where}; not touching anything")
    return new


def verify(png: Path) -> dict:
    """With the embedded core only: picture, state, 600 frames, input."""
    proc = subprocess.run(
        ["node", str(ROOT / "tools" / "verify_embedded.mjs"), str(png), "--json"],
        capture_output=True, text=True)
    try:
        report = json.loads(proc.stdout)
    except json.JSONDecodeError:
        print(proc.stdout); print(proc.stderr, file=sys.stderr)
        raise SystemExit("verification did not produce a report; nothing changed")
    if proc.returncode != 0 or "error" in report:
        print(json.dumps(report, indent=1))
        raise SystemExit("verification FAILED; nothing changed")
    for k, v in report["checks"].items():
        print(f"  {k}: {v}")
    return report


def around(photo: Path, say_again: bool) -> bytes:
    """The photo with its page made again from head.html and page.js."""
    def tool(name, *rest):
        subprocess.run([sys.executable, str(ROOT / "tools" / name), *map(str, rest)], check=True, capture_output=True)
    d = Path(tempfile.mkdtemp())
    tool("extract_disk.py", photo, d / "disk.xdf", "--parts", d)
    if say_again:
        tool("say_again.py", d / "moment.bin", d / "moment.bin")
    tool("make_png.py", "--wasm", d / "x68k_wasm.wasm", "--bios", d / "bios.bin", "--cgrom", d / "cgrom.dat",
         "--disk", d / "disk.xdf", "--state", d / "moment.bin", "--image", photo, "--out", d / "deeper.png")
    return (d / "deeper.png").read_bytes()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("photo", help="PNG saved with the page's Take-a-photo button")
    ap.add_argument("--scene", default="a moment the author reached while playing",
                    help="short English scene note for README/CHECKED")
    ap.add_argument("--scene-ja", default="作者が遊んで到達した場面",
                    help="short Japanese scene note for README.ja.md")
    ap.add_argument("--date", default=datetime.date.today().isoformat())
    ap.add_argument("--new-page", action="store_true",
                    help="keep the picture and the moment, make the page around them again")
    ap.add_argument("--say-again", action="store_true",
                    help="let the voice begin its sentence again (needs --new-page)")
    ap.add_argument("--dry-run", action="store_true",
                    help="verify and show what would change, write nothing")
    args = ap.parse_args()

    photo = Path(args.photo)
    if not photo.is_file():
        raise SystemExit(f"no such file: {photo}")
    data = photo.read_bytes()
    size = len(data)
    sha = hashlib.sha256(data).hexdigest()
    print(f"photo: {photo}  {size:,} bytes  SHA-256 {sha}")

    report = verify(photo)
    as_taken = (size, sha)
    if args.say_again and not args.new_page:
        raise SystemExit("--say-again needs --new-page")
    if args.new_page:
        data = around(photo, args.say_again)
        size, sha = len(data), hashlib.sha256(data).hexdigest()
        made = Path(tempfile.mkdtemp()) / "deeper.png"
        made.write_bytes(data)
        print(f"with the new page: {size:,} bytes  SHA-256 {sha}")
        before, report = report, verify(made)
        for key in ("wasm_sha256", "bios_bytes", "cgrom_bytes", "disk_bytes") + (() if args.say_again else ("state_sha256",)):
            if before["embedded"][key] != report["embedded"][key]:
                raise SystemExit(f"{key} is not that of the photo; nothing changed")
        if before["picture"] != report["picture"]:
            raise SystemExit("the picture is not that of the photo; nothing changed")
        photo = made
    emb = report["embedded"]
    print(f"  embedded wasm {emb['wasm_bytes']:,} bytes, "
          f"state {emb['state_bytes']:,} bytes")

    size_s = f"{size:,}"
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    readme_ja = (ROOT / "README.ja.md").read_text(encoding="utf-8")
    checked = (ROOT / "CHECKED.md").read_text(encoding="utf-8")

    readme = sub_required(readme, r"`deeper\.png`, [\d,]+ bytes",
                          f"`deeper.png`, {size_s} bytes", "README.md")
    readme = sub_required(readme, r"SHA-256: `[0-9a-f]{64}`",
                          f"SHA-256: `{sha}`", "README.md")
    readme = replace_between(readme, "<!-- adopt:scene -->", "<!-- /adopt:scene -->",
        f"The pictured moment is {args.scene} (photo taken by the author "
        f"while playing, adopted {args.date}).", "README.md")

    readme_ja = sub_required(readme_ja, r"`deeper\.png`、[\d,]+ バイト",
                             f"`deeper.png`、{size_s} バイト", "README.ja.md")
    readme_ja = sub_required(readme_ja, r"SHA-256：`[0-9a-f]{64}`",
                             f"SHA-256：`{sha}`", "README.ja.md")
    readme_ja = replace_between(readme_ja, "<!-- adopt:scene -->", "<!-- /adopt:scene -->",
        f"絵の場面は{args.scene_ja}です（作者が遊んで撮った写真、{args.date} 採用）。",
        "README.ja.md")

    checked = sub_required(checked, r"File checked: `deeper\.png`, [\d,]+ bytes,",
                           f"File checked: `deeper.png`, {size_s} bytes,", "CHECKED.md")
    checked = sub_required(checked, r"SHA-256 `[0-9a-f]{64}`\.",
                           f"SHA-256 `{sha}`.", "CHECKED.md")
    fd = report["frames_detail"]
    checked = replace_between(checked, "<!-- adopt:scene -->", "<!-- /adopt:scene -->",
        f"Adopted {args.date} from a photo the author took while playing "
        f"({args.scene}). The photo as it was taken: {as_taken[0]:,} bytes, "
        f"SHA-256 `{as_taken[1]}`. "
        + ("Its picture, emulator and disk are here unchanged; the page around "
           "them was made again after the photo was taken. " if args.new_page else "")
        + ("The voice was in the middle of its sentence at that moment. One "
           "byte of the saved memory was changed, so that it begins the "
           "sentence again (`tools/say_again.py`). " if args.say_again else "")
        + f"Verified from the file itself with "
        f"`tools/verify_embedded.mjs` before adoption: picture "
        f"{report['picture']['width']}x{report['picture']['height']} "
        f"pixel-identical to the embedded moment; embedded WASM "
        f"{emb['wasm_bytes']:,} bytes (SHA-256 `{emb['wasm_sha256']}`), "
        f"embedded snapshot {emb['state_bytes']:,} bytes; 600 frames "
        f"continue / restore-once / restore-3x agree on every frame "
        f"picture, {fd['audio_samples']:,} audio samples and the final "
        f"snapshot; 120 frames with no input / Left / Right / button A "
        f"all end in different states.", "CHECKED.md")

    if args.dry_run:
        print("dry run: would copy to deeper.png / deeper.html and rewrite "
              "README.md, README.ja.md, CHECKED.md")
        return 0

    shutil.copyfile(photo, ROOT / "deeper.png")
    shutil.copyfile(photo, ROOT / "deeper.html")
    (ROOT / "README.md").write_text(readme, encoding="utf-8")
    (ROOT / "README.ja.md").write_text(readme_ja, encoding="utf-8")
    (ROOT / "CHECKED.md").write_text(checked, encoding="utf-8")
    print("adopted: deeper.png and deeper.html replaced; "
          "README.md, README.ja.md, CHECKED.md rewritten")
    print("still to do by hand: the file:// browser check in CHECKED.md, "
          "and publishing")
    return 0


if __name__ == "__main__":
    sys.exit(main())
