// Squeeze screenshots into the smallest PNG: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// For each screenshot it picks the smallest exact representation the contest decoder reads (palette when the
// image holds at most 256 colours, grey / grey+alpha / RGB / RGBA otherwise, a tRNS key when one transparent
// value allows it), chooses each row's PNG filter by brute force (every filter deflated after the 32 KiB of
// already-written filtered data, the smallest kept), and writes the filtered data with the smallest of zlib
// level 9 and its own optimal-parse deflate (LZ77 matches from hash chains, a shortest-path parse under
// iterated length-limited Huffman costs, in the manner of zopfli). Every choice is a fixed function of the
// image bytes -- no clock, no randomness -- so two runs write the same bytes. The output is decoded back and
// compared pixel by pixel before it is written; any failure falls back to a plain Paeth RGBA encode.
//
// Run locally on the practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG chunks

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG decode (to RGBA)

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- image analysis and forms

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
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
    if (key === -1) key = v;
    else if (key !== v) return null;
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
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette entries: transparent ones first (alpha ascending, so tRNS stays short), then the order asked for.
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const transparent = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || y.count - x.count || x.word - y.word);
  const opaque = colours.filter((c) => c.rgba[3] === 255);
  if (order === 'count') opaque.sort((x, y) => y.count - x.count || x.word - y.word);
  else if (order === 'luminance') opaque.sort((x, y) => lum(x) - lum(y) || x.word - y.word);
  else {
    // Nearest-neighbour chain from the most frequent colour: neighbouring indices hold neighbouring colours,
    // which makes Sub and Paeth residuals small.
    const rest = [...opaque];
    const chain = [];
    let cur = null;
    let bestCount = -1;
    for (const c of rest) if (c.count > bestCount) { bestCount = c.count; cur = c; }
    while (rest.length > 0) {
      chain.push(cur);
      rest.splice(rest.indexOf(cur), 1);
      let next = null;
      let bestDist = Infinity;
      for (const c of rest) {
        const dr = c.rgba[0] - cur.rgba[0];
        const dg = c.rgba[1] - cur.rgba[1];
        const db = c.rgba[2] - cur.rgba[2];
        const dist = 3 * dr * dr + 4 * dg * dg + 2 * db * db - c.count / 1024;
        if (dist < bestDist) { bestDist = dist; next = c; }
      }
      cur = next;
    }
    return [...transparent, ...chain];
  }
  return [...transparent, ...opaque];
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'neighbour']) forms.push(paletteForm(rgba, colours, order));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push({ colourType: ct, bpp: CHANNELS[ct], samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const LOG2 = (() => {
  const t = new Float64Array(65537);
  for (let i = 1; i < t.length; i++) t[i] = Math.log2(i);
  return t;
})();

// The row's zeroth-order entropy times its length: the fewest bits a Huffman code of its bytes alone needs.
function entropyCost(row, counts, touched) {
  touched.length = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    if (counts[v] === 0) touched.push(v);
    counts[v]++;
  }
  let cost = row.length * LOG2[row.length];
  for (const v of touched) {
    cost -= counts[v] * LOG2[counts[v]];
    counts[v] = 0;
  }
  return cost;
}

function pairsCost(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Filtered data by `choice`: a fixed type 0..4, or 'minsum' | 'entropy' | 'pairs' per row.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  const counts = new Uint32Array(256);
  const touched = [];
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial);
      else if (choice === 'entropy') cost = entropyCost(trial, counts, touched);
      else if (choice === 'sumsq') {
        cost = 0;
        for (let i = 0; i < trial.length; i++) {
          const v = trial[i] < 128 ? trial[i] : 256 - trial[i];
          cost += v * v;
        }
      } else cost = pairsCost(trial, seen, ++stamp);
      if (cost < bestCost) {
        bestCost = cost;
        type = t;
        best.set(trial);
      }
    }
    raw[at] = type;
    raw.set(best, at + 1);
  }
  return raw;
}

