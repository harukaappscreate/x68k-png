# How the PNG/HTML polyglot works

`deeper.png` and `deeper.html` are identical bytes (981,868 bytes at the
time of writing; rebuilds change this). As a PNG it is the screenshot; renamed
to `.html` it is a page that continues the game from that moment, with sound,
and can take a new photo PNG of a later moment that does the same.
`dummy-deeper.png/.html` (same structure with a dummy core and fake ROMs,
for structural tests — not the game) are not kept in the distribution;
regenerate them with `python3 tools/make_dummy.py` (set `DEEPER_XDF` to a
real DEEPER.XDF for an honest size, or a dummy disk is used).

## The trick

```
PNG signature | IHDR | prVt(HTML page) | IDAT... | IEND
```

- `prVt` is a private ancillary chunk (ancillary / private /
  reserved-uppercase / safe-to-copy, per PNG naming rules), immediately
  after IHDR. PNG viewers ignore it and show the picture.
- Renamed to `.html`, the same bytes are a web page:
  - The 41 PNG bytes before the HTML become stray text nodes in `<body>`.
    `body{font-size:0}` hides them and the script removes stray text nodes.
    A doctype is impossible (the PNG signature comes first), so the page
    renders in quirks mode; the CSS is kept simple enough for that.
  - The HTML ends with an **unterminated comment opener** (`<!--`), so every
    PNG byte after the chunk data (its CRC, IDAT, IEND) sits inside an HTML
    comment and never renders as mojibake. The builders guarantee the tail
    contains no comment terminator (`-->` / `--!>`): IDAT is split into
    extra chunks to break such sequences inside the compressed picture, and
    padding spaces before the comment opener change the `prVt` CRC if one
    would span a chunk boundary.
  - Everything is inside the file: no fetch (file:// would block it), no
    external references, and a Content-Security-Policy (`default-src 'none';
    connect-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; ...`)
    that forbids any network use. A browser takes this rule only from the
    `<head>`. The PNG bytes in front of the page are text, and text opens the
    `<body>`, so that a `<meta>` written in the page would be ignored. The
    script therefore puts it into `document.head` first of all.
    `'wasm-unsafe-eval'` is required or CSP would block compiling the
    embedded WASM.
- On load the page decompresses the payload, starts the core with the
  embedded snapshot, and draws its framebuffer — the same picture as the
  PNG. Clicking starts the frame loop and WebAudio (audio only after a user
  gesture). Frame pacing is derived from the core's audio length / sample
  rate (866/48000 ≈ 18.0 ms ≈ 55.4 fps for the X68000 core), not assumed
  60 fps. Arrows/Z/X/Space send both X68000 scan codes and joystick bits;
  gamepad and a touch pad (D-pad + A/B) are supported. Instructions on the
  page are in English and Japanese.
- **📷 Take a photo**: the page copies the current framebuffer (from WASM
  memory, never from canvas, which file:// would taint) and the current
  snapshot, re-encodes a PNG itself (own filter + deflate + chunk writer),
  and rebuilds the polyglot from its own script text
  (`document.currentScript.textContent`) with only the snapshot string
  swapped. The saved PNG plays from that moment when renamed to `.html`,
  and can itself take photos, indefinitely.

## Payload encoding

Static parts and snapshot are separate strings, so a photo only replaces
the snapshot:

- Static: container `X68P1` + u32le lengths + wasm/bios/cgrom/disk,
  zlib-compressed (level 9), then **base85 over HTML-safe printable ASCII**
  (alphabet excludes `" ' < > \`, so it sits in a JS string with no escaping
  and can never form a tag or comment). +25% instead of base64's +33%.
  Raw binary in HTML would be lossy (charset decoding, CR/NUL handling), so
  an ASCII encoding is unavoidable; base85 is the cheap win. (A
  windows-1252 raw-bytes-in-a-comment scheme could save the remaining 25%
  but breaks on CR/NUL/`-->` bytes and charset sniffing — rejected.)
- Snapshot: zlib + base85, same as above.
- Decompression: `DecompressionStream('deflate')` where available
  (Baseline since 2023: Chrome/Edge 80+, Firefox 113+, Safari 16.4+).
  Whether it is exposed on file:// varies, so the page falls back to a
  **bundled self-written inflate** on absence *or* failure. Symmetrically,
  photo compression uses `CompressionStream` with a bundled
  fixed-Huffman deflate fallback (stored blocks only if even that expands).

## Size (real parts)

| part | raw | in file |
|---|---:|---:|
| wasm core | 201,688 | |
| bios.bin | 131,072 | |
| cgrom.dat | 786,432 | |
| DEEPER-VOICE.XDF | 1,261,568 | |
| static container | 2,380,781 | zlib 417,778 → base85 522,223 |
| snapshot | 3,219,377 | zlib 326,062 → base85 407,578 |
| head + script (excl. payloads) | | 39,087 |
| picture IDAT (256×256) | 262,144 | 12,906 |
| **total** | | **981,868** |

Well under the 2 MB target. Photos taken from it in tests were
between 962 and 996 KB (993 to 996 KB in the tunnel, 962 KB in space at the
end of the flight). (Head+script is counted twice by design: once as the page HTML,
once as a JSON string inside the script so photos can rebuild the page.)

## Building

```sh
cd x68k-png
# 1. a playable moment: cold boot, press A at the title, snapshot in
#    the first stage (writes the snapshot and its picture as raw RGBA)
node tools/make_playable_state.mjs out/x68k_wasm.wasm \
  <pyxel-x68k>/src /tmp/play_state.bin /tmp/play.rgba   # prints "256 256"
# 2. pack picture + page + core + snapshot into the polyglot
python3 tools/make_png.py \
  --wasm out/x68k_wasm.wasm \
  --bios <pyxel-x68k>/src/bios.bin \
  --cgrom <pyxel-x68k>/src/cgrom.dat \
  --disk <pyxel-x68k>/src/DEEPER-VOICE.XDF \
  --state /tmp/play_state.bin \
  --rgba /tmp/play.rgba --width 256 --height 256 \
  --out deeper.png --html-out deeper.html
# 3. verify the result using only what is embedded in it
node tools/verify_embedded.mjs deeper.png
```

`--image screenshot.png` works instead of `--rgba` (8/16-bit PNG, colour
types 0/2/3/4/6, non-interlaced). The builder prints a size breakdown and
warns over 2 MB. The page supports both the plain WASM exports (RGBA32
framebuffer) and the `x68k_*` exports (RGB565); conversion is in one
place, `fbToRgba()` in `tools/page.js`.

The distribution picture is a photo the author took while playing. To adopt
such a photo as `deeper.png`:

```sh
python3 tools/adopt_photo.py <photo.png> --scene "the last flight out, with GET OUT! on the screen"
```

With `--new-page` the picture, the saved moment, the emulator and the disk of
the photo stay as they are, and the page around them is made again from
`tools/head.html` and `tools/page.js`. With `--say-again`, too, the voice of
the game begins its sentence again: the photo had caught it in the middle of
「脱出してください！」. `tools/say_again.py` writes the number of the sentence
into the same byte of the memory where the game itself writes it, and brings
the checksum of the saved moment up to date. The present `deeper.png` was made
with both.

It verifies the photo from the file itself (picture vs embedded
moment, snapshot identity, 600 frames three ways, input divergence,
size and SHA-256), and only then copies it to `deeper.png` /
`deeper.html` and rewrites the size, SHA-256 and scene notes in
`README.md`, `README.ja.md` and `CHECKED.md`. `--dry-run` verifies
without writing anything.

Files: `tools/make_png.py` (builder), `tools/head.html` + `tools/page.js`
(page template), `tools/make_playable_state.mjs` (playable snapshot),
`tools/verify_embedded.mjs` (verify a picture from its embedded parts),
`tools/adopt_photo.py` (adopt an author's photo as the distribution
picture), `tools/say_again.py` (let the voice begin again),
`tools/extract_disk.py` (take the disk and the other parts out of a picture), `tools/extract_fb.mjs`, `tools/dummy_core.c` +
`tools/make_dummy.py` (structural-test build), `tools/test_polyglot.py` +
`tools/test_page.mjs` (tests).

## Verification (done)

`node tools/verify_embedded.mjs deeper.png` for the real file (embedded
parts only), plus `node tools/test_page.mjs deeper.png <vectors> <outdir>`.
The dummy structural build (`python3 tools/make_dummy.py`, then
`tools/test_polyglot.py`; both with `DEEPER_XDF`, and with pypng and html5lib
installed) was run for the page of 2026-12-30, too. All of it passes:

- **PNG validity**: Pillow and the bundled decoder open the real file;
  pixels byte-identical to the embedded moment's framebuffer. Own chunk
  walk verifies order (IHDR, prVt, IDAT, IEND), CRCs, exact EOF.
  `pngcheck` finds no errors.
- **HTML structure** (html5lib, with the dummy build): body children are stray header text nodes,
  then meta/title/style/app-div/script, then exactly one comment as the
  last child holding the PNG tail. Meta charset at byte 41, inside the
  1024-byte encoding prescan. No external references.
- **Embedded parts**: wasm/bios/cgrom/disk/state extracted from
  `deeper.png` run the 600-frame comparison by themselves; the embedded
  WASM is byte-identical to `out/x68k_wasm.wasm`.
- **base85 + bundled inflate/deflate** vs Python-generated vectors
  (lengths 0–65, 1000, 65537; zlib levels 0/1/9 incl. stored blocks);
  JS-deflate output decompresses with Python zlib.
- **Embedded WASM** (Node, dummy and real core): init/run/audio/
  snapshot/restore; restore reproduces the framebuffer.
- **Photo from photo ×3** (Node, each generation built by the previous
  generation's own embedded script; dummy and real core): state and picture
  match the moment taken, chunk order/CRCs valid, PIL re-opens each
  generation. This caught a real bug: `String.replace` interpreting `$'`
  etc. in the base85 snapshot — fixed with a replacer function.
- **Adversarial IDAT**: compressed data seeded with `-->`/`--!>` sequences
  is split so the comment tail contains no terminator, payload preserved.
- **JS PNG encoder**: odd-size (37×23) random RGBA round-trips through PIL.

- **A real browser**: Chrome for Linux opened `deeper.html` from `file://`:
  no stray text to be seen, the embedded WASM compiles under the CSP, the
  photo is saved under its name, and connections from inside the page are
  refused. [CHECKED.md](CHECKED.md) has the details, and what the author
  tried by hand.

## Not yet verified

- Firefox, Edge, phones; the feel of the touch pad and of a gamepad.
- iOS: renaming in Files and opening in Safari.
- Sharing routes: most SNS/image hosts re-encode uploads and strip
  ancillary chunks, keeping the picture but killing the page. The file has
  to travel as a file (or a byte-exact host); which routes preserve it is
  untested. A PNG editor re-saving will likewise likely drop `prVt`.
