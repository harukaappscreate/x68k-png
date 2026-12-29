#!/usr/bin/env node
/* Node-side tests for the polyglot page script. Usage:
   node test_page.mjs dummy-deeper.png vectors.json outdir
   Evaluates the script embedded in the PNG (with a minimal document stub),
   checks base85/inflate against Python-made vectors, runs the embedded
   WASM core, and does photo-from-photo three generations. */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert";

const [pngPath, vectorsPath, outdir] = process.argv.slice(2);
mkdirSync(outdir, { recursive: true });
const png = readFileSync(pngPath);
const vectors = JSON.parse(readFileSync(vectorsPath, "utf8"));
const hex = h => new Uint8Array(Buffer.from(h, "hex"));
const eq = (a, b, what) => assert.deepStrictEqual(Buffer.from(a), Buffer.from(b), what);

function parseChunks(buf) {
  assert.deepStrictEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks = [];
  let pos = 8;
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    chunks.push({ type, data: buf.subarray(pos + 8, pos + 8 + len),
                  crc: buf.readUInt32BE(pos + 8 + len), offset: pos });
    pos += 12 + len;
  }
  assert.strictEqual(pos, buf.length, "chunk walk ends exactly at EOF");
  return chunks;
}
function extractScript(buf) {
  const prvt = parseChunks(buf).find(c => c.type === "prVt");
  assert(prvt, "prVt chunk present");
  const html = prvt.data.toString("utf8");
  const start = html.indexOf("<script>") + "<script>".length;
  const end = html.lastIndexOf("</scr" + "ipt>");
  assert(start >= 8 && end > start, "script found in prVt HTML");
  return { html, script: html.slice(start, end) };
}
function evalScript(script) {
  const sandbox = {
    console, TextEncoder, TextDecoder, Blob, URL, setTimeout,
    DecompressionStream, CompressionStream,
    document: { currentScript: { textContent: script },
                getElementById: () => null, body: { childNodes: [] } },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  return sandbox.__x68png;
}
async function coreFromPayload(api) {
  const parts = api.parseContainer(
    await new Promise((res, rej) => {
      try { res(api.inflateZlib(api.b85decode(api.STATIC_B85))); }
      catch (e) { rej(e); }
    }));
  const state = api.STATE_B85 ? api.inflateZlib(api.b85decode(api.STATE_B85))
                              : new Uint8Array(0);
  const { instance } = await WebAssembly.instantiate(parts.wasm, {});
  const core = api.adaptCore(instance.exports);
  const pass = bytes => {
    const ptr = core.alloc(Math.max(1, bytes.length));
    new Uint8Array(core.memory.buffer).set(bytes, ptr);
    return [ptr, bytes.length];
  };
  const args = [];
  for (const n of ["bios", "cgrom", "disk"]) args.push(...pass(parts[n]));
  args.push(...pass(state));
  core.init(...args);
  return { core, parts, state };
}
const fbOf = core => { /* RGBA32, converting RGB565 like the page does */
  const w = core.fb_w(), h = core.fb_h();
  if (core.fbFormat !== "rgb565")
    return new Uint8Array(core.memory.buffer)
      .slice(core.fb_ptr(), core.fb_ptr() + w * h * 4);
  const src = new Uint16Array(core.memory.buffer, core.fb_ptr(), w * h);
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = src[i], r = (v >> 11) & 31, g = (v >> 5) & 63, b = v & 31;
    rgba[i * 4] = (r << 3) | (r >> 2);
    rgba[i * 4 + 1] = (g << 2) | (g >> 4);
    rgba[i * 4 + 2] = (b << 3) | (b >> 2);
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
};
const snapOf = core => { /* snapshot_ptr may grow memory: view after the call */
  const ptr = core.snapshot_ptr(), len = core.snapshot_len();
  return new Uint8Array(core.memory.buffer).slice(ptr, ptr + len);
};

const { script } = extractScript(png);
const api = evalScript(script);

/* base85 + inflate against Python vectors */
assert.strictEqual(api.B85.length, 85);
assert(!/["'<>\\]/.test(api.B85), "alphabet has no HTML/JS-dangerous chars");
for (const v of vectors.b85) {
  eq(api.b85decode(v.enc), hex(v.hex), "b85decode matches Python");
  assert.strictEqual(api.b85encode(hex(v.hex)), v.enc, "b85encode matches Python");
}
for (const v of vectors.zlib)
  eq(api.inflateZlib(hex(v.comp)), hex(v.hex), "bundled inflate matches zlib");
console.log("PASS base85 + bundled inflate vs Python vectors");

/* bundled deflate (CompressionStream fallback) round-trips and compresses */
for (const v of vectors.zlib) {
  const raw = hex(v.hex);
  eq(api.inflateZlib(api.zlibDeflateFixed(raw)), raw, "deflateFixed round-trip");
}
const structured = new Uint8Array(200000);
for (let i = 0; i < structured.length; i++) structured[i] = (i >> 6) & 3;
const fixedOut = api.zlibDeflateFixed(structured);
assert(fixedOut.length < structured.length / 10, "deflateFixed actually compresses");
writeFileSync(`${outdir}/deflate-sample.z`, fixedOut);
writeFileSync(`${outdir}/deflate-sample.raw`, structured);
console.log(`PASS bundled deflate round-trip (${structured.length} -> ${fixedOut.length})`);

/* embedded core runs, snapshots, restores */
const { core, state } = await coreFromPayload(api);
assert(core.fb_w() > 0 && core.fb_h() > 0);
const fb0 = fbOf(core);
core.joy(0x08); /* right */
for (let i = 0; i < 30; i++) core.run_frame();
assert(core.audio_len() > 0, "audio produced");
const snap = snapOf(core);
assert(!Buffer.from(snap).equals(Buffer.from(state)), "snapshot advanced");
const again = await coreFromPayload(api);
const [ptr, len] = [again.core.alloc(snap.length), snap.length];
new Uint8Array(again.core.memory.buffer).set(snap, ptr);
again.core.restore(ptr, len);
eq(fbOf(again.core), fbOf(core), "restore reproduces framebuffer");
console.log("PASS embedded WASM init/run/audio/snapshot/restore");

/* photo from photo, three generations */
let curScript = script, curApi = api, curCore = core;
for (let gen = 1; gen <= 3; gen++) {
  curCore.joy(gen % 2 ? 0x02 : 0x04);
  for (let i = 0; i < 17; i++) curCore.run_frame();
  const rgba = fbOf(curCore), snapBytes = snapOf(curCore);
  const bytes = await curApi.buildPngBytes(
    new Uint8ClampedArray(rgba), curCore.fb_w(), curCore.fb_h(),
    snapBytes, curScript, curApi.HEAD_HTML);
  writeFileSync(`${outdir}/gen${gen}.png`, bytes);
  const chunks = parseChunks(Buffer.from(bytes));
  assert.deepStrictEqual(chunks.map(c => c.type).filter(t => t !== "IDAT"),
                         ["IHDR", "prVt", "IEND"], `gen${gen} chunk order`);
  const next = extractScript(Buffer.from(bytes));
  const nextApi = evalScript(next.script);
  eq(nextApi.inflateZlib(nextApi.b85decode(nextApi.STATE_B85)), snapBytes,
     `gen${gen} state survives photo`);
  const nextCore = (await coreFromPayload(nextApi)).core;
  eq(fbOf(nextCore), rgba, `gen${gen} picture == state framebuffer`);
  curScript = next.script; curApi = nextApi; curCore = nextCore;
  console.log(`PASS photo generation ${gen} (${bytes.length} bytes)`);
}

/* adversarial IDAT: comment terminators inside compressed data */
const evil = new Uint8Array(4096);
for (let i = 0; i < evil.length; i++) evil[i] = (i * 37) & 255;
for (let i = 100; i < evil.length; i += 251) { evil[i] = 45; evil[i + 1] = 45; evil[i + 2] = 62; }
for (let i = 200; i < evil.length; i += 389) {
  evil[i] = 45; evil[i + 1] = 45; evil[i + 2] = 33; evil[i + 3] = 62;
}
const rgba = new Uint8ClampedArray(4 * 4 * 4).fill(200);
const assembled = api.assemblePng(api.HEAD_HTML + "<scr" + "ipt>x</scr" + "ipt>",
                                  rgba, 4, 4, evil);
const chunks = parseChunks(Buffer.from(assembled));
const idat = Buffer.concat(chunks.filter(c => c.type === "IDAT").map(c => c.data));
eq(idat, evil, "IDAT payload preserved through splitting");
const prvt = chunks.find(c => c.type === "prVt");
const tail = assembled.subarray(prvt.offset + 8 + prvt.data.length);
assert(!Buffer.from(tail).includes(Buffer.from("-->")), "no --> in comment tail");
assert(!Buffer.from(tail).includes(Buffer.from("--!>")), "no --!> in comment tail");
console.log("PASS adversarial IDAT comment-terminator splitting");

/* odd-size picture for Python/PIL cross-check */
const w = 37, h = 23, pic = new Uint8ClampedArray(w * h * 4);
for (let i = 0; i < pic.length; i++) pic[i] = (i * 1103515245 >> 8) & 255;
writeFileSync(`${outdir}/odd.rgba`, pic);
writeFileSync(`${outdir}/odd.png`,
  await api.buildPngBytes(pic, w, h, new Uint8Array([1, 2, 3]), script, api.HEAD_HTML));
console.log("PASS odd-size PNG written for PIL cross-check");
console.log("ALL NODE TESTS PASS");
