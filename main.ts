// PNG squeeze: lossless recompression of 1280x720 RGBA screenshots.
// Decode, reduce the colour type (palette / grey / RGB / RGBA, tRNS key when a single
// transparent value exists), screen per-scanline filters at zlib level 6 (fixed,
// minimum-sum, fewest-pairs and per-row brute force), then re-encode the winner
// with zlib level 9 and with a lazy-matching optimal-parse DEFLATE of our own,
// keeping the smallest stream. Deterministic: fixed work, no clock, no random.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280, H = 720;

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(b, s = 0, e = b.length) { let c = -1; for (let i = s; i < e; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)], 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function pngOf(chunks) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let n = 8; for (const c of chunks) n += c.length;
  const out = new Uint8Array(n); out.set(sig); let p = 8;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}
function ihdrOf(w, h, ct) {
  const d = new Uint8Array(13); const dv = new DataView(d.buffer);
  dv.setUint32(0, w); dv.setUint32(4, h); d[8] = 8; d[9] = ct; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}

// ---------- decode ----------
function decodePng(buf) {
  let p = 8; let w = 0, h = 0, ct = 0; let plte = null; let trns = null; const idat = [];
  while (p < buf.length) {
    const dv = new DataView(buf.buffer, buf.byteOffset + p, 12);
    const len = dv.getUint32(0);
    const type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]; h = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]; ct = data[9]; }
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const total = idat.reduce((a, c) => a + c.length, 0);
  const comp = new Uint8Array(total); let o = 0;
  for (const c of idat) { comp.set(c, o); o += c.length; }
  const raw = inflateSync(comp);
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = W * ch;
  const rgba = new Uint8Array(W * H * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < H; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const pa = a + b - c, paA = Math.abs(pa - a), paB = Math.abs(pa - b), paC = Math.abs(pa - c);
        v = (v + (paA <= paB && paA <= paC ? a : paB <= paC ? b : c)) & 255;
      }
      cur[x] = v;
    }
    // expand to RGBA
    const dst = y * W * 4;
    if (ct === 6) rgba.set(cur, dst);
    else if (ct === 2) { for (let i = 0; i < W; i++) { rgba[dst + i * 4] = cur[i * 3]; rgba[dst + i * 4 + 1] = cur[i * 3 + 1]; rgba[dst + i * 4 + 2] = cur[i * 3 + 2]; rgba[dst + i * 4 + 3] = 255; } }
    else if (ct === 0) { for (let i = 0; i < W; i++) { const g = cur[i]; rgba[dst + i * 4] = g; rgba[dst + i * 4 + 1] = g; rgba[dst + i * 4 + 2] = g; rgba[dst + i * 4 + 3] = 255; } }
    else if (ct === 4) { for (let i = 0; i < W; i++) { const g = cur[i * 2]; rgba[dst + i * 4] = g; rgba[dst + i * 4 + 1] = g; rgba[dst + i * 4 + 2] = g; rgba[dst + i * 4 + 3] = cur[i * 2 + 1]; } }
    else if (ct === 3) { for (let i = 0; i < W; i++) { const idx = cur[i] * 3; rgba[dst + i * 4] = plte[idx]; rgba[dst + i * 4 + 1] = plte[idx + 1]; rgba[dst + i * 4 + 2] = plte[idx + 2]; rgba[dst + i * 4 + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255; } }
    prev = cur;
  }
  return rgba;
}

// ---------- filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let p = 0;
    if (type === 1) p = a;
    else if (type === 2) p = b;
    else if (type === 3) p = (a + b) >> 1;
    else if (type === 4) { const pa = a + b - c, dA = Math.abs(pa - a), dB = Math.abs(pa - b), dC = Math.abs(pa - c); p = dA <= dB && dA <= dC ? a : dB <= dC ? b : c; }
    out[x] = (cur[x] - p) & 255;
  }
}
function signedSum(row) { let s = 0; for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; } return s; }

function filtered(samples, bpp, choice) {
  const stride = W * bpp;
  const raw = new Uint8Array(H * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) { const r = new Uint8Array(stride + 1); r[0] = t; trial.push(r); }
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    } else if (choice === 'brute') {
      const before = raw.subarray(Math.max(0, at - 32768), at);
      let best = Infinity, bt = 0;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        const cost = before.length === 0
          ? deflateSync(trial[t], { level: 4, memLevel: 9 }).length
          : deflateSync(trial[t], { level: 4, memLevel: 9, dictionary: before }).length;
        if (cost < best) { best = cost; bt = t; }
      }
      raw.set(trial[bt], at);
    } else if (choice === 'minsum') {
      let best = Infinity, bt = 0;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        const s = signedSum(trial[t].subarray(1));
        if (s < best) { best = s; bt = t; }
      }
      raw.set(trial[bt], at);
    } else if (choice === 'pairs') {
      const seen = new Uint8Array(65536);
      let best = Infinity, bt = 0;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        seen.fill(0); let n = 0;
        const r = trial[t].subarray(1);
        for (let i = 1; i < r.length; i++) { const pr = (r[i - 1] << 8) | r[i]; if (!seen[pr]) { seen[pr] = 1; n++; } }
        if (n < best) { best = n; bt = t; }
      }
      raw.set(trial[bt], at);
    }
  }
  return raw;
}

