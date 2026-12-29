#!/usr/bin/env node
/* Verify a deeper.png (or a photo taken from it) using only what is
   embedded in that file: the WASM core, bios/cgrom/disk and snapshot
   are extracted from the file itself, never from out/.
     - PNG chunk order / CRCs, picture pixels == framebuffer of the
       embedded snapshot before any frame runs
     - snapshot right after init == embedded snapshot, byte for byte
     - 600 frames three ways (continue / restore once / restore 3x200):
       per-frame picture hashes, all audio samples, final snapshot bytes
     - input: 120 frames with no input vs Left vs Right vs button A
       must diverge (a demo scene would ignore the arrows)
   Usage: node tools/verify_embedded.mjs <file.png> [--frames 600] [--json]
   Exit code 0 only if every check passes. */
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";

const pngPath = process.argv[2];
const frames = Number((process.argv.find(a => a.startsWith("--frames=")) ?? "--frames=600").split("=")[1]);
const asJson = process.argv.includes("--json");
const buf = readFileSync(pngPath);
const sha256 = b => createHash("sha256").update(b).digest("hex");
const results = { file: pngPath, bytes: buf.length, sha256: sha256(buf), checks: {} };
const fail = msg => { results.error = msg; report(); process.exit(1); };
function report() {
  if (asJson) { console.log(JSON.stringify(results, null, 1)); return; }
  console.log(`${results.file}: ${results.bytes} bytes, SHA-256 ${results.sha256}`);
  for (const [k, v] of Object.entries(results.checks)) console.log(`  ${k}: ${v}`);
  if (results.error) console.log(`  FAIL: ${results.error}`);
}