// Brute force: each row's filter is the one whose bytes (filter byte included) deflate smallest after the
// 32 KiB of filtered data already written -- the context the real stream will have at that row.
function filteredBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const cost = deflateSync(trial[t], before.length === 0 ? { level: 6, memLevel: 9 } : { level: 6, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- optimal-parse deflate

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Uint8Array(259);
const LEN_XBITS = new Uint8Array(259);
for (let l = 3; l <= 258; l++) {
  let c = 28;
  while (LEN_BASE[c] > l) c--;
  LEN_CODE[l] = c;
  LEN_XBITS[l] = LEN_EXTRA[c];
}
const DIST_CODE = new Uint8Array(32769);
const DIST_XBITS = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let c = 29;
  while (DIST_BASE[c] > d) c--;
  DIST_CODE[d] = c;
  DIST_XBITS[d] = DIST_EXTRA[c];
}

// Length-limited Huffman code lengths by the boundary package-merge algorithm (Katajainen et al.).
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const leaves = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) leaves.push(i);
  if (leaves.length === 0) return lengths;
  if (leaves.length === 1) {
    lengths[leaves[0]] = 1;
    return lengths;
  }
  leaves.sort((a, b) => freqs[a] - freqs[b] || a - b);
  // Each list is three parallel arrays: weight, leaf (>= 0: that symbol; < 0: a package of the previous
  // list's items at and at+1), at. Items are per-list records, never shared between lists.
  const leafW = Float64Array.from(leaves, (i) => freqs[i]);
  const leafS = Int32Array.from(leaves);
  const lists = [{ w: leafW, leaf: leafS, at: new Int32Array(leaves.length).fill(-1) }];
  for (let depth = 1; depth < maxBits; depth++) {
    const prev = lists[depth - 1];
    const npack = prev.w.length >> 1;
    const size = leaves.length + npack;
    const w = new Float64Array(size);
    const leaf = new Int32Array(size);
    const at = new Int32Array(size);
    let li = 0;
    let pi = 0;
    let o = 0;
    while (li < leaves.length || pi < npack) {
      const packW = pi < npack ? prev.w[pi * 2] + prev.w[pi * 2 + 1] : Infinity;
      if (li < leaves.length && leafW[li] <= packW) {
        w[o] = leafW[li];
        leaf[o] = leafS[li];
        at[o] = -1;
        li++;
      } else {
        w[o] = packW;
        leaf[o] = -1;
        at[o] = pi * 2;
        pi++;
      }
      o++;
    }
    lists.push({ w, leaf, at });
  }
  // Take the first 2*leaves-2 items of the deepest list and propagate their multiplicities down through
  // the packages; a symbol's code length is its total multiplicity over all lists.
  const mults = lists.map((lst) => new Int32Array(lst.w.length));
  const deepest = mults[maxBits - 1];
  for (let i = 0; i < 2 * leaves.length - 2; i++) deepest[i] = 1;
  for (let depth = maxBits - 1; depth >= 0; depth--) {
    const lst = lists[depth];
    const mult = mults[depth];
    for (let i = 0; i < lst.w.length; i++) {
      const m = mult[i];
      if (m === 0) continue;
      if (lst.leaf[i] >= 0) lengths[lst.leaf[i]] += m;
      else {
        mults[depth - 1][lst.at[i]] += m;
        mults[depth - 1][lst.at[i] + 1] += m;
      }
    }
  }
  return lengths;
}

function codesOf(lengths) {
  const maxBits = 15;
  const blCount = new Uint32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) {
      const c = next[l]++;
      // Reverse the bits: deflate writes Huffman codes most-significant bit first into an LSB-first stream.
      let r = 0;
      let x = c;
      for (let k = 0; k < l; k++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      codes[i] = r;
    }
  }
  return codes;
}

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.at = 0;
    this.acc = 0;
    this.bits = 0;
  }
  write(value, count) {
    this.acc |= value << this.bits;
    this.bits += count;
    while (this.bits >= 8) {
      this.buf[this.at++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.bits -= 8;
    }
  }
  finish() {
    if (this.bits > 0) this.buf[this.at++] = this.acc & 0xff;
    return this.buf.subarray(0, this.at);
  }
}