// ---------- analysis / forms ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map(); let many = false;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i]; const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'first') return 0; // keep first-appearance order (Map insertion order)
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, order };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    forms.push(paletteForm(rgba, colours, 'first'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}
const chunkBytes = (f) => (f.plte ? 12 + f.plte.length : 0) + (f.trns ? 12 + f.trns.length : 0);
const FILTER_CHOICES = { 3: [0, 'minsum'], other: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] };

// ---------- optimal-parse DEFLATE ----------
// Lazy LZ77 (hash chains, 32 KiB window) in two passes: fixed-Huffman costs first,
// then dynamic-Huffman costs from the first pass; each 256 KiB block gets its own
// length-limited Huffman codes, emitted as one dynamic DEFLATE block. Deterministic.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const MAX_CHAIN = 4096;

function lenCode(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo; // symbol 257+lo
}
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}

// Huffman lengths from frequencies, limited to maxLen (zlib-style overflow fix).
function huffLengths(freq, maxLen) {
  const n = freq.length;
  const len = new Uint8Array(n);
  let active = 0;
  for (let s = 0; s < n; s++) if (freq[s] > 0) active++;
  if (active === 0) return len;
  if (active === 1) {
    for (let s = 0; s < n; s++) if (freq[s] > 0) len[s] = 1;
    return len;
  }
  const parent = new Int32Array(2 * n).fill(-1);
  let next = n;
  const f = new Float64Array(2 * n);
  for (let s = 0; s < n; s++) f[s] = freq[s];
  const h2 = [];
  const p2 = (id) => { h2.push(id); let i = h2.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (f[h2[p]] < f[h2[i]] || (f[h2[p]] === f[h2[i]] && h2[p] <= h2[i])) break; [h2[p], h2[i]] = [h2[i], h2[p]]; i = p; } };
  const q2 = () => { const top = h2[0]; const last = h2.pop(); if (h2.length) { h2[0] = last; let i = 0; for (;;) { const l = i * 2 + 1, r = l + 1; let m = i; if (l < h2.length && (f[h2[l]] < f[h2[m]] || (f[h2[l]] === f[h2[m]] && h2[l] < h2[m]))) m = l; if (r < h2.length && (f[h2[r]] < f[h2[m]] || (f[h2[r]] === f[h2[m]] && h2[r] < h2[m]))) m = r; if (m === i) break; [h2[m], h2[i]] = [h2[i], h2[m]]; i = m; } } return top; };
  for (let s = 0; s < n; s++) if (freq[s] > 0) p2(s);
  while (h2.length > 1) {
    const a = q2(), b = q2();
    const id = next++;
    f[id] = f[a] + f[b];
    parent[a] = id; parent[b] = id;
    p2(id);
  }
  for (let s = 0; s < n; s++) {
    if (freq[s] === 0) continue;
    let d = 0, cur = s;
    while (parent[cur] !== -1) { d++; cur = parent[cur]; }
    len[s] = d;
  }
  const bl = new Int32Array(maxLen + 2);
  let overflow = 0;
  for (let s = 0; s < n; s++) { if (len[s] > maxLen) { overflow += 1; bl[maxLen]++; } else if (len[s] > 0) bl[len[s]]++; }
  while (overflow > 0) {
    let m = maxLen - 1;
    while (m > 0 && bl[m] === 0) m--;
    if (m === 0) break;
    bl[m]--; bl[m + 1] += 2; bl[maxLen]--; overflow -= 2;
  }
  const order = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) order.push(s);
  order.sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let l = 1; l <= maxLen; l++) {
    for (let k = 0; k < bl[l]; k++) len[order[idx++]] = l;
  }
  return len;
}

function canonCodes(len) {
  const n = len.length;
  const maxLen = Math.max(0, ...len);
  const bl = new Int32Array(maxLen + 1);
  for (let s = 0; s < n; s++) if (len[s]) bl[len[s]]++;
  const next = new Int32Array(maxLen + 2);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  const codes = new Int32Array(n);
  for (let s = 0; s < n; s++) if (len[s]) codes[s] = next[len[s]]++;
  return codes;
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 255); this.acc >>>= 8; this.nbits -= 8; }
  }
  // DEFLATE writes Huffman codes LSB-first.
  writeRev(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) { rev = (rev << 1) | ((code >> i) & 1); }
    this.write(rev, len);
  }
  align() { if (this.nbits > 0) { this.bytes.push(this.acc & 255); this.acc = 0; this.nbits = 0; } }
}

