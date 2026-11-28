// png-squeeze-01: a lossless PNG squeezer for 1280x720 RGBA screenshots.
//
// Strategy, written from the PNG specification and the contest's published rules:
//  1. Decode the input PNG to exact RGBA (bit depth 8, colour types 0/2/3/4/6).
//  2. Shrink the representation first: a palette when the image holds at most 256
//     distinct colours, grey (or grey+alpha) when every pixel is grey, plain RGB
//     when every pixel is opaque, RGBA otherwise; a single transparent value can
//     be keyed with tRNS instead of carrying an alpha channel.
//  3. Choose filters per row: every row its own filter by the minimum-sum
//     heuristic, and by brute force (each of the five filters actually deflated
//     against the 32 KiB written before the row, the smallest kept).
//  4. Deflate the winner at zlib level 9 under several strategies and keep the
//     smallest stream. Everything is deterministic: no clock, no randomness.
//
// Input:  /input/<id>/image.png   (MAKEFUN_INPUT_DIR overrides /input)
// Output: /output/<id>/image.png  (MAKEFUN_OUTPUT_DIR overrides /output)
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

/* ------------------------------------------------------------------ */
/* CRC-32 (the PNG polynomial), built once at load.                    */
/* ------------------------------------------------------------------ */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  for (const [type, data] of chunks) parts.push(chunk(type, data));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth 8
  d[9] = colourType;
  d[10] = 0; // compression: deflate
  d[11] = 0; // filter method 0
  d[12] = 0; // no interlace
  return d;
}

/* ------------------------------------------------------------------ */
/* PNG decoding to RGBA.                                               */
/* ------------------------------------------------------------------ */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

/** Decode a bit-depth-8, non-interlaced PNG of a supported colour type to RGBA. */
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let bitDepth = 8;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (pos + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 8);
    const len = view.getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data.slice();
    } else if (type === 'tRNS') {
      trns = data.slice();
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('bit depth is not 8');
  if (interlace !== 0) throw new Error('interlaced PNG');
  if (!(colourType in CHANNELS)) throw new Error('unsupported colour type ' + colourType);
  const bpp = CHANNELS[colourType];
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const row = raw.subarray(src, src + stride);
    src += stride;
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error('bad filter ' + filter);
      cur[x] = v;
    }
    prev.set(cur);
    const dst = y * width * 4;
    if (colourType === 6) {
      rgba.set(cur, dst);
    } else if (colourType === 2) {
      for (let x = 0, s = 0, d = dst; x < width; x++, s += 3, d += 4) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s + 1];
        rgba[d + 2] = cur[s + 2];
        rgba[d + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0, d = dst; x < width; x++, d += 4) {
        rgba[d] = cur[x];
        rgba[d + 1] = cur[x];
        rgba[d + 2] = cur[x];
        rgba[d + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0, d = dst; x < width; x++, s += 2, d += 4) {
        rgba[d] = cur[s];
        rgba[d + 1] = cur[s];
        rgba[d + 2] = cur[s];
        rgba[d + 3] = cur[s + 1];
      }
    } else {
      // palette: PLTE holds RGB triples, tRNS the alpha of the first entries.
      if (palette === null) throw new Error('palette image without PLTE');
      for (let x = 0, d = dst; x < width; x++, d += 4) {
        const i = cur[x];
        rgba[d] = palette[i * 3];
        rgba[d + 1] = palette[i * 3 + 1];
        rgba[d + 2] = palette[i * 3 + 2];
        rgba[d + 3] = trns !== null && i < trns.length ? trns[i] : 255;
      }
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* PNG filtering (encoding direction) and filter-cost heuristics.      */
/* ------------------------------------------------------------------ */

/** Write one row filtered by `type` into `out` (length stride). */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev !== null ? prev[x] : 0;
    const upLeft = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

/** The PNG specification's minimum-sum heuristic cost of a filtered row. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** The fewest-distinct-pairs heuristic cost of a filtered row. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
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

/* ------------------------------------------------------------------ */
/* Image analysis: opacity, greyness, distinct colours.                */
/* ------------------------------------------------------------------ */

interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = words[i];
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else counts.set(w, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.entries()].map(([word, count]) => {
    const b = new Uint8Array(new Uint32Array([word]).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word, count };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value the image may key with tRNS instead of an
 * alpha channel: every pixel is opaque or that exact value at alpha 0, and no
 * opaque pixel shares the value. Null when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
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

/* ------------------------------------------------------------------ */
/* Palette forms.                                                      */
/* ------------------------------------------------------------------ */

/** Palette entries in trial order: transparent ones first, then by `order`. */
function paletteOrder(colours: Colour[], order: 'count' | 'luminance'): Colour[] {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
} {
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
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]) as number;
  return { plte, trns, indices };
}

/* ------------------------------------------------------------------ */
/* Filtered data for one form under one filter choice.                 */
/* ------------------------------------------------------------------ */

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/** Every row filtered by one fixed filter type. */
function filteredFixed(samples: Uint8Array, width: number, height: number, bpp: number, type: number): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    raw[at] = type;
    filterRow(type, samples.subarray(y * stride, (y + 1) * stride), y === 0 ? null : samples.subarray((y - 1) * stride, y * stride), bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

/**
 * All three adaptive choices in one pass over the rows: 'minsum' (the PNG
 * specification's minimum-sum heuristic), 'pairs' (fewest distinct byte
 * pairs) and 'brute' (each of the five filters actually deflated against
 * the 32 KiB written before the row). The five trial rows of a row are
 * computed once and shared by all three.
 */
function filteredAdaptive(samples: Uint8Array, width: number, height: number, bpp: number): { minsum: Uint8Array; pairs: Uint8Array; brute: Uint8Array } {
  const stride = width * bpp;
  const minsum = new Uint8Array(height * (stride + 1));
  const pairs = new Uint8Array(height * (stride + 1));
  const brute = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let minType = 0;
    let minCost = Infinity;
    let pairsType = 0;
    let pairsCost = Infinity;
    let bruteType = 0;
    let bruteCost = Infinity;
    const before = brute.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const s = signedSum(trial[t].subarray(1));
      if (s < minCost) {
        minCost = s;
        minType = t;
      }
      const p = pairsOf(trial[t].subarray(1), seen, ++stamp);
      if (p < pairsCost) {
        pairsCost = p;
        pairsType = t;
      }
      const c = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (c < bruteCost) {
        bruteCost = c;
        bruteType = t;
      }
    }
    minsum.set(trial[minType], at);
    pairs.set(trial[pairsType], at);
    brute.set(trial[bruteType], at);
  }
  return { minsum, pairs, brute };
}