// LZ77 matches per position: the longest, and the nearest of length >= 3, >= 8, >= 24 and >= 64 (the
// chain runs nearest first, so the first match of a kind is its nearest). Stored flat: five (len, dist)
// pairs per position in tLen/tDist.
const MATCH_TIERS = [3, 8, 24, 64];
function findMatches(data) {
  const n = data.length;
  const HASH_BITS = 16;
  const HASH_SIZE = 1 << HASH_BITS;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const tLen = new Uint16Array(n * 5);
  const tDist = new Uint16Array(n * 5);
  for (let i = 0; i + 2 < n; i++) {
    const h = (((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]) * 2654435761) >>> (32 - HASH_BITS);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    const tierLen = [0, 0, 0, 0];
    const tierDist = [0, 0, 0, 0];
    const maxLen = Math.min(258, n - i);
    let steps = 0;
    while (cand >= 0 && i - cand <= 32768 && steps < 96) {
      steps++;
      // Quick reject: a longer match must agree at bestLen.
      if (bestLen === 0 || (bestLen < maxLen && data[cand + bestLen] === data[i + bestLen])) {
        let len = 0;
        while (len + 4 <= maxLen && data[cand + len] === data[i + len] && data[cand + len + 1] === data[i + len + 1] && data[cand + len + 2] === data[i + len + 2] && data[cand + len + 3] === data[i + len + 3]) len += 4;
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (len >= 3) {
          for (let t = 0; t < 4; t++) {
            if (tierLen[t] === 0 && len >= MATCH_TIERS[t]) {
              tierLen[t] = len;
              tierDist[t] = i - cand;
            }
          }
          if (len > bestLen) {
            bestLen = len;
            bestDist = i - cand;
            if (len >= maxLen) break;
          }
        }
      }
      if (bestLen >= 48 && steps >= 16) break;
      cand = prev[cand];
    }
    const o = i * 5;
    tLen[o] = bestLen;
    tDist[o] = bestDist;
    for (let t = 0; t < 4; t++) {
      tLen[o + 1 + t] = tierLen[t];
      tDist[o + 1 + t] = tierDist[t];
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { tLen, tDist };
}

// A greedy lazy parse: the starting point whose symbol frequencies seed the optimal parse's costs.
function greedyParse(data, matches, start, end) {
  const { tLen, tDist } = matches;
  const syms = [];
  let i = start;
  while (i < end) {
    const len = Math.min(tLen[i * 5], end - i);
    if (len >= 3 && !(i + 1 < end && Math.min(tLen[(i + 1) * 5], end - i - 1) > len)) {
      syms.push(256 + len, tDist[i * 5]);
      i += len;
    } else {
      syms.push(data[i]);
      i++;
    }
  }
  return syms;
}

// The match lengths the parse considers: every length to 32, then each length-code boundary and the
// longest. A length between boundaries costs the same code as its boundary and lands earlier; the parse
// reaches those landings by literal steps at a hair more cost, and the saving in search is large.
const LEN_CANDIDATES = (() => {
  const set = new Set();
  for (let l = 3; l <= 32; l++) set.add(l);
  for (const b of LEN_BASE) {
    set.add(b);
    if (b > 3) set.add(b - 1);
  }
  set.add(258);
  return [...set].sort((a, b) => a - b);
})();

// The parse's transitions per position, built once from the matches: deduped (maxLen, dist) pairs in
// flat arrays, off[i]..off[i+1] for position i.
function transitionsOf(matches, n) {
  const { tLen, tDist } = matches;
  const off = new Int32Array(n + 1);
  const len = [];
  const dist = [];
  for (let i = 0; i < n; i++) {
    off[i] = len.length;
    const mo = i * 5;
    let seen1 = -1;
    let seen2 = -1;
    let seen3 = -1;
    for (let cand = 0; cand < 5; cand++) {
      const maxL = tLen[mo + cand];
      if (maxL < 3) continue;
      const d = tDist[mo + cand];
      if (d === seen1 || d === seen2 || d === seen3) continue;
      if (seen1 === -1) seen1 = d;
      else if (seen2 === -1) seen2 = d;
      else seen3 = d;
      len.push(maxL);
      dist.push(d);
    }
  }
  off[n] = len.length;
  return { off, len: Uint16Array.from(len), dist: Uint16Array.from(dist) };
}

// One shortest-path parse of data[start, end) under the given symbol costs. syms is a flat list:
// literal -> byte value (0..255); match -> 256 + length, then dist.
function optimalParse(data, transitions, start, end, litCost, lenCost, distCost) {
  const { off, len: trLen, dist: trDist } = transitions;
  const n = end - start;
  const costs = new Float64Array(n + 1).fill(Infinity);
  const from = new Int32Array(n + 1).fill(-1);
  const viaLen = new Uint16Array(n + 1);
  const viaDist = new Uint16Array(n + 1);
  costs[0] = 0;
  // Match cost by length before the distance part, fixed for the whole parse.
  const lenBase = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenBase[l] = lenCost[LEN_CODE[l]] + LEN_XBITS[l];
  for (let i = start; i < end; i++) {
    const o = i - start;
    const ci = costs[o];
    if (ci === Infinity) continue;
    const litTotal = ci + litCost[data[i]];
    if (litTotal < costs[o + 1]) {
      costs[o + 1] = litTotal;
      from[o + 1] = i;
      viaLen[o + 1] = 0;
    }
    const room = end - i;
    for (let k = off[i]; k < off[i + 1]; k++) {
      const maxL = Math.min(trLen[k], room);
      if (maxL < 3) continue;
      const dist = trDist[k];
      const base = ci + distCost[DIST_CODE[dist]] + DIST_XBITS[dist];
      for (let c = 0; c < LEN_CANDIDATES.length; c++) {
        const l = LEN_CANDIDATES[c];
        if (l > maxL) break;
        const total = base + lenBase[l];
        if (total < costs[o + l]) {
          costs[o + l] = total;
          from[o + l] = i;
          viaLen[o + l] = l;
          viaDist[o + l] = dist;
        }
      }
      if (maxL > 32 && LEN_CANDIDATES[LEN_CANDIDATES.length - 1] !== maxL) {
        const total = base + lenBase[maxL];
        if (total < costs[o + maxL]) {
          costs[o + maxL] = total;
          from[o + maxL] = i;
          viaLen[o + maxL] = maxL;
          viaDist[o + maxL] = dist;
        }
      }
    }
  }
  const syms = [];
  let at = end;
  const rev = [];
  while (at > start) {
    const f = from[at - start];
    // Push a match as (dist, length symbol): the reversal below then yields (length symbol, dist).
    if (viaLen[at - start] === 0) rev.push(data[f]);
    else rev.push(viaDist[at - start], 256 + viaLen[at - start]);
    at = f;
  }
  for (let i = rev.length - 1; i >= 0; i--) syms.push(rev[i]);
  return syms;
}

function symbolFreqs(syms) {
  const litFreq = new Float64Array(286);
  const distFreq = new Float64Array(30);
  for (let i = 0; i < syms.length; i++) {
    const s = syms[i];
    if (s < 256) litFreq[s]++;
    else {
      litFreq[257 + LEN_CODE[s - 256]]++;
      distFreq[DIST_CODE[syms[++i]]]++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Encode the code-length sequence (litlen lengths then dist lengths) with RLE; returns the CL symbols
// ([sym, extraValue, extraBits] triples flattened) and their frequencies.
function encodeLengths(lengths, useRle) {
  const out = [];
  const freq = new Float64Array(19);
  const push = (sym, extra, bits) => {
    out.push(sym, extra, bits);
    freq[sym]++;
  };
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === v) run++;
    if (useRle && v === 0 && run >= 3) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        push(18, take - 11, 7);
        left -= take;
      }
      if (left >= 3) {
        push(17, left - 3, 3);
        left = 0;
      }
      while (left-- > 0) push(0, 0, 0);
      i += run;
    } else if (useRle && run >= 4) {
      push(v, 0, 0);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        push(16, take - 3, 2);
        left -= take;
      }
      while (left-- > 0) push(v, 0, 0);
      i += run;
    } else {
      for (let k = 0; k < run; k++) push(v, 0, 0);
      i += run;
    }
  }
  return { out, freq };
}

