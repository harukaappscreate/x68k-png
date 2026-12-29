"use strict";
/* Page script for the PNG/HTML polyglot. This exact script text is embedded
   in the prVt chunk; on "take a photo" it rebuilds a new PNG from its own
   text (document.currentScript.textContent), swapping only STATE_B85 and
   the picture. No fetch, no network: everything is in these two strings. */
const STATIC_B85 = "__STATIC_B85__"; /* zlib(container: wasm+bios+cgrom+disk), base85 */
const STATE_B85 = "__STATE_B85__";   /* zlib(snapshot), base85; "" = cold boot */
const HEAD_HTML = __HEAD_JSON__;     /* the HTML before this script, for rebuilds */
const FILE_BASE = "__FILE_BASE__";
const SELF_TEXT = (typeof document !== "undefined" && document.currentScript)
  ? document.currentScript.textContent : "";

/* No connections: a browser takes this rule only from the head of a page. The bytes of the PNG in
   front of the page are text, so that everything written in the page is already in its body, where
   the rule would be ignored. The script puts it into the head, before it does anything else. */
if (typeof document !== "undefined" && document.head) {
  const rule = document.createElement("meta");
  rule.httpEquiv = "Content-Security-Policy";
  rule.content = "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; " +
    "img-src data: blob:; media-src blob:; connect-src 'none'; form-action 'none'";
  document.head.append(rule);
}

const FPS = 60;               /* initial pacing guess; corrected from audio length */
const AUDIO_RATE = 44100;     /* fallback if the core has no audio_rate() export */

/* ---------- base85 over HTML-safe printable ASCII ----------
   Alphabet: printable ASCII except  " ' < > \  (so it can sit in a JS string
   in an HTML script element with no escaping and can never form a tag or a
   comment opener). 4 bytes -> 5 chars (+25%, vs base64's +33%). */
const B85 = (() => { let s = "";
  for (let c = 33; c < 127 && s.length < 85; c++)
    if (c !== 34 && c !== 39 && c !== 60 && c !== 62 && c !== 92)
      s += String.fromCharCode(c);
  return s; })();
const B85_REV = (() => { const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < 85; i++) t[B85.charCodeAt(i)] = i; return t; })();

function b85encode(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 4) {
    const n = Math.min(4, bytes.length - i);
    let v = 0;
    for (let j = 0; j < 4; j++) v = v * 256 + (j < n ? bytes[i + j] : 0);
    const chars = new Array(5);
    for (let j = 4; j >= 0; j--) { chars[j] = B85[v % 85]; v = Math.floor(v / 85); }
    out += chars.slice(0, n + 1).join("");
  }
  return out;
}
function b85decode(str) {
  const out = [];
  for (let i = 0; i < str.length; i += 5) {
    const n = Math.min(5, str.length - i);
    let v = 0;
    for (let j = 0; j < 5; j++)
      v = v * 85 + (j < n ? B85_REV[str.charCodeAt(i + j)] : 84);
    const b = [Math.floor(v / 16777216) % 256, Math.floor(v / 65536) % 256,
               Math.floor(v / 256) % 256, v % 256];
    for (let j = 0; j < n - 1; j++) out.push(b[j]);
  }
  return new Uint8Array(out);
}

/* ---------- inflate (RFC 1951), fallback for DecompressionStream ----------
   DecompressionStream('deflate') is Baseline since 2023 (Chrome/Edge 80+,
   Firefox 113+, Safari 16.4+), but older browsers and some file:// setups
   may lack it, so a self-written inflate is bundled and used on any failure.
   It only has to handle zlib streams we produced ourselves. */
const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];

