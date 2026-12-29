# What was checked, and what was not

Checked on 2026-12-30: by programs in Node.js, Python and Chrome for
Linux, and by the author by hand in Safari and Chrome on a Mac. The
table at the end says which of the files each of them opened.

File checked: `deeper.png`, 981,868 bytes,
SHA-256 `f2ed59b129b67387602dc6c2568fe0df59db86d981c79b3461ccf80efbdb65f9`.
`deeper.html` is the same bytes (same SHA-256).

<!-- adopt:scene -->
Adopted 2026-12-30 from a photo the author took while playing (the last flight out, just after the core was destroyed, with GET OUT! on the screen). The photo as it was taken: 998,836 bytes, SHA-256 `f7f33d5999ef10b70dccb85f3d27f6caa0e2fefe6411175899a58b638ca38989`. Its picture, emulator and disk are here unchanged; the page around them was made again after the photo was taken. The voice was in the middle of its sentence at that moment. One byte of the saved memory was changed, so that it begins the sentence again (`tools/say_again.py`). Verified from the file itself with `tools/verify_embedded.mjs` before adoption: picture 256x256 pixel-identical to the embedded moment; embedded WASM 201,688 bytes (SHA-256 `56c3c6ea5b574586fee6253e869afd0710f0818c6821803130fa654072428b4b`), embedded snapshot 3,219,377 bytes; 600 frames continue / restore-once / restore-3x agree on every frame picture, 1,037,910 audio samples and the final snapshot; 120 frames with no input / Left / Right / button A all end in different states.
<!-- /adopt:scene -->

## Checked