// The exact bit cost of a dynamic-header block holding `syms` under the given lengths, header included,
// and the CL encoding that achieves it. Infinity when a needed code has length 0.
function dynamicBlockCost(syms, litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const lengths = [];
  for (let i = 0; i < hlit; i++) lengths.push(litLen[i]);
  for (let i = 0; i < hdist; i++) lengths.push(distLen[i]);
  let best = null;
  for (const useRle of [true, false]) {
    const { out, freq } = encodeLengths(lengths, useRle);
    const clLen = huffmanLengths(freq, 7);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    let bits = 3 + 5 + 5 + 4 + hclen * 3;
    for (let i = 0; i < out.length; i += 3) bits += clLen[out[i]] + out[i + 2];
    if (best === null || bits < best.bits) best = { bits, out, clLen, hlit, hdist, hclen };
  }
  let bits = best.bits;
  for (let i = 0; i < syms.length; i++) {
    const s = syms[i];
    if (s < 256) {
      if (litLen[s] === 0) return null;
      bits += litLen[s];
    } else {
      const l = s - 256;
      const d = syms[++i];
      if (litLen[257 + LEN_CODE[l]] === 0 || distLen[DIST_CODE[d]] === 0) return null;
      bits += litLen[257 + LEN_CODE[l]] + LEN_XBITS[l] + distLen[DIST_CODE[d]] + DIST_XBITS[d];
    }
  }
  if (litLen[256] === 0) return null;
  bits += litLen[256];
  return { ...best, bits };
}