/* ---- PNG structure + picture pixels ---- */
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = b => { let c = 0xffffffff; for (const v of b) c = CRC_TABLE[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
if (!buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) fail("not a PNG");
const chunks = [];
for (let pos = 8; pos < buf.length;) {
  const len = buf.readUInt32BE(pos), type = buf.toString("ascii", pos + 4, pos + 8);
  const data = buf.subarray(pos + 8, pos + 8 + len);
  if (crc32(Buffer.concat([Buffer.from(type), data])) !== buf.readUInt32BE(pos + 8 + len))
    fail(`bad CRC in ${type}`);
  chunks.push({ type, data }); pos += 12 + len;
  if (pos > buf.length) fail("chunk walk overruns file");
}
const kinds = chunks.map(c => c.type).filter(t => t !== "IDAT");
if (JSON.stringify(kinds) !== JSON.stringify(["IHDR", "prVt", "IEND"]))
  fail(`chunk order ${kinds.join(",")}`);
results.checks.chunks = "IHDR, prVt, IDAT..., IEND; all CRCs ok; walk ends at EOF";
const ihdr = chunks[0].data;
const pw = ihdr.readUInt32BE(0), ph = ihdr.readUInt32BE(4);
if (ihdr[8] !== 8 || ihdr[9] !== 6 || ihdr[12] !== 0) fail("picture is not 8-bit RGBA non-interlaced");
const raw = inflateSync(Buffer.concat(chunks.filter(c => c.type === "IDAT").map(c => c.data)));
const stride = pw * 4, pixels = Buffer.alloc(stride * ph);
for (let y = 0, p = 0; y < ph; y++) {
  const f = raw[p++], line = raw.subarray(p, p + stride); p += stride;
  const out = pixels.subarray(y * stride, (y + 1) * stride);
  const prev = y ? pixels.subarray((y - 1) * stride, y * stride) : null;
  for (let i = 0; i < stride; i++) {
    const a = i >= 4 ? out[i - 4] : 0, b = prev ? prev[i] : 0, c = prev && i >= 4 ? prev[i - 4] : 0;
    let v = line[i];
    if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
    else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
      v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
    else if (f !== 0) fail(`bad PNG filter ${f}`);
    out[i] = v & 255;
  }
}
results.picture = { width: pw, height: ph };

/* ---- extract the embedded page payloads ---- */
const html = chunks.find(c => c.type === "prVt").data.toString("utf8");
const s0 = html.indexOf("<script>") + 8, s1 = html.lastIndexOf("</scr" + "ipt>");
if (s0 < 8 || s1 <= s0) fail("no script in prVt chunk");
const script = html.slice(s0, s1);
const sandbox = { console, TextEncoder, TextDecoder, Blob, URL, setTimeout,
  DecompressionStream, CompressionStream,
  document: { currentScript: { textContent: script },
              getElementById: () => null, body: { childNodes: [] } } };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(script, sandbox);
const api = sandbox.__x68png;
if (!api) fail("page script did not expose its test API");
const parts = api.parseContainer(api.inflateZlib(api.b85decode(api.STATIC_B85)));
const state = api.STATE_B85 ? api.inflateZlib(api.b85decode(api.STATE_B85)) : new Uint8Array(0);
results.embedded = {
  wasm_bytes: parts.wasm.length, wasm_sha256: sha256(parts.wasm),
  bios_bytes: parts.bios.length, cgrom_bytes: parts.cgrom.length,
  disk_bytes: parts.disk.length,
  state_bytes: state.length, state_sha256: sha256(state),
};
if (!state.length) fail("no embedded snapshot");

async function boot(stateBytes) {
  const { instance } = await WebAssembly.instantiate(parts.wasm, {});
  const core = api.adaptCore(instance.exports);
  const pass = d => { const p = core.alloc(Math.max(1, d.length));
    new Uint8Array(core.memory.buffer).set(d, p); return [p, d.length]; };
  const args = [];
  for (const n of ["bios", "cgrom", "disk"]) args.push(...pass(parts[n]));
  args.push(...pass(stateBytes));
  if (core.init(...args) !== 0) fail("embedded core init failed");
  return core;
}
const fbOf = core => {
  const w = core.fb_w(), h = core.fb_h();
  if (core.fbFormat !== "rgb565")
    return Buffer.from(new Uint8Array(core.memory.buffer).slice(core.fb_ptr(), core.fb_ptr() + w * h * 4));
  const src = new Uint16Array(core.memory.buffer, core.fb_ptr(), w * h);
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) { const v = src[i], r = (v >> 11) & 31, g = (v >> 5) & 63, b = v & 31;
    rgba[i * 4] = (r << 3) | (r >> 2); rgba[i * 4 + 1] = (g << 2) | (g >> 4);
    rgba[i * 4 + 2] = (b << 3) | (b >> 2); rgba[i * 4 + 3] = 255; }
  return rgba;
};
const snapOf = core => { const p = core.snapshot_ptr();
  return Buffer.from(new Uint8Array(core.memory.buffer).slice(p, p + core.snapshot_len())); };
const fnv = b => sha256(b); /* frame/audio/snapshot fingerprints */

/* picture == embedded moment */
{
  const core = await boot(state);
  if (core.fb_w() !== pw || core.fb_h() !== ph) fail("framebuffer size != picture size");
  if (!fbOf(core).equals(pixels)) fail("picture pixels != framebuffer of embedded snapshot");
  results.checks.picture = `${pw}x${ph}, pixel-identical to the embedded moment`;
  if (!snapOf(core).equals(Buffer.from(state))) fail("snapshot after init != embedded snapshot");
  results.checks.snapshot_identity = "snapshot right after init is byte-identical to the embedded snapshot";
}

/* ---- 600 frames, three ways, embedded core only ---- */
async function runCollect(core, n, joyBits = 0) {
  const hashes = [], audio = [];
  core.joy(joyBits);
  /* Step by whole vsync frames: the page's 1/60 s run_frame keeps a
     host-side phase that is not in the snapshot, so final snapshot
     bytes can differ after a restore even though every picture and
     audio sample agrees. Vsync stepping is the exact comparison. */
  const step = core.x68k_run_vsync_frame ?? core.run_frame;
  for (let i = 0; i < n; i++) {
    if (step() !== 1) fail("run_frame failed");
    hashes.push(fnv(fbOf(core)));
    const alen = core.audio_len();
    audio.push(Buffer.from(new Uint8Array(core.memory.buffer)
      .slice(core.audio_ptr(), core.audio_ptr() + alen * 2)));
  }
  core.joy(0);
  return { hashes, audio: Buffer.concat(audio), snap: snapOf(core) };
}
const t0 = Date.now();
const a = await runCollect(await boot(state), frames);
const bCore = await boot(state);
{ const p = bCore.alloc(state.length);
  new Uint8Array(bCore.memory.buffer).set(state, p);
  if (bCore.restore(p, state.length) !== 0) fail("restore failed"); }
const b = await runCollect(bCore, frames);
let cur = Buffer.from(state); const cHashes = [], cAudio = []; let cSnap = null;
for (let leg = 0; leg < 3; leg++) {
  const r = await runCollect(await boot(cur), Math.floor(frames / 3));
  cHashes.push(...r.hashes); cAudio.push(r.audio); cur = r.snap; cSnap = r.snap;
}
const c = { hashes: cHashes, audio: Buffer.concat(cAudio), snap: cSnap };
const secs = (Date.now() - t0) / 1000;
for (const [name, r] of [["restore-once", b], ["restore-3x", c]]) {
  const match = r.hashes.filter((h, i) => h === a.hashes[i]).length;
  if (match !== frames || !r.audio.equals(a.audio) || !r.snap.equals(a.snap))
    fail(`${name} diverged: frames ${match}/${frames}, audio equal ${r.audio.equals(a.audio)}, final snapshot equal ${r.snap.equals(a.snap)}`);
}
results.checks.frames600 =
  `${frames}/${frames} frame pictures, ${a.audio.length / 2} audio samples and the final ` +
  `snapshot agree (continue vs restore-once vs restore-3x), embedded core only`;
results.frames_detail = { first_hash: a.hashes[0], last_hash: a.hashes[frames - 1],
  audio_samples: a.audio.length / 2, audio_sha256: fnv(a.audio),
  final_snapshot_bytes: a.snap.length, final_snapshot_sha256: fnv(a.snap),
  node_seconds_for_3x600: Number(secs.toFixed(2)),
  node_fps_one_run_estimate: Math.round(frames / (secs / 3)) };

/* ---- input must matter (not a demo) ---- */
const inputRuns = {};
for (const [name, bits] of [["none", 0], ["left", 0x04], ["right", 0x08], ["buttonA", 0x20]]) {
  const r = await runCollect(await boot(state), 120, bits);
  inputRuns[name] = { last_hash: r.hashes[119], snap_sha256: fnv(r.snap) };
}
const distinct = new Set(Object.values(inputRuns).map(r => r.snap_sha256)).size;
if (distinct !== 4) fail(`input runs did not all diverge (${distinct}/4 distinct)`);
results.checks.input = "120 frames: no-input / Left / Right / button A all end in different states";
results.input_detail = inputRuns;

report();