function inflateRaw(data, start) {
  let pos = start, bitBuf = 0, bitCnt = 0;
  const out = [];
  function bits(n) {
    while (bitCnt < n) { bitBuf |= data[pos++] << bitCnt; bitCnt += 8; }
    const v = bitBuf & ((1 << n) - 1); bitBuf >>= n; bitCnt -= n; return v;
  }
  function huffman(lengths) { /* canonical code: counts + symbols by code order */
    const counts = new Array(16).fill(0);
    for (const l of lengths) if (l) counts[l]++;
    const offs = new Array(16).fill(0);
    for (let i = 1; i < 16; i++) offs[i] = offs[i - 1] + counts[i - 1];
    const symbols = new Array(lengths.length);
    for (let s = 0; s < lengths.length; s++)
      if (lengths[s]) symbols[offs[lengths[s]]++] = s;
    return { counts, symbols };
  }
  function decode(h) {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len < 16; len++) {
      code |= bits(1);
      const count = h.counts[len];
      if (code - first < count) return h.symbols[index + (code - first)];
      index += count; first = (first + count) << 1; code <<= 1;
    }
    throw new Error("inflate: bad code");
  }
  for (;;) {
    const last = bits(1), type = bits(2);
    if (type === 0) { /* stored */
      bitBuf = 0; bitCnt = 0;
      const len = data[pos] | (data[pos + 1] << 8); pos += 4; /* skip LEN+NLEN */
      for (let i = 0; i < len; i++) out.push(data[pos++]);
    } else {
      let lit, dist;
      if (type === 1) { /* fixed */
        const ll = new Array(288), dd = new Array(32).fill(5);
        for (let i = 0; i < 288; i++) ll[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
        lit = huffman(ll); dist = huffman(dd);
      } else if (type === 2) { /* dynamic */
        const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
        const order = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
        const cl = new Array(19).fill(0);
        for (let i = 0; i < hclen; i++) cl[order[i]] = bits(3);
        const ch = huffman(cl);
        const lengths = new Array(hlit + hdist).fill(0);
        for (let i = 0; i < lengths.length;) {
          const sym = decode(ch);
          if (sym < 16) lengths[i++] = sym;
          else if (sym === 16) { const r = 3 + bits(2), v = lengths[i - 1];
            for (let j = 0; j < r; j++) lengths[i++] = v; }
          else if (sym === 17) { const r = 3 + bits(3); i += r; }
          else { const r = 11 + bits(7); i += r; }
        }
        lit = huffman(lengths.slice(0, hlit));
        dist = huffman(lengths.slice(hlit));
      } else throw new Error("inflate: bad block type");
      for (;;) {
        const sym = decode(lit);
        if (sym < 256) out.push(sym);
        else if (sym === 256) break;
        else {
          const li = sym - 257;
          const len = LEN_BASE[li] + bits(LEN_EXTRA[li]);
          const dsym = decode(dist);
          const d = DIST_BASE[dsym] + bits(DIST_EXTRA[dsym]);
          let from = out.length - d;
          for (let i = 0; i < len; i++) out.push(out[from++]);
        }
      }
    }
    if (last) break;
  }
  return new Uint8Array(out);
}
function inflateZlib(data) { /* zlib wrapper: 2-byte header, adler32 trailer */
  if (data.length < 2 || ((data[0] << 8) + data[1]) % 31 !== 0)
    throw new Error("not a zlib stream");
  if (data[1] & 0x20) throw new Error("zlib preset dictionary not supported");
  return inflateRaw(data, 2);
}
function zlibStored(data) { /* valid zlib stream with stored blocks (no compression) */
  const parts = [new Uint8Array([0x78, 0x01])];
  let off = 0;
  do {
    const n = Math.min(65535, data.length - off);
    const head = new Uint8Array(5);
    head[0] = (off + n >= data.length) ? 1 : 0;
    head[1] = n & 255; head[2] = n >> 8;
    head[3] = (~n) & 255; head[4] = (~n >> 8) & 255;
    parts.push(head, data.subarray(off, off + n));
    off += n;
  } while (off < data.length);
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) { a = (a + data[i]) % 65521; b = (b + a) % 65521; }
  const adler = (b << 16) | a;
  parts.push(new Uint8Array([(adler >>> 24) & 255, (adler >>> 16) & 255,
                             (adler >>> 8) & 255, adler & 255]));
  return concatBytes(parts);
}
function concatBytes(parts) {
  let total = 0; for (const p of parts) total += p.length;
  const out = new Uint8Array(total); let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
async function pipeThrough(transform, bytes) {
  const writer = transform.writable.getWriter();
  writer.write(bytes); writer.close();
  const reader = transform.readable.getReader();
  const chunks = [];
  for (;;) { const { done, value } = await reader.read();
    if (done) break; chunks.push(value); }
  return concatBytes(chunks);
}
async function unzlib(bytes) {
  if (typeof DecompressionStream !== "undefined") {
    try { return await pipeThrough(new DecompressionStream("deflate"), bytes); }
    catch (e) { /* fall through to bundled inflate */ }
  }
  return inflateZlib(bytes);
}
/* Self-written deflate (fixed Huffman, greedy LZ77) for browsers without
   CompressionStream, so a photo taken there is not stored uncompressed.
   Only used as a fallback; native compression is preferred when present. */
function deflateFixed(data) {
  const out = [];
  let bitBuf = 0, bitCnt = 0;
  function bits(value, n) { /* LSB-first fields */
    bitBuf |= value << bitCnt; bitCnt += n;
    while (bitCnt >= 8) { out.push(bitBuf & 255); bitBuf >>= 8; bitCnt -= 8; }
  }
  function huff(code, n) { /* Huffman codes are written MSB-first */
    let rev = 0;
    for (let i = 0; i < n; i++) rev = (rev << 1) | ((code >> i) & 1);
    bits(rev, n);
  }
  function lit(sym) {
    if (sym < 144) huff(0x30 + sym, 8);
    else if (sym < 256) huff(0x190 + sym - 144, 9);
    else if (sym < 280) huff(sym - 256, 7);
    else huff(0xC0 + sym - 280, 8);
  }
  bits(1, 1); bits(1, 2); /* final block, fixed Huffman */
  const head = new Int32Array(1 << 15).fill(-1);
  const prev = new Int32Array(data.length).fill(-1);
  const hash = i => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 32767;
  let i = 0;
  while (i < data.length) {
    let bestLen = 0, bestDist = 0;
    if (i + 2 < data.length) {
      let cand = head[hash(i)];
      for (let tries = 0; cand >= 0 && i - cand <= 32768 && tries < 8; tries++) {
        let len = 0;
        while (len < 258 && i + len < data.length &&
               data[cand + len] === data[i + len]) len++;
        if (len > bestLen) { bestLen = len; bestDist = i - cand; if (len >= 258) break; }
        cand = prev[cand];
      }
    }
    if (bestLen >= 3) {
      let li = LEN_BASE.length - 1;
      while (LEN_BASE[li] > bestLen) li--;
      lit(257 + li);
      if (LEN_EXTRA[li]) bits(bestLen - LEN_BASE[li], LEN_EXTRA[li]);
      let di = DIST_BASE.length - 1;
      while (DIST_BASE[di] > bestDist) di--;
      huff(di, 5);
      if (DIST_EXTRA[di]) bits(bestDist - DIST_BASE[di], DIST_EXTRA[di]);
      for (let j = 0; j < bestLen; j++) {
        if (i + j + 2 < data.length) {
          const h = hash(i + j); prev[i + j] = head[h]; head[h] = i + j;
        }
      }
      i += bestLen;
    } else {
      lit(data[i]);
      if (i + 2 < data.length) { const h = hash(i); prev[i] = head[h]; head[h] = i; }
      i++;
    }
  }
  lit(256);
  if (bitCnt > 0) out.push(bitBuf & 255);
  return new Uint8Array(out);
}
function zlibDeflateFixed(data) {
  const body = deflateFixed(data);
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) { a = (a + data[i]) % 65521; b = (b + a) % 65521; }
  const adler = (b << 16) | a;
  return concatBytes([new Uint8Array([0x78, 0x9C]), body,
    new Uint8Array([(adler >>> 24) & 255, (adler >>> 16) & 255,
                    (adler >>> 8) & 255, adler & 255])]);
}
async function zlibCompress(bytes) {
  if (typeof CompressionStream !== "undefined") {
    try { return await pipeThrough(new CompressionStream("deflate"), bytes); }
    catch (e) { /* fall through to bundled deflate */ }
  }
  const fixed = zlibDeflateFixed(bytes);
  const stored = zlibStored(bytes);
  return fixed.length < stored.length ? fixed : stored;
}