function staticBlockCost(syms) {
  let bits = 3;
  for (let i = 0; i < syms.length; i++) {
    const s = syms[i];
    if (s < 256) bits += s < 144 ? 8 : 9;
    else {
      const l = s - 256;
      const d = syms[++i];
      bits += (257 + LEN_CODE[l] < 280 ? 7 : 8) + LEN_XBITS[l] + 5 + DIST_XBITS[d];
    }
  }
  return bits + 7;
}

function emitBlock(writer, syms, header, isFinal) {
  writer.write(isFinal ? 1 : 0, 1); // BFINAL
  if (header === null) {
    writer.write(1, 2); // static
    const litLen = new Uint8Array(288);
    for (let i = 0; i < 144; i++) litLen[i] = 8;
    for (let i = 144; i < 256; i++) litLen[i] = 9;
    for (let i = 256; i < 280; i++) litLen[i] = 7;
    for (let i = 280; i < 288; i++) litLen[i] = 8;
    const distLen = new Uint8Array(32).fill(5);
    const litCodes = codesOf(litLen);
    const distCodes = codesOf(distLen);
    emitSymbols(writer, syms, litCodes, litLen, distCodes, distLen);
    return;
  }
  writer.write(2, 2); // dynamic
  writer.write(header.hlit - 257, 5);
  writer.write(header.hdist - 1, 5);
  writer.write(header.hclen - 4, 4);
  for (let i = 0; i < header.hclen; i++) writer.write(header.clLen[CL_ORDER[i]], 3);
  const clCodes = codesOf(header.clLen);
  for (let i = 0; i < header.out.length; i += 3) {
    writer.write(clCodes[header.out[i]], header.clLen[header.out[i]]);
    if (header.out[i + 2] > 0) writer.write(header.out[i + 1], header.out[i + 2]);
  }
  emitSymbols(writer, syms, codesOf(header.litLen), header.litLen, codesOf(header.distLen), header.distLen);
}

function emitSymbols(writer, syms, litCodes, litLen, distCodes, distLen) {
  for (let i = 0; i < syms.length; i++) {
    const s = syms[i];
    if (s < 256) writer.write(litCodes[s], litLen[s]);
    else {
      const l = s - 256;
      const d = syms[++i];
      const lc = 257 + LEN_CODE[l];
      writer.write(litCodes[lc], litLen[lc]);
      if (LEN_XBITS[l] > 0) writer.write(l - LEN_BASE[LEN_CODE[l]], LEN_XBITS[l]);
      const dc = DIST_CODE[d];
      writer.write(distCodes[dc], distLen[dc]);
      if (DIST_XBITS[d] > 0) writer.write(d - DIST_BASE[dc], DIST_XBITS[d]);
    }
  }
  writer.write(litCodes[256], litLen[256]);
}

// The symbol costs a parse's own Huffman lengths imply, unused symbols at the 15-bit ceiling.
function costsOf(litLen, distLen) {
  return {
    litCost: Float64Array.from({ length: 256 }, (_, i) => (litLen[i] === 0 ? 15 : litLen[i])),
    lenCost: Float64Array.from({ length: 29 }, (_, i) => (litLen[257 + i] === 0 ? 15 : litLen[257 + i])),
    distCost: Float64Array.from({ length: 30 }, (_, i) => (distLen[i] === 0 ? 15 : distLen[i])),
  };
}

// A block's cheapest form: its exact bit cost and header (null header = the static tree).
function blockOf(syms) {
  const { litFreq, distFreq } = symbolFreqs(syms);
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  const dyn = dynamicBlockCost(syms, litLen, distLen);
  const stat = staticBlockCost(syms);
  if (dyn !== null && dyn.bits <= stat) return { bits: dyn.bits, syms, header: { ...dyn, litLen, distLen } };
  return { bits: stat, syms, header: null };
}