// LZ77 lazy matcher over data[lo,hi); window state lives across segments.
function makeMatcher(data) {
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(data.length);
  const hashAt = (p) => (((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & 32767);
  return {
    head,
    findMatch(pos, hi) {
      if (pos + 3 > hi) return [0, 0];
      const h = hashAt(pos);
      let cur = head[h];
      let bestLen = 0, bestDist = 0, chain = 0;
      const maxLen = Math.min(258, hi - pos);
      const limit = Math.max(0, pos - 32768);
      while (cur !== -1 && cur >= limit && chain < MAX_CHAIN) {
        chain++;
        if (bestLen > 0 && (cur + bestLen >= hi || data[cur + bestLen] !== data[pos + bestLen])) { cur = prev[cur]; continue; }
        let l = 0;
        while (l < maxLen && data[cur + l] === data[pos + l]) l++;
        if (l > bestLen) { bestLen = l; bestDist = pos - cur; if (l === maxLen) break; }
        cur = prev[cur];
      }
      return [bestLen, bestDist];
    },
    insert(pos, hi) {
      if (pos + 3 > hi) return;
      const h = hashAt(pos);
      prev[pos] = head[h];
      head[h] = pos;
    },
  };
}

function parseSegment(data, lo, hi, litCost, lenCost, distCost, matcher) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  const ops = []; // {lit} or {len, dist}
  const { findMatch, insert } = matcher;
  let pos = lo;
  while (pos < hi) {
    const [mlen, mdist] = findMatch(pos, hi);
    if (mlen >= 3) {
      // Lazy: is the match at pos+1 cheaper (literal now + match there vs match now)?
      if (pos + 1 < hi) {
        const [nlen, ndist] = findMatch(pos + 1, hi);
        if (nlen >= 3) {
          const costNow = lenCost[257 + lenCode(mlen)] + distCost[distCode(mdist)];
          const costNext = litCost[data[pos]] + lenCost[257 + lenCode(nlen)] + distCost[distCode(ndist)];
          if (costNext < costNow) {
            ops.push({ lit: data[pos] }); litFreq[data[pos]]++;
            insert(pos, hi); pos++;
            continue;
          }
        }
      }
      ops.push({ len: mlen, dist: mdist });
      litFreq[257 + lenCode(mlen)]++;
      distFreq[distCode(mdist)]++;
      for (let k = 0; k < mlen; k++) insert(pos + k, hi);
      pos += mlen;
    } else {
      ops.push({ lit: data[pos] }); litFreq[data[pos]]++;
      insert(pos, hi); pos++;
    }
  }
  return { ops, litFreq, distFreq };
}

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function deflateOptimal(data) {
  const SEG = 262144;
  const w = new BitWriter();
  // Fixed-Huffman costs for pass 1 lazy decisions.
  const fixedLitLen = new Float64Array(286).fill(8);
  for (let s = 144; s < 256; s++) fixedLitLen[s] = 9;
  for (let s = 256; s < 280; s++) fixedLitLen[s] = 7;
  for (let s = 280; s < 286; s++) fixedLitLen[s] = 8;
  const fixedLenCost = new Float64Array(286);
  for (let s = 0; s < 286; s++) fixedLenCost[s] = fixedLitLen[s];
  const fixedDistCost = new Float64Array(30).fill(5);
  const matcher = makeMatcher(data);
  for (let segStart = 0; segStart < data.length; segStart += SEG) {
    const lo = segStart, hi = Math.min(data.length, segStart + SEG);
    const last = hi === data.length;
    const headSnap = matcher.head.slice(); // pass 2 re-parses from the same chain state
    // Pass 1: fixed costs.
    const p1 = parseSegment(data, lo, hi, fixedLitLen, fixedLenCost, fixedDistCost, matcher);
    matcher.head.set(headSnap);
    // Lengths from pass-1 frequencies.
    let litLen = huffLengths(p1.litFreq, 15);
    let distLen = huffLengths(p1.distFreq, 15);
    // Pass 2: dynamic costs.
    const litCost = new Float64Array(286);
    for (let s = 0; s < 286; s++) litCost[s] = litLen[s] || 9;
    const lenCost2 = litCost;
    const distCost = new Float64Array(30);
    for (let s = 0; s < 30; s++) distCost[s] = distLen[s] || 5;
    const p2 = parseSegment(data, lo, hi, litCost, lenCost2, distCost, matcher);
    p2.litFreq[256] += 1; // end-of-block symbol, emitted once per block
    litLen = huffLengths(p2.litFreq, 15);
    distLen = huffLengths(p2.distFreq, 15);
    // Trim trailing zero lengths.
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    // Code-length code over litLen[0..hlit) + distLen[0..hdist).
    const clFreq = new Uint32Array(19);
    const allLens = [...litLen.slice(0, hlit), ...distLen.slice(0, hdist)];
    let prevLen = -1, run = 0;
    const emitRun = (lenVal, count) => {
      // Encode a run of lenVal (count times) with 16/17/18.
      if (lenVal === 0) {
        let c = count;
        while (c >= 11) { const take = Math.min(c, 138); clFreq[18]++; c -= take; }
        while (c >= 3) { const take = Math.min(c, 10); clFreq[17]++; c -= take; }
        while (c > 0) { clFreq[0]++; c--; }
      } else {
        clFreq[lenVal]++;
        let c = count - 1;
        while (c >= 3) { const take = Math.min(c, 6); clFreq[16]++; c -= take; }
        while (c > 0) { clFreq[lenVal]++; c--; }
      }
    };
    for (const l of allLens) {
      if (l === prevLen) run++;
      else { if (prevLen !== -1) emitRun(prevLen, run); prevLen = l; run = 1; }
    }
    if (prevLen !== -1) emitRun(prevLen, run);
    const clLen = huffLengths(clFreq, 7);
    const clCode = canonCodes(clLen);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    // Write block header.
    w.write(last ? 1 : 0, 1); // BFINAL
    w.write(2, 2); // BTYPE dynamic
    w.write(hlit - 257, 5);
    w.write(hdist - 1, 5);
    w.write(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) w.write(clLen[CL_ORDER[i]], 3);
    // Write code lengths with RLE.
    const writeRun = (lenVal, count) => {
      if (lenVal === 0) {
        let c = count;
        while (c >= 11) { const take = Math.min(c, 138); w.writeRev(clCode[18], clLen[18]); w.write(take - 11, 7); c -= take; }
        while (c >= 3) { const take = Math.min(c, 10); w.writeRev(clCode[17], clLen[17]); w.write(take - 3, 3); c -= take; }
        while (c > 0) { w.writeRev(clCode[0], clLen[0]); c--; }
      } else {
        w.writeRev(clCode[lenVal], clLen[lenVal]);
        let c = count - 1;
        while (c >= 3) { const take = Math.min(c, 6); w.writeRev(clCode[16], clLen[16]); w.write(take - 3, 2); c -= take; }
        while (c > 0) { w.writeRev(clCode[lenVal], clLen[lenVal]); c--; }
      }
    };
    prevLen = -1; run = 0;
    for (const l of allLens) {
      if (l === prevLen) run++;
      else { if (prevLen !== -1) writeRun(prevLen, run); prevLen = l; run = 1; }
    }
    if (prevLen !== -1) writeRun(prevLen, run);
    // Write symbols.
    const litCode = canonCodes(litLen);
    const distCodeArr = canonCodes(distLen);
    for (const op of p2.ops) {
      if (op.lit !== undefined) {
        w.writeRev(litCode[op.lit], litLen[op.lit]);
      } else {
        const lc = lenCode(op.len);
        w.writeRev(litCode[257 + lc], litLen[257 + lc]);
        if (LEN_EXTRA[lc]) w.write(op.len - LEN_BASE[lc], LEN_EXTRA[lc]);
        const dc = distCode(op.dist);
        w.writeRev(distCodeArr[dc], distLen[dc]);
        if (DIST_EXTRA[dc]) w.write(op.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    w.writeRev(litCode[256], litLen[256]);
  }
  w.align();
  const body = Uint8Array.from(w.bytes);
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[2 + body.length] = (ad >>> 24) & 255;
  out[3 + body.length] = (ad >>> 16) & 255;
  out[4 + body.length] = (ad >>> 8) & 255;
  out[5 + body.length] = ad & 255;
  return out;
}

function encodeOne(rgba) {
  const forms = formsOf(rgba);
  let best = null;
  for (const form of forms) {
    const choices = form.colourType === 3
      ? (form.order === 'luminance' ? [0, 'minsum', 'brute'] : FILTER_CHOICES[3])
      : FILTER_CHOICES.other;
    for (const choice of choices) {
      const data = filtered(form.samples, form.bpp, choice);
      const z = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = z.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  // Winner re-encoded: zlib level 9 (both strategies) and the optimal-parse
  // deflate; keep the smallest stream.
  const cands = [];
  for (const st of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
    cands.push(deflateSync(best.data, { level: 9, memLevel: 9, strategy: st }));
  }
  cands.push(deflateOptimal(best.data));
  let z = cands[0]; for (const c of cands) if (c.length < z.length) z = c;
  const chunks = [['IHDR', ihdrOf(W, H, best.form.colourType)]];
  if (best.form.plte) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(z)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks.map(([t, d]) => chunk(t, d)));
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const rgba = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const out = encodeOne(rgba);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
  console.log(id, out.length);
}