/* ---------- PNG writing (from the WASM framebuffer, never from canvas) ---------- */
const CRC_TABLE = (() => { const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0; }
  return t; })();
function crc32(bytes, crc) {
  let c = (crc === undefined ? 0xFFFFFFFF : crc ^ 0xFFFFFFFF) >>> 0;
  for (let i = 0; i < bytes.length; i++)
    c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function filterScanlines(rgba, w, h) { /* RGBA8, per-row filter choice */
  const stride = w * 4, out = new Uint8Array(h * (stride + 1));
  const cand = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y ? rgba.subarray((y - 1) * stride, y * stride) : null;
    let bestType = 0, bestScore = Infinity, best = null;
    for (let type = 0; type < 5; type++) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? row[i - 4] : 0, b = prev ? prev[i] : 0,
              c = (prev && i >= 4) ? prev[i - 4] : 0;
        let pred = 0;
        if (type === 1) pred = a;
        else if (type === 2) pred = b;
        else if (type === 3) pred = (a + b) >> 1;
        else if (type === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b),
                pc = Math.abs(p - c);
          pred = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        }
        const v = (row[i] - pred) & 255;
        cand[i] = v;
        score += v < 128 ? v : 256 - v;
        if (score >= bestScore) break;
      }
      if (score < bestScore) {
        bestScore = score; bestType = type; best = Uint8Array.from(cand);
        if (score === 0) break;
      }
    }
    out[y * (stride + 1)] = bestType;
    out.set(best, y * (stride + 1) + 1);
  }
  return out;
}
/* Assemble the polyglot. Layout:
     PNG signature, IHDR, prVt(HTML), IDAT..., IEND
   The HTML ends with an unterminated comment opener, so every PNG byte after
   the prVt data (its CRC, IDAT, IEND) sits inside that HTML comment and never
   renders as text. That only holds if the trailing bytes contain no comment
   terminator ("-->" or "--!>"); IDAT is split into more chunks to break any
   such sequence inside the compressed data, and padding spaces before the
   comment opener change the prVt CRC if a terminator would span a boundary. */
