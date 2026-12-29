// Node check for x68k-wasm: no imports, init from the snapshot taken by
// snaptool, run 600 frames, compare frame/audio/snapshot fingerprints
// against the native run (out/run.log).
// Usage: node tools/check_wasm.mjs [wasm] [srcDir] [outDir]
import fs from 'node:fs';

const wasmPath = process.argv[2] ?? 'target/wasm32-unknown-unknown/wasm/x68k_wasm.wasm';
const srcDir = process.argv[3] ?? '../pyxel-x68k/src'; // bios.bin, cgrom.dat, DEEPER-VOICE.XDF
const outDir = process.argv[4] ?? 'out';

const bytes = fs.readFileSync(wasmPath);
const mod = new WebAssembly.Module(bytes);
console.log('imports:', WebAssembly.Module.imports(mod));
console.log('exports:', WebAssembly.Module.exports(mod).map(e => e.name).join(' '));

const { instance } = await WebAssembly.instantiate(bytes, {});
const x = instance.exports;
const mem = () => new Uint8Array(x.memory.buffer);

function put(data) {
  const p = x.alloc(data.length);
  mem().set(data, p);
  return [p, data.length];
}
const bios = put(fs.readFileSync(`${srcDir}/bios.bin`));
const cgrom = put(fs.readFileSync(`${srcDir}/cgrom.dat`));
const disk = put(fs.readFileSync(`${srcDir}/DEEPER-VOICE.XDF`));
const state = put(fs.readFileSync(`${outDir}/state.bin`));

let rc = x.init(bios[0], bios[1], cgrom[0], cgrom[1], disk[0], disk[1], state[0], state[1]);
console.log('init rc', rc, 'size', x.fb_w(), 'x', x.fb_h(), 'audio rate', x.audio_rate());
if (rc !== 0) process.exit(1);

// Snapshot right after init must reproduce state.bin byte for byte.
const sp0 = x.snapshot_ptr();
const n0 = x.snapshot_len();
const snap0 = Buffer.from(mem().slice(sp0, sp0 + n0));
console.log('snapshot-after-init identical to state.bin:',
  snap0.equals(fs.readFileSync(`${outDir}/state.bin`)));

function fnv(buf) {
  let h = 0xcbf29ce484222325n;
  for (const b of buf) { h ^= BigInt(b); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
  return h.toString(16).padStart(16, '0');
}

const t0 = Date.now();
let firstHash = '', lastHash = '';
const audioChunks = [];
for (let i = 0; i < 600; i++) {
  if (x.x68k_run_vsync_frame() !== 1) { console.log('run_frame failed at', i); process.exit(1); }
  const w = x.fb_w(), h = x.fb_h();
  const rgba = mem().slice(x.fb_ptr(), x.fb_ptr() + w * h * 4);
  const rgb565 = Buffer.alloc(w * h * 2);
  for (let i = 0; i < w * h; i++) {
    const r = rgba[i * 4] >> 3, g = rgba[i * 4 + 1] >> 2, b = rgba[i * 4 + 2] >> 3;
    const v = (r << 11) | (g << 5) | b;
    rgb565[i * 2] = v & 0xff; rgb565[i * 2 + 1] = v >> 8;
  }
  const hash = fnv(rgb565);
  if (i === 0) firstHash = hash;
  lastHash = hash;
  const alen = x.audio_len();
  audioChunks.push(Buffer.from(mem().slice(x.audio_ptr(), x.audio_ptr() + alen * 2)));
}
const audio = Buffer.concat(audioChunks);
console.log(`600 frames in ${Date.now() - t0} ms`);
console.log('frame hash first', firstHash, 'last', lastHash);
console.log('audio fnv1a64', fnv(audio), `(${audio.length / 2} i16)`);

const sp1 = x.snapshot_ptr();
const n1 = x.snapshot_len();
const snap1 = Buffer.from(mem().slice(sp1, sp1 + n1));
console.log('final snapshot', n1, 'bytes fnv1a64', fnv(snap1));
console.log('final snapshot identical to native state_after600.bin:',
  snap1.equals(fs.readFileSync(`${outDir}/state_after600.bin`)));

// Restore the start state again and step a few frames (key/joy smoke).
rc = x.restore(state[0], state[1]);
x.joy(0x20);
x.key(0x35, 1);
x.key(0x35, 0);
const cyc0 = x.x68k_cycles_hi() * 2 ** 32 + x.x68k_cycles_lo();
for (let i = 0; i < 60; i++) x.run_frame();
const cyc1 = x.x68k_cycles_hi() * 2 ** 32 + x.x68k_cycles_lo();
console.log('60 run_frame (1/60s each) advanced cycles:', cyc1 - cyc0, 'audio i16 last frame:', x.audio_len());
console.log('restore rc', rc, 'cycles', x.x68k_cycles_hi() * 2 ** 32 + x.x68k_cycles_lo());
for (const [p, l] of [bios, cgrom, disk, state]) x.dealloc(p, l);