// The best block for data[start, end): parse under costs iterated from the greedy parse's frequencies,
// stopping when the exact bit cost stops improving by more than a hair.
function squeezeRange(data, matches, transitions, start, end, maxIterations) {
  let syms = greedyParse(data, matches, start, end);
  let best = blockOf(syms);
  for (let it = 0; it < maxIterations; it++) {
    const { litFreq, distFreq } = symbolFreqs(syms);
    const { litCost, lenCost, distCost } = costsOf(huffmanLengths(litFreq, 15), huffmanLengths(distFreq, 15));
    syms = optimalParse(data, transitions, start, end, litCost, lenCost, distCost);
    const block = blockOf(syms);
    if (block.bits >= best.bits - Math.max(16, best.bits * 0.0002)) {
      if (block.bits < best.bits) best = block;
      break;
    }
    best = block;
  }
  return best;
}

// A block's bit cost from symbol frequencies alone: its cheapest header plus the symbols' bits under
// its own Huffman lengths (extra bits counted separately, the end-of-block symbol included).
function blockBitsFromFreqs(litFreq, distFreq, extraBits) {
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const lengths = [];
  for (let i = 0; i < hlit; i++) lengths.push(litLen[i]);
  for (let i = 0; i < hdist; i++) lengths.push(distLen[i]);
  let header = Infinity;
  for (const useRle of [true, false]) {
    const { out, freq } = encodeLengths(lengths, useRle);
    const clLen = huffmanLengths(freq, 7);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    let bits = 3 + 5 + 5 + 4 + hclen * 3;
    for (let i = 0; i < out.length; i += 3) bits += clLen[out[i]] + out[i + 2];
    if (bits < header) header = bits;
  }
  let bits = header + extraBits + litLen[256];
  for (let i = 0; i < 286; i++) if (litFreq[i] > 0 && i !== 256) bits += litFreq[i] * litLen[i];
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) bits += distFreq[i] * distLen[i];
  return bits;
}

// Where to split the whole parse into deflate blocks: a shortest path over 32 KiB segments, each block
// weighed by its own Huffman tree (blockBitsFromFreqs). Returns segment-boundary byte offsets, or null
// when one block is cheapest.
function splitPoints(data, whole) {
  const SEG = 32768;
  const segs = Math.ceil(data.length / SEG);
  if (segs < 4) return null;
  const litPre = [new Float64Array(286)];
  const distPre = [new Float64Array(30)];
  const extraPre = [0];
  let at = 0;
  let seg = 0;
  let lit = new Float64Array(286);
  let dist = new Float64Array(30);
  let extra = 0;
  const closeSeg = () => {
    const l = Float64Array.from(litPre[seg]);
    const d = Float64Array.from(distPre[seg]);
    for (let i = 0; i < 286; i++) l[i] += lit[i];
    for (let i = 0; i < 30; i++) d[i] += dist[i];
    litPre.push(l);
    distPre.push(d);
    extraPre.push(extraPre[seg] + extra);
    lit = new Float64Array(286);
    dist = new Float64Array(30);
    extra = 0;
    seg++;
  };
  for (let i = 0; i < whole.syms.length; i++) {
    while (at >= (seg + 1) * SEG) closeSeg();
    const s = whole.syms[i];
    if (s < 256) {
      lit[s]++;
      at += 1;
    } else {
      const l = s - 256;
      const d = whole.syms[++i];
      lit[257 + LEN_CODE[l]]++;
      dist[DIST_CODE[d]]++;
      extra += LEN_XBITS[l] + DIST_XBITS[d];
      at += l;
    }
  }
  while (seg < segs) closeSeg();
  const blockCost = (a, b) => {
    const lf = new Float64Array(286);
    const df = new Float64Array(30);
    for (let i = 0; i < 286; i++) lf[i] = litPre[b][i] - litPre[a][i];
    for (let i = 0; i < 30; i++) df[i] = distPre[b][i] - distPre[a][i];
    lf[256] = 1;
    return blockBitsFromFreqs(lf, df, extraPre[b] - extraPre[a]);
  };
  const dp = new Float64Array(segs + 1).fill(Infinity);
  const from = new Int32Array(segs + 1).fill(-1);
  dp[0] = 0;
  for (let b = 1; b <= segs; b++) {
    for (let a = Math.max(0, b - 24); a < b; a++) {
      const cost = dp[a] + blockCost(a, b);
      if (cost < dp[b]) {
        dp[b] = cost;
        from[b] = a;
      }
    }
  }
  if (dp[segs] >= whole.bits) return null;
  const points = [];
  for (let b = segs; b > 0; b = from[b]) points.push(b * SEG);
  points.reverse();
  return points;
}

