// Squeeze screenshots into the smallest PNG: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// For each screenshot it picks the smallest exact representation the contest decoder reads (palette when the
// image holds at most 256 colours, grey / grey+alpha / RGB / RGBA otherwise, a tRNS key when one transparent
// value allows it), chooses each row's PNG filter by a cheap per-row heuristic (zeroth-order entropy and
// signed-sum, screened by zlib level 6 over every form), and writes the winning filtered data with zlib
// level 9 under both the default and the filtered strategy, keeping the smaller stream. The work per
// image is a fixed handful of linear passes and deflates -- no brute-force filter search and no
// optimal-parse deflate -- so a set of eight finishes well inside the 60-second wall on one CPU. Every
// choice is a fixed function of the image bytes -- no clock, no randomness -- so two runs write the same
// bytes. The output is decoded back and compared pixel by pixel before it is written; any failure falls
// back to a plain Paeth RGBA encode.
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

// ---------------------------------------------------------------- squeeze one image

// Screening deflate: level 6 ranks the form/filter candidates; the winner is rewritten at level 9 below.
const SCREEN = { level: 6, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };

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
  // Screen every form under cheap filter choices, weighed by zlib level 6 with the form's chunk bytes:
  // the per-row heuristics (entropy, signed-sum, distinct-pairs) and every fixed filter, since a fixed
  // Sub or Up sometimes beats every adaptive choice (notably on transparent-background captures).
  const screened = [];
  for (const form of forms) {
    const choices = form.colourType === 3 ? ['entropy', 'minsum', 'pairs', 'sumsq', 0, 1, 2, 4] : ['entropy', 'minsum', 'pairs', 'sumsq', 0, 1, 2, 3, 4];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunkBytesOf(form);
      screened.push({ form, data, bytes });
    }
  }
  screened.sort((a, b) => a.bytes - b.bytes);
  // Final write at level 9 on the two best screened data sets (level 6 can misrank close candidates):
  // the default strategy and the filtered strategy (which favours short matches on filtered data) are
  // both tried on each and the smallest PNG is kept.
  let bestPng = null;
  for (const { form, data } of screened.slice(0, 2)) {
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const stream = deflateSync(data, { level: 9, memLevel: 9, strategy });
      const png = pngOfForm(width, height, form, new Uint8Array(stream.buffer, stream.byteOffset, stream.length));
      if (bestPng === null || png.length < bestPng.length) bestPng = png;
    }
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