function assemblePng(htmlText, rgba, w, h, idatZlib) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h);
  ihdr[8] = 8; ihdr[9] = 6; /* 8-bit RGBA; compression/filter/interlace 0 */
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  let parts = [];
  for (let i = 0; i < idatZlib.length; i += 65536)
    parts.push(idatZlib.subarray(i, i + 65536));
  if (!parts.length) parts = [new Uint8Array(0)];
  const enc = new TextEncoder();
  for (let attempt = 0; attempt < 200; attempt++) {
    const pad = attempt < 16 ? attempt : 16;
    const html = enc.encode(htmlText + " ".repeat(pad) + "<" + "!--\n");
    const head = concatBytes([sig, pngChunk("IHDR", ihdr), pngChunk("prVt", html)]);
    const chunks = [], regions = [];
    let offset = head.length;
    for (let i = 0; i < parts.length; i++) {
      const ch = pngChunk("IDAT", parts[i]);
      regions.push({ start: offset + 8, end: offset + 8 + parts[i].length, part: i });
      chunks.push(ch); offset += ch.length;
    }
    const bytes = concatBytes([head].concat(chunks, [pngChunk("IEND", new Uint8Array(0))]));
    /* search only the bytes that land inside the HTML comment */
    const commentStart = head.length - 4; /* prVt CRC is the first commented byte */
    let bad = -1;
    for (let i = commentStart; i + 2 < bytes.length; i++) {
      if (bytes[i] === 45 && bytes[i + 1] === 45 &&
          (bytes[i + 2] === 62 || (bytes[i + 2] === 33 && bytes[i + 3] === 62))) {
        bad = i; break;
      }
    }
    if (bad < 0) return bytes;
    const region = regions.find(r => bad >= r.start && bad + 1 < r.end);
    if (region) { /* split this IDAT part between the two dashes */
      const at = bad - region.start + 1, part = parts[region.part];
      parts.splice(region.part, 1, part.subarray(0, at), part.subarray(at));
    } else if (attempt >= 16) {
      /* terminator spans a chunk boundary: re-split the first part to change
         chunk CRCs (padding alone only changes the prVt CRC) */
      const part = parts[0];
      if (part.length > 1)
        parts.splice(0, 1, part.subarray(0, 1), part.subarray(1));
    }
    /* otherwise the next attempt's extra padding space changes the prVt CRC */
  }
  throw new Error("could not hide PNG tail in HTML comment");
}
async function buildPngBytes(rgba, w, h, stateBytes, selfText, headHtml) {
  const stateB85 = stateBytes && stateBytes.length
    ? b85encode(await zlibCompress(stateBytes)) : "";
  /* replacer function, not a string: base85 contains "$" sequences that
     String.replace would otherwise interpret ($', $&, ...) */
  const script = (selfText || SELF_TEXT).replace(
    /const STATE_B85 = "[^"]*";/, () => 'const STATE_B85 = "' + stateB85 + '";');
  const html = (headHtml || HEAD_HTML) + "<scr" + "ipt>" + script + "</scr" + "ipt>";
  const idatZlib = await zlibCompress(filterScanlines(rgba, w, h));
  return assemblePng(html, rgba, w, h, idatZlib);
}

