#!/usr/bin/env node
/* Run a core WASM once (init with the given inputs/state, no frames) and
   write its framebuffer as raw RGBA32, for make_png.py --rgba.
   Supports both export flavours: plain (init/fb_ptr, RGBA32) and
   x68k_* exports (x68k_init/x68k_framebuffer, RGB565).
   Usage: node extract_fb.mjs core.wasm bios cgrom disk state out.rgba
   Prints "WIDTH HEIGHT" on stdout. State may be "-" for cold boot. */
import { readFileSync, writeFileSync } from "node:fs";

const [wasmPath, biosPath, cgromPath, diskPath, statePath, outPath] =
  process.argv.slice(2);
const read = p => (p === "-" ? new Uint8Array(0) : readFileSync(p));
const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {});
const x = instance.exports;
const alloc = x.alloc ?? x.x68k_alloc;
const pass = bytes => {
  const ptr = alloc(Math.max(1, bytes.length));
  new Uint8Array(x.memory.buffer).set(bytes, ptr);
  return [ptr, bytes.length];
};
const args = [];
for (const p of [biosPath, cgromPath, diskPath, statePath]) args.push(...pass(read(p)));
let w, h, rgba;
if (x.init) {
  x.init(...args);
  w = x.fb_w(); h = x.fb_h();
  rgba = new Uint8Array(x.memory.buffer).slice(x.fb_ptr(), x.fb_ptr() + w * h * 4);
} else {
  const rc = x.x68k_init(...args);
  if (rc !== 0) { console.error("x68k_init rc", rc); process.exit(1); }
  w = x.x68k_width(); h = x.x68k_height();
  const src = new Uint16Array(x.memory.buffer, x.x68k_framebuffer(), w * h);
  rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = src[i], r = (v >> 11) & 31, g = (v >> 5) & 63, b = v & 31;
    rgba[i * 4] = (r << 3) | (r >> 2);
    rgba[i * 4 + 1] = (g << 2) | (g >> 4);
    rgba[i * 4 + 2] = (b << 3) | (b >> 2);
    rgba[i * 4 + 3] = 255;
  }
}
writeFileSync(outPath, rgba);
console.log(w, h);
