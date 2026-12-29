#!/usr/bin/env node
/* Make a snapshot of a moment a person is playing (not the attract demo).
   Cold-boots DEEPER, presses button A at the title ("PRESS BUTTON"),
   then lets the first stage run to a fixed frame and snapshots there.
   From that moment the cursor keys steer and A/B act in the game;
   tools/verify_embedded.mjs checks that input changes the run.
   This is the interim scene: the distribution picture is meant to be
   replaced by a photo the author takes while playing (see
   tools/adopt_photo.py).
   Usage: node tools/make_playable_state.mjs <wasm> <srcDir> <outState> <outRgba> [frames]
   srcDir holds bios.bin, cgrom.dat, DEEPER-VOICE.XDF. Prints "WIDTH HEIGHT". */
import { readFileSync, writeFileSync } from "node:fs";

const [wasmPath, srcDir, outState, outRgba, framesArg] = process.argv.slice(2);
const totalFrames = Number(framesArg ?? 950); // 1/60 s frames from cold boot
const pressAt = 600, releaseAt = 615;         // title is up well before this

const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {});
const x = instance.exports;
const put = d => {
  const p = x.alloc(Math.max(1, d.length));
  new Uint8Array(x.memory.buffer).set(d, p);
  return [p, d.length];
};
const args = [];
for (const f of ["bios.bin", "cgrom.dat", "DEEPER-VOICE.XDF"])
  args.push(...put(readFileSync(`${srcDir}/${f}`)));
args.push(...put(new Uint8Array(0))); // cold boot, no snapshot
const rc = x.init(...args);
if (rc !== 0) { console.error("init rc", rc); process.exit(1); }

for (let i = 1; i <= totalFrames; i++) {
  if (i === pressAt) x.joy(0x20);      // button A: start the game
  if (i === releaseAt) x.joy(0);
  if (x.run_frame() !== 1) { console.error("run_frame failed at", i); process.exit(1); }
}
const w = x.fb_w(), h = x.fb_h();
const rgba = new Uint8Array(x.memory.buffer).slice(x.fb_ptr(), x.fb_ptr() + w * h * 4);
const sp = x.snapshot_ptr();
const state = new Uint8Array(x.memory.buffer).slice(sp, sp + x.snapshot_len());
writeFileSync(outState, state);
writeFileSync(outRgba, rgba);
console.error(`playable state: ${state.length} bytes at frame ${totalFrames} ` +
              `(button A pressed at ${pressAt}), picture ${w}x${h}`);
console.log(w, h);