/* ---------- static payload container ----------
   "X68P1" + u32le lengths of wasm, bios, cgrom, disk + the four blobs. */
function parseContainer(buf) {
  const magic = "X68P1";
  for (let i = 0; i < 5; i++)
    if (buf[i] !== magic.charCodeAt(i)) throw new Error("bad payload container");
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const names = ["wasm", "bios", "cgrom", "disk"], out = {};
  let off = 5 + 16;
  for (let i = 0; i < 4; i++) {
    const len = dv.getUint32(5 + i * 4, true);
    out[names[i]] = buf.subarray(off, off + len); off += len;
  }
  return out;
}

/* ---------- WASM core ---------- */
let core = null;          /* wasm exports */
let originalState = null; /* snapshot bytes this photo was taken with */
let playing = false, soundOn = true;
let audioCtx = null, audioGain = null, audioNext = 0;
let reserve = 0.05; /* seconds of sound that are booked ahead */

function memU8() { return new Uint8Array(core.memory.buffer); }
function passBytes(bytes) { /* alloc + copy; returns [ptr, len] */
  const ptr = core.alloc(Math.max(1, bytes.length));
  memU8().set(bytes, ptr);
  return [ptr, bytes.length];
}
/* THE framebuffer conversion point. Two core flavours are supported:
   the plain exports (RGBA32) and the x68k_* exports (RGB565,
   little-endian u16 per pixel, as the native renderer produces). Both the
   canvas and the photo PNG encoder consume this function's RGBA output. */
function fbToRgba() {
  const w = core.fb_w(), h = core.fb_h(), ptr = core.fb_ptr();
  const rgba = new Uint8ClampedArray(w * h * 4);
  if (core.fbFormat === "rgb565") {
    const src = new Uint16Array(core.memory.buffer, ptr, w * h);
    for (let i = 0; i < w * h; i++) {
      const v = src[i], r = (v >> 11) & 31, g = (v >> 5) & 63, b = v & 31;
      rgba[i * 4] = (r << 3) | (r >> 2);
      rgba[i * 4 + 1] = (g << 2) | (g >> 4);
      rgba[i * 4 + 2] = (b << 3) | (b >> 2);
      rgba[i * 4 + 3] = 255;
    }
  } else {
    rgba.set(memU8().subarray(ptr, ptr + w * h * 4));
  }
  return { w, h, rgba };
}
/* Adapt the x68k_* exports to the page's internal core shape. */
function adaptCore(x) {
  if (x.init) return x; /* plain-export flavour */
  if (!x.x68k_init) throw new Error("core exports neither init nor x68k_init");
  let snapLen = 0;
  const check = rc => { if (rc !== 0) throw new Error("core returned " + rc); };
  return {
    memory: x.memory, fbFormat: "rgb565",
    alloc: x.x68k_alloc, dealloc: x.x68k_free,
    init: (...a) => check(x.x68k_init(...a)),
    run_frame: () => x.x68k_run_frame(),
    fb_ptr: x.x68k_framebuffer, fb_w: x.x68k_width, fb_h: x.x68k_height,
    key: x.x68k_key, joy: x.x68k_joy,
    audio_ptr: x.x68k_audio_ptr, audio_len: x.x68k_audio_len,
    audio_rate: x.x68k_audio_rate,
    snapshot_ptr: () => { snapLen = x.x68k_snapshot(); return x.x68k_snapshot_ptr(); },
    snapshot_len: () => snapLen,
    restore: (p, l) => check(x.x68k_restore(p, l)),
  };
}
async function loadCore() {
  const parts = parseContainer(await unzlib(b85decode(STATIC_B85)));
  const state = STATE_B85 ? await unzlib(b85decode(STATE_B85)) : new Uint8Array(0);
  originalState = state;
  const { instance } = await WebAssembly.instantiate(parts.wasm, {});
  core = adaptCore(instance.exports);
  const args = [];
  for (const name of ["bios", "cgrom", "disk"]) args.push(...passBytes(parts[name]));
  args.push(...passBytes(state));
  core.init(...args); /* core must copy what it keeps; buffers freed below */
  for (let i = 0; i < args.length; i += 2) core.dealloc(args[i], Math.max(1, args[i + 1]));
  return core;
}
function snapshotBytes() {
  const ptr = core.snapshot_ptr(), len = core.snapshot_len();
  return memU8().slice(ptr, ptr + len);
}