| What | How | Result |
|---|---|---|
| The emulator in the file is the one of this source | Taken out of `deeper.png` and compared with `out/x68k_wasm.wasm`; and `crates/` built again with another version of Rust (1.97, `--profile wasm`), both run for 1,800 frames from the pictured moment with changing input | The same bytes as `out/x68k_wasm.wasm`: 201,688 bytes, SHA-256 `56c3c6ea5b574586fee6253e869afd0710f0818c6821803130fa654072428b4b`. The one built again has other bytes (203,251), as another compiler gives, but every picture, all of the sound and the saved moment at the end are the same |
| The disk in the file is the public one | `tools/extract_disk.py deeper.png`, and `cmp` with `src/DEEPER-VOICE.XDF` of [pyxel-x68k](https://github.com/harukaappscreate/pyxel-x68k), fetched from GitHub | The same in every byte: 1,261,568 bytes, SHA-256 `e645f94e2ff067ba963054312f0fc98a071601957449409358866ff6a5a32179`. The same for the photo as it was taken |
| The voice right after opening | From the pictured moment, the memory of the game was read after each 1/60 second to see which step of its voice table it is at. The sound of the first seconds went to three speech recognizers (SenseVoice, Whisper small, ReazonSpeech), once from Node.js, three times as Chrome played it | The sentence begins in the first 1/60 second and ends after 1.3 seconds, with the music under it. Two of the three write 「脱出してください」 for the sound from Node.js; in Chrome two of three in two runs, one of three in the third; Whisper never does. In the photo as it was taken the voice went on from step 116 of 245, and they wrote 「見てください」 and the like |
| The picture in the file | Decoded `deeper.png` (own chunk walk + inflate/unfilter in `tools/verify_embedded.mjs`, and Pillow) and compared its pixels with the framebuffer of the embedded snapshot before any frame runs | Pixel-identical, 256×256. Rebuilding found and fixed a bug in `tools/make_png.py`: the Average filter predictor used the wrong pair of neighbours, which corrupted rows that chose that filter. The page's own encoder (`tools/page.js`) was already correct. |
| The file as a PNG | Chunk order (IHDR, prVt, IDAT, IEND), every CRC, and the walk ending exactly at end of file; Pillow, pypng (with the test build) and `pngcheck` open it | All pass |
| Continuing from the moment, embedded parts only | `tools/verify_embedded.mjs deeper.png`: core, bios, cgrom, disk and snapshot all extracted from `deeper.png`; 600 vsync frames three ways — continuing, restoring once into a fresh machine, and restoring three times (200+200+200, fresh machine each time). Every frame's picture, all audio samples, and the final snapshot bytes compared | 600/600 frame pictures agree; 1,037,910 audio samples agree; final snapshot identical all three ways; snapshot taken right after init is byte-identical to the embedded snapshot. Stepping is by whole vsync frames: with the page's 1/60 s stepping the pictures and audio still agree, but the final snapshot bytes can differ, because the host-side frame phase is not part of the snapshot |
| The scene is playable, not the demo | Same tool: 120 frames from the pictured moment with no input, Left held, Right held, and button A held | All four runs end in different states, so the arrows and the button act in the game. (In the previous attract-demo scene the arrows did nothing and a button press returned to the title.) The author reached this moment by playing |
| Photo from photo | In Node, the page script embedded in the real `deeper.png` took a photo, that photo's own script took the next, three generations (`tools/test_page.mjs`); each generation's picture and state were checked against the moment taken, and each was re-opened as a PNG (Pillow) | All pass; generations were 995,835 / 995,609 / 992,976 bytes. A photo taken with the button in Chrome passed the same checks |
| The page script's parts | base85 and the bundled inflate/deflate against Python-made vectors; the JS PNG encoder round-tripped an odd-size (37×23) picture; compressed picture data seeded with comment-terminator sequences was split so the HTML comment tail contains none (`tools/test_page.mjs` on the real file) | All pass |
| Size | Counted | See the top. 1 MB is not reached |
| In a real browser, opened as a file | Chrome for Linux, without a graphics chip, `file://…/deeper.html`, by a test program (Puppeteer) | Ready after 0.4 seconds; the picture before the click has the same dots as the PNG; no strange letters from the bytes of the PNG; a click starts it, with sound; the arrow keys steer; the button for a photo saves a PNG that works. The page draws 56 to 59 times a second. The sound had one short gap in 4 seconds on that slow computer |
| The page of the project (`index.html`) | Chrome for Linux, from a local server, at the width of a desktop and of a phone, in English and Japanese, by a test program | The button changes `.png` to `.html`, the same `deeper.html` opens inside the page and starts with a click. Nothing is wider than the screen. A real phone was not tried |
| Through GitHub and back | After the first upload (`efbe90d`), a fresh clone was compared with the files that were uploaded, and the files that the public page sends were compared by SHA-256 | All 61 files are the same. `deeper.png` and `deeper.html` from the public page have the sum at the top of this file |
| It does not talk to the outside | Read the page: no outside address, no external reference. In Chrome, all requests were listed while it ran, and a test then tried a fetch, a picture and a WebSocket to an outside address from inside the page | Only the file itself was asked for. All three tries were refused by the rule in the page (`connect-src 'none'`, `default-src 'none'`). **Until 2026-12-30 this rule did nothing:** it stood in the body of the page, and browsers take it from the head only. The script now puts it there. The pictures that were made before, the photo as it was taken among them, do not have a rule that works; they made no connections either |

## Not checked

- This very file by hand in Chrome: see the table at the end. Firefox
  and Edge have not opened it at all.
- The touch pad and a gamepad.
- Phones (Android and iOS), including renaming the file there and
  opening it in a mobile browser.
- Renaming steps on Windows, macOS, Android and iOS as a reader would
  take them.
- Posting the picture to X or a similar service and downloading it
  back: that the inside is stripped there is expected from how such
  services rewrite pictures, but it was not tried with this file.
  Editing, resizing or re-saving the picture was likewise not tried.
- A real X68000: nothing here was compared with one, and the voice was
  not tried on one.
- Screen modes other than this picture's 256×256, and any disk or
  program other than the game inside.
- Snapshot/restore in the middle of a frame (the contract is between
  frames), and guest disk writes in a real title (DEEPER does not
  write; the copy-on-write diff path is unit-tested with simulated
  writes).

## Checked by hand (author)

"–" means that nothing was noted. The files of the first three rows are
older than the present `deeper.png`, which was made from the photo in the
second row. The last row is the present file.

| Date (Japan) | Browser | File | What happened |
|---|---|---|---|
| 2026-12-30, before 05:12 | Safari on a Mac | an earlier build, before the file was made again at 05:12. Its size and sum were not kept | the renamed file opened, and could be played by hand |
| 2026-12-30, 05:20 to 05:31 | Safari on a Mac | the build of 05:12, with a scene of the first stage: 934,882 bytes, SHA-256 `8f437cf28b03229ce1be8cfbc19ecad89998729cb8fdf1dc3f6822aa418071db` | it ran and could be played to the end of the game. Three photos were taken with the button, in the second stage, at GET OUT!, and at the title after it. All three pass `tools/verify_embedded.mjs` or its checks of the picture and the moment. The one at GET OUT! became `deeper.png` |
| 2026-12-30, 05:22 | Chrome on a Mac | the same build of 05:12 | it ran. Sound, keys: – |
| 2026-12-30, 05:57 | Safari on a Mac | the present file, SHA-256 `f2ed59b1…`, after it was published | it worked. Sound, keys: – |