/* ------------------------------------------------------------------ */
/* Screening: forms x filter choices, weighed by real deflate.         */
/* ------------------------------------------------------------------ */

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: Array<number | 'minsum' | 'pairs' | 'brute'>;
}

/** Every filter choice a form is screened with: the fixed filters and the three adaptive ones. */
const ALL_FILTERS: Array<number | 'minsum' | 'pairs' | 'brute'> = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: [...ALL_FILTERS] });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [...ALL_FILTERS] });
  return forms;
}

const chunkOverhead = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/**
 * Extra zlib settings tried on the winning filtered data, smallest kept.
 * Measured on the practice set: memLevel 5 and 6 beat 8 and 9 on every
 * theme (a smaller hash table picks nearer matches, which suits these
 * noisy screenshots), and Z_FILTERED wins on photo-like rows; Z_RLE never
 * wins and is catastrophically bad on RGBA, so it is not tried.
 */
const EXTRA_DEFLATE: Array<{ level: number; memLevel: number; strategy: number }> = [
  { level: 9, memLevel: 6, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 5, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 6, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 5, strategy: constants.Z_FILTERED },
];

/** The zlib setting every candidate is screened at (fast); the winner is re-weighed at level 9. */
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
/** How many screened candidates go on to the level-9 weigh. */
const FINALISTS = 2;

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const screened: Array<{ form: Form; data: Uint8Array; total: number }> = [];
  for (const form of formsOf(rgba)) {
    const overhead = chunkOverhead(form);
    const adaptive = filteredAdaptive(form.samples, width, height, form.bpp);
    for (const choice of form.filters) {
      const data =
        choice === 'minsum' ? adaptive.minsum
        : choice === 'pairs' ? adaptive.pairs
        : choice === 'brute' ? adaptive.brute
        : filteredFixed(form.samples, width, height, form.bpp, choice as number);
      const total = deflateSync(data, SCREEN).length + overhead;
      screened.push({ form, data, total });
    }
  }
  screened.sort((a, b) => a.total - b.total || (a.form.colourType - b.form.colourType));
  let best: { form: Form; data: Uint8Array; stream: Buffer } | null = null;
  for (const cand of screened.slice(0, FINALISTS)) {
    const stream = deflateSync(cand.data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
    if (best === null || stream.length < best.stream.length) best = { form: cand.form, data: cand.data, stream };
  }
  if (best === null) throw new Error('no form');
  for (const opts of EXTRA_DEFLATE) {
    const stream = deflateSync(best.data, opts);
    if (stream.length < best.stream.length) best.stream = stream;
  }
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(best.stream)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/* ------------------------------------------------------------------ */
/* Main: every instance of the set, in one run.                        */
/* ------------------------------------------------------------------ */

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(I, id, 'image.png'));
  } catch {
    continue;
  }
  const image = decodePng(new Uint8Array(bytes));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