/* ---------- browser UI (skipped when there is no page, e.g. in tests) ---------- */
const KEYMAP = { /* KeyboardEvent.code -> X68000 scan code */
  Escape:0x01, Digit1:0x02, Digit2:0x03, Digit3:0x04, Digit4:0x05, Digit5:0x06,
  Digit6:0x07, Digit7:0x08, Digit8:0x09, Digit9:0x0A, Digit0:0x0B,
  Minus:0x0C, Equal:0x0D, Backslash:0x0E, Backspace:0x0F, Tab:0x10,
  KeyQ:0x11, KeyW:0x12, KeyE:0x13, KeyR:0x14, KeyT:0x15, KeyY:0x16, KeyU:0x17,
  KeyI:0x18, KeyO:0x19, KeyP:0x1A, BracketLeft:0x1C, Enter:0x1D, NumpadEnter:0x1D,
  KeyA:0x1E, KeyS:0x1F, KeyD:0x20, KeyF:0x21, KeyG:0x22, KeyH:0x23, KeyJ:0x24,
  KeyK:0x25, KeyL:0x26, Semicolon:0x27, Quote:0x28, BracketRight:0x29,
  KeyZ:0x2A, KeyX:0x2B, KeyC:0x2C, KeyV:0x2D, KeyB:0x2E, KeyN:0x2F, KeyM:0x30,
  Comma:0x31, Period:0x32, Slash:0x33, Space:0x35,
  ArrowLeft:0x3B, ArrowUp:0x3C, ArrowRight:0x3D, ArrowDown:0x3E,
  ShiftLeft:0x70, ShiftRight:0x70, ControlLeft:0x71, ControlRight:0x71
};
const JOYMAP = { ArrowUp:0x01, ArrowDown:0x02, ArrowLeft:0x04, ArrowRight:0x08,
                 KeyZ:0x20, Space:0x20, KeyX:0x40 }; /* core PPI joy bits */