// A zlib stream of `data` by optimal-parse deflate. Deterministic: every count is a function of the data
// length alone, and searches stop early only when the exact bit cost stops improving.
function deflateOptimal(data) {
  const matches = findMatches(data);
  const transitions = transitionsOf(matches, data.length);
  const iterations = 3;
  const whole = squeezeRange(data, matches, transitions, 0, data.length, iterations);
  let blocks = [whole];
  let totalBits = whole.bits;
  const points = splitPoints(data, whole);
  if (points !== null) {
    const parts = [];
    let bits = 0;
    let start = 0;
    for (const end of [...points, data.length]) {
      if (end <= start) continue;
      const part = squeezeRange(data, matches, transitions, start, Math.min(data.length, end), 2);
      parts.push(part);
      bits += part.bits;
      start = end;
    }
    if (bits < totalBits) {
      blocks = parts;
      totalBits = bits;
    }
  }
  const writer = new BitWriter(Math.ceil(totalBits / 8) + 64);
  blocks.forEach((block, i) => emitBlock(writer, block.syms, block.header, i === blocks.length - 1));
  const body = writer.finish();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(body.length + 2, adler32(data));
  return out;
}

// ---------------------------------------------------------------- squeeze one image

const SCREEN = { level: 5, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function chunkBytesOf(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function squeeze(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen every form under cheap filter choices, weighed by zlib at level 6 with the form's chunk bytes.
  let screened = [];
  for (const form of forms) {
    const choices = form.colourType === 3 ? [0, 'minsum', 'entropy'] : [0, 4, 'minsum', 'entropy', 'pairs'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunkBytesOf(form);
      screened.push({ form, data, bytes });
    }
  }
  screened.sort((a, b) => a.bytes - b.bytes);
  // Brute-force filters for the best form, and for a runner-up form within 2% of it.
  const bruteForms = [screened[0].form];
  for (const s of screened) {
    if (s.form !== bruteForms[0] && s.bytes <= screened[0].bytes * 1.02) {
      bruteForms.push(s.form);
      break;
    }
  }
  // Candidates: the best screened data set (brute force's cost model can misjudge a fixed filter)
  // and each brute-forced form's data.
  const candidates = [screened[0]];
  for (const form of bruteForms) candidates.push({ form, data: filteredBrute(form.samples, width, height, form.bpp) });
  // Weigh candidates by zlib level 9 (its ranking tracks the optimal parse's closer than the screen's);
  // the optimal-parse deflate runs on the smallest, and on a runner-up within 2% of it for small data,
  // where a second run is cheap. Smallest PNG wins.
  let bestPng = null;
  const weighed = candidates.map(({ form, data }) => {
    const stream = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
    const png = pngOfForm(width, height, form, new Uint8Array(stream.buffer, stream.byteOffset, stream.length));
    if (bestPng === null || png.length < bestPng.length) bestPng = png;
    return { form, data, size: png.length };
  });
  weighed.sort((a, b) => a.size - b.size);
  for (const { form, data, size } of weighed) {
    const limit = data.length <= 1200000 ? 1.02 : 1.0;
    if (size > weighed[0].size * limit) break;
    const png = pngOfForm(width, height, form, deflateOptimal(data));
    if (png.length < bestPng.length) bestPng = png;
  }
  return bestPng;
}

function fallback(rgba, width, height) {
  const data = filtered(rgba, width, height, 4, 4);
  const stream = deflateSync(data, { level: 9, strategy: 0 });
  return pngOfForm(width, height, { colourType: 6, plte: null, trns: null }, new Uint8Array(stream.buffer, stream.byteOffset, stream.length));
}

function exact(png, rgba, width, height) {
  try {
    const back = decodePng(png);
    if (back.width !== width || back.height !== height) return false;
    const a = back.rgba;
    for (let i = 0; i < a.length; i++) if (a[i] !== rgba[i]) return false;
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  let png;
  try {
    png = squeeze(image.rgba, image.width, image.height);
    if (!exact(png, image.rgba, image.width, image.height)) png = fallback(image.rgba, image.width, image.height);
  } catch {
    png = fallback(image.rgba, image.width, image.height);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