function initUi() {
  const cv = document.getElementById("cv");
  if (!cv) return;
  const ctx = cv.getContext("2d");
  const msg = document.getElementById("msg");
  const btnPlay = document.getElementById("btnPlay");
  /* remove the stray PNG-header text nodes that precede the HTML */
  for (const node of Array.from(document.body.childNodes))
    if (node.nodeType === 3) node.remove();

  let ready = false, lastTime = 0, acc = 0;
  const joyHeld = new Set(); /* "k:ArrowUp" / "t:32" style entries */

  function setMsg(en, ja) { msg.textContent = en + " / " + ja; }
  function draw() {
    const { w, h, rgba } = fbToRgba();
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    ctx.putImageData(new ImageData(rgba, w, h), 0, 0);
  }
  function pushJoy() {
    let bits = 0;
    for (const id of joyHeld) bits |= Number(id.split(":")[1]);
    if (core) core.joy(bits);
  }
  function ensureAudio() { /* must be called from a user gesture */
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audioCtx = new AC();
      audioGain = audioCtx.createGain();
      audioGain.gain.value = soundOn ? 1 : 0;
      audioGain.connect(audioCtx.destination);
      audioNext = 0;
    }
    if (audioCtx.state === "suspended") audioCtx.resume();
  }
  function playAudioFrame() {
    if (!audioCtx || !soundOn) return;
    const ptr = core.audio_ptr(), len = core.audio_len(); /* i16 stereo samples */
    if (!len) return;
    const rate = core.audio_rate ? core.audio_rate() : AUDIO_RATE;
    const src = new Int16Array(core.memory.buffer, ptr, len);
    const frames = Math.floor(len / 2);
    const buf = audioCtx.createBuffer(2, frames, rate);
    for (let ch = 0; ch < 2; ch++) {
      const dst = buf.getChannelData(ch);
      for (let i = 0; i < frames; i++) dst[i] = src[i * 2 + ch] / 32768;
    }
    const node = audioCtx.createBufferSource();
    node.buffer = buf; node.connect(audioGain);
    const now = audioCtx.currentTime;
    if (audioNext < now + 0.005) { /* the first piece, or it came too late: a little more in reserve */
      if (audioNext) reserve = Math.min(0.12, reserve * 1.3);
      audioNext = now + reserve;
    }
    if (audioNext > now + reserve + 0.1) return; /* far ahead: leave a piece out */
    node.start(audioNext);
    audioNext += frames / rate;
  }
  let frameMs = 1000 / FPS, padBits = 0;
  function pollGamepad() {
    if (!navigator.getGamepads) return;
    let bits = 0;
    for (const gp of navigator.getGamepads()) {
      if (!gp) continue;
      const b = i => gp.buttons[i] && gp.buttons[i].pressed;
      if (b(12) || gp.axes[1] < -0.5) bits |= 0x01;
      if (b(13) || gp.axes[1] > 0.5) bits |= 0x02;
      if (b(14) || gp.axes[0] < -0.5) bits |= 0x04;
      if (b(15) || gp.axes[0] > 0.5) bits |= 0x08;
      if (b(0)) bits |= 0x20; /* A */
      if (b(1)) bits |= 0x40; /* B */
    }
    if (bits !== padBits) {
      joyHeld.delete("g:" + padBits);
      padBits = bits;
      if (bits) joyHeld.add("g:" + bits);
      pushJoy();
    }
  }
  function frame(now) {
    if (!playing) return;
    requestAnimationFrame(frame);
    pollGamepad();
    if (!lastTime) lastTime = now;
    acc += Math.min(250, now - lastTime); lastTime = now;
    let steps = 0;
    while (acc >= frameMs && steps < 4) {
      core.run_frame();
      /* pace by the core's own frame period: audio frames / sample rate
         (X68000 core: 866/48000 = 18.0ms, i.e. ~55.4 fps, not 60) */
      const alen = core.audio_len();
      if (alen > 0) {
        const rate = core.audio_rate ? core.audio_rate() : AUDIO_RATE;
        frameMs = Math.min(50, Math.max(5, (alen / 2) / rate * 1000));
      }
      playAudioFrame();
      acc -= frameMs; steps++;
    }
    if (steps === 4) acc = 0; /* drop backlog instead of spiralling */
    if (steps) draw();
  }
  function setPlaying(on) {
    if (!ready) return;
    playing = on;
    btnPlay.textContent = on ? "⏸ Pause / 一時停止" : "▶ Play / 再生";
    if (on) {
      ensureAudio(); lastTime = 0; acc = 0; audioNext = 0;
      requestAnimationFrame(frame);
      setMsg("Playing. Arrow keys / Z / X / Space.", "再生中。矢印キー／Z／X／スペースで操作できます。");
    } else setMsg("Paused. Click the picture to continue.", "一時停止中。絵をクリックすると続きから動きます。");
  }
  cv.addEventListener("click", () => setPlaying(!playing));
  btnPlay.addEventListener("click", () => setPlaying(!playing));

  document.getElementById("btnPhoto").addEventListener("click", async () => {
    if (!ready) return;
    /* copy picture + state synchronously, between frames, so they match */
    const { w, h, rgba } = fbToRgba();
    const state = snapshotBytes();
    setMsg("Making your photo…", "写真を作っています…");
    try {
      const png = await buildPngBytes(rgba, w, h, state);
      const d = new Date(), p = n => String(n).padStart(2, "0");
      const name = FILE_BASE + "-photo-" + d.getFullYear() + p(d.getMonth() + 1) +
        p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + ".png";
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([png], { type: "image/png" }));
      a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      setMsg("Saved " + name + " — rename it to .html to continue from there.",
             name + " を保存しました。.html に変えると続きから動きます。");
    } catch (e) {
      setMsg("Photo failed: " + e.message, "写真に失敗しました: " + e.message);
    }
  });
  const btnSound = document.getElementById("btnSound");
  btnSound.addEventListener("click", () => {
    soundOn = !soundOn;
    if (audioGain) audioGain.gain.value = soundOn ? 1 : 0;
    btnSound.textContent = soundOn ? "🔊 Sound on / 音あり" : "🔇 Sound off / 音なし";
  });
  document.getElementById("btnPad").addEventListener("click", () =>
    document.getElementById("pad").classList.toggle("show"));
  document.getElementById("btnReset").addEventListener("click", () => {
    if (!ready) return;
    const [ptr, len] = passBytes(originalState);
    core.restore(ptr, len);
    core.dealloc(ptr, Math.max(1, len));
    draw();
    setMsg("Back to this photo's moment.", "この写真の瞬間に戻りました。");
  });

  const down = new Set(); /* X68000 keys that are held */
  window.addEventListener("keydown", e => {
    if (!ready || e.repeat) { if (KEYMAP[e.code] !== undefined) e.preventDefault(); return; }
    const code = KEYMAP[e.code];
    if (code !== undefined) { e.preventDefault(); down.add(code); core.key(code, 1); }
    if (JOYMAP[e.code]) { joyHeld.add("k:" + JOYMAP[e.code]); pushJoy(); }
  });
  window.addEventListener("keyup", e => {
    if (!ready) return;
    const code = KEYMAP[e.code];
    if (code !== undefined) { down.delete(code); core.key(code, 0); }
    if (JOYMAP[e.code]) { joyHeld.delete("k:" + JOYMAP[e.code]); pushJoy(); }
  });
  window.addEventListener("blur", () => { /* another window: let go of everything */
    joyHeld.clear(); pushJoy();
    for (const code of down) core.key(code, 0);
    down.clear();
  });

  const TOUCH_KEY = { 1:0x3C, 2:0x3E, 4:0x3B, 8:0x3D, 32:0x35 }; /* dpad/A also send keys */
  for (const btn of document.querySelectorAll("#pad button[data-joy]")) {
    const bit = Number(btn.dataset.joy);
    const press = e => { e.preventDefault(); if (!ready) return;
      joyHeld.add("t:" + bit); pushJoy();
      if (TOUCH_KEY[bit]) core.key(TOUCH_KEY[bit], 1); };
    const release = e => { e.preventDefault(); if (!ready) return;
      joyHeld.delete("t:" + bit); pushJoy();
      if (TOUCH_KEY[bit]) core.key(TOUCH_KEY[bit], 0); };
    btn.addEventListener("pointerdown", press);
    btn.addEventListener("pointerup", release);
    btn.addEventListener("pointercancel", release);
    btn.addEventListener("pointerleave", release);
    btn.addEventListener("contextmenu", e => e.preventDefault());
  }

  loadCore().then(() => {
    ready = true;
    draw(); /* the same picture as the PNG, before any click */
    const { rgba } = fbToRgba();
    let blank = true;
    for (let i = 0; i < rgba.length; i += 4)
      if (rgba[i] || rgba[i + 1] || rgba[i + 2]) { blank = false; break; }
    if (originalState.length && blank) {
      core.run_frame(); draw(); /* core did not render on init; nudge one frame */
    }
    setMsg("Click the picture to continue from this moment, with sound.",
           "絵をクリックすると、この瞬間の続きから音付きで動きます。");
  }).catch(e => setMsg("Failed to load: " + e.message, "読み込みに失敗しました: " + e.message));
}
if (typeof document !== "undefined") initUi();

/* exposed for the test harness (tools/test_page.mjs); harmless in the page */
globalThis.__x68png = { B85, b85encode, b85decode, inflateZlib, zlibStored,
  zlibDeflateFixed,
  crc32, filterScanlines, assemblePng, buildPngBytes, parseContainer, adaptCore,
  STATIC_B85, STATE_B85, HEAD_HTML, SELF_TEXT };
