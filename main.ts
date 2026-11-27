// png-squeeze-01: lossless PNG recompressor, written from scratch in this session.
//
// Idea: the input screenshots are stored PNGs (RGBA, unfiltered). For each image we
//   1. decode to raw RGBA,
//   2. shrink the colour form when the pixels allow it (palette <= 256 colours,
//      grey, grey+alpha, RGB, else RGBA),
//   3. try several whole-image filter plans (per-row best by a cheap score, plus
//      fixed filters) and keep the plan whose zlib level-9 stream is smallest,
//   4. write a minimal PNG (IHDR, PLTE/tRNS only when needed, one IDAT, IEND).
//
// Everything is a deterministic function of the input bytes: no clock, no
// randomness, no environment variation, so two runs write identical bytes.
// The output directory itself is never removed; only files inside it are written.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC-32 (PNG's ISO 3309) -------------------------------------------------
const CRC_TABLE: Int32Array = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG filter helpers -------------------------------------------------------
function paethPredict(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

function predictor(filter: number, left: number, up: number, upLeft: number): number {
  if (filter === 1) return left;
  if (filter === 2) return up;
  if (filter === 3) return (left + up) >> 1;
  if (filter === 4) return paethPredict(left, up, upLeft);
  return 0;
}

// ---- PNG decoding -------------------------------------------------------------
interface DecodedImage {
  width: number;
  height: number;
  rgba: Buffer;
}

function decodePng(bytes: Buffer): DecodedImage {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  let bitDepth = 8;
  const idatParts: Buffer[] = [];
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  while (pos + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(pos);
    const type = bytes.toString('ascii', pos + 4, pos + 8);
    const data = bytes.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IDAT') {
      idatParts.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + length;
  }
  if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType] ?? 0;
  if (channels === 0) throw new Error(`unsupported colour type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idatParts));
  const stride = width * channels;
  const rgba = Buffer.alloc(width * height * 4);
  const prevRow = Buffer.alloc(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const unfiltered = Buffer.alloc(stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? unfiltered[x - channels] : 0;
      const up = prevRow[x];
      const upLeft = x >= channels ? prevRow[x - channels] : 0;
      unfiltered[x] = (row[x] + predictor(filter, left, up, upLeft)) & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const s = x * channels;
      if (colorType === 6) {
        rgba[o] = unfiltered[s];
        rgba[o + 1] = unfiltered[s + 1];
        rgba[o + 2] = unfiltered[s + 2];
        rgba[o + 3] = unfiltered[s + 3];
      } else if (colorType === 2) {
        rgba[o] = unfiltered[s];
        rgba[o + 1] = unfiltered[s + 1];
        rgba[o + 2] = unfiltered[s + 2];
        rgba[o + 3] = 255;
      } else if (colorType === 0) {
        rgba[o] = unfiltered[s];
        rgba[o + 1] = unfiltered[s];
        rgba[o + 2] = unfiltered[s];
        rgba[o + 3] = 255;
      } else if (colorType === 4) {
        rgba[o] = unfiltered[s];
        rgba[o + 1] = unfiltered[s];
        rgba[o + 2] = unfiltered[s];
        rgba[o + 3] = unfiltered[s + 1];
      } else if (colorType === 3 && palette) {
        const idx = unfiltered[s] * 3;
        rgba[o] = palette[idx] ?? 0;
        rgba[o + 1] = palette[idx + 1] ?? 0;
        rgba[o + 2] = palette[idx + 2] ?? 0;
        rgba[o + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
    unfiltered.copy(prevRow);
  }
  return { width, height, rgba };
}

// ---- Image analysis -----------------------------------------------------------
interface Analysis {
  uniquePairs: number;
  allOpaque: boolean;
  allGrey: boolean;
}

function analyze(rgba: Buffer): Analysis {
  const seen = new Set<number>();
  let allOpaque = true;
  let allGrey = true;
  const n = rgba.length / 4;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (seen.size <= 256) {
      seen.add(((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
    }
  }
  return { uniquePairs: seen.size, allOpaque, allGrey };
}

// ---- Sample buffers for each colour form --------------------------------------
interface PaletteForm {
  colorType: 3;
  bpp: 1;
  samples: Buffer;
  plte: Buffer;
  trns: Buffer | null;
}

function paletteForm(rgba: Buffer, order: 'lex' | 'freq'): PaletteForm {
  const n = rgba.length / 4;
  const counts = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const entries = [...counts.keys()].map((key) => ({
    r: (key >>> 24) & 0xff,
    g: (key >>> 16) & 0xff,
    b: (key >>> 8) & 0xff,
    a: key & 0xff,
    count: counts.get(key) ?? 0,
  }));
  if (order === 'lex') {
    entries.sort((x, y) => x.r - y.r || x.g - y.g || x.b - y.b || x.a - y.a);
  } else {
    entries.sort((x, y) => y.count - x.count || x.r - y.r || x.g - y.g || x.b - y.b || x.a - y.a);
  }
  const indexOf = new Map<number, number>();
  entries.forEach((e, i) => {
    indexOf.set((((e.r << 24) | (e.g << 16) | (e.b << 8) | e.a) >>> 0), i);
  });
  const samples = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
    samples[i] = indexOf.get(key) ?? 0;
  }
  const plte = Buffer.alloc(entries.length * 3);
  const trns = Buffer.alloc(entries.length);
  let anyTransparent = false;
  entries.forEach((e, i) => {
    plte[i * 3] = e.r;
    plte[i * 3 + 1] = e.g;
    plte[i * 3 + 2] = e.b;
    trns[i] = e.a;
    if (e.a !== 255) anyTransparent = true;
  });
  return { colorType: 3, bpp: 1, samples, plte, trns: anyTransparent ? trns : null };
}

function plainForm(rgba: Buffer, colorType: 0 | 2 | 4 | 6): { colorType: number; bpp: number; samples: Buffer } {
  const n = rgba.length / 4;
  if (colorType === 0) {
    const samples = Buffer.alloc(n);
    for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
    return { colorType, bpp: 1, samples };
  }
  if (colorType === 4) {
    const samples = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
      samples[i * 2] = rgba[i * 4];
      samples[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return { colorType, bpp: 2, samples };
  }
  if (colorType === 2) {
    const samples = Buffer.alloc(n * 3);
    for (let i = 0; i < n; i++) {
      samples[i * 3] = rgba[i * 4];
      samples[i * 3 + 1] = rgba[i * 4 + 1];
      samples[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { colorType, bpp: 3, samples };
  }
  return { colorType, bpp: 4, samples: Buffer.from(rgba) };
}

// ---- Filtering ----------------------------------------------------------------
// A filter plan is either one fixed filter for every row, or a per-row choice:
// 'minsum' picks the filter with the smallest sum of |signed byte|, 'pairs' picks
// the filter with the fewest distinct neighbouring byte pairs (a proxy for how
// well LZ77 will match). Both are cheap, deterministic row scores.
//
// filterPlans runs every plan in ONE pass over the image: for each row it computes
// the five filtered variants once, scores each by both metrics, and appends the
// best variant per plan to that plan's output buffer. Sharing the per-row filter
// work across plans is what keeps a set of 8 screenshots inside the wall budget.
type FilterPlan = number | 'minsum' | 'pairs';

const PAIR_SEEN = new Uint8Array(65536);
const PAIR_TOUCHED: number[] = [];

function scorePairs(row: Buffer): number {
  let distinct = 0;
  PAIR_TOUCHED.length = 0;
  for (let x = 0; x + 1 < row.length; x++) {
    const key = (row[x] << 8) | row[x + 1];
    if (!PAIR_SEEN[key]) {
      PAIR_SEEN[key] = 1;
      PAIR_TOUCHED.push(key);
      distinct++;
    }
  }
  for (const key of PAIR_TOUCHED) PAIR_SEEN[key] = 0;
  return distinct;
}

function scoreMinSum(row: Buffer): number {
  let sum = 0;
  for (let x = 0; x < row.length; x++) {
    const v = row[x];
    const s = v >= 128 ? v - 256 : v;
    sum += s < 0 ? -s : s;
  }
  return sum;
}

// Filter one row with filter f into dst (predictor arithmetic inlined: this is
// the hot loop, so no per-byte function call).
function filterRowInto(row: Buffer, prevRow: Buffer, bpp: number, f: number, dst: Buffer): void {
  const stride = row.length;
  if (f === 0) {
    row.copy(dst);
    return;
  }
  for (let x = 0; x < stride; x++) {
    const left = x >= bpp ? row[x - bpp] : 0;
    const up = prevRow[x];
    const upLeft = x >= bpp ? prevRow[x - bpp] : 0;
    let pred: number;
    if (f === 1) pred = left;
    else if (f === 2) pred = up;
    else if (f === 3) pred = (left + up) >> 1;
    else pred = paethPredict(left, up, upLeft);
    dst[x] = (row[x] - pred) & 0xff;
  }
}

function filterPlans(samples: Buffer, width: number, height: number, bpp: number, plans: FilterPlan[]): Buffer[] {
  const stride = width * bpp;
  const outs = plans.map(() => Buffer.alloc(height * (stride + 1)));
  const prevRow = Buffer.alloc(stride);
  const trials: Buffer[] = [0, 1, 2, 3, 4].map(() => Buffer.alloc(stride));
  const fixedIdx: number[] = [];
  const perRowIdx: number[] = [];
  plans.forEach((plan, i) => {
    if (typeof plan === 'number') fixedIdx.push(i);
    else perRowIdx.push(i);
  });
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const at = y * (stride + 1);
    // Fixed plans: filter the row once per plan.
    for (const i of fixedIdx) {
      const f = plans[i] as number;
      filterRowInto(row, prevRow, bpp, f, trials[f]);
      outs[i][at] = f;
      trials[f].copy(outs[i], at + 1);
    }
    // Per-row plans: the five variants are computed once and shared.
    if (perRowIdx.length > 0) {
      const minSumScore = [0, 0, 0, 0, 0];
      const pairsScore = [0, 0, 0, 0, 0];
      for (let f = 0; f <= 4; f++) {
        filterRowInto(row, prevRow, bpp, f, trials[f]);
        minSumScore[f] = scoreMinSum(trials[f]);
        pairsScore[f] = scorePairs(trials[f]);
      }
      for (const i of perRowIdx) {
        const scores = plans[i] === 'minsum' ? minSumScore : pairsScore;
        let best = 0;
        for (let f = 1; f <= 4; f++) {
          if (scores[f] < scores[best]) best = f;
        }
        outs[i][at] = best;
        trials[best].copy(outs[i], at + 1);
      }
    }
    row.copy(prevRow);
  }
  return outs;
}

// ---- PNG writing ---------------------------------------------------------------
function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function writePng(width: number, height: number, colorType: number, plte: Buffer | null, trns: Buffer | null, idat: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // no interlace
  const parts: Buffer[] = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---- Compression ---------------------------------------------------------------
function squeeze(filtered: Buffer): Buffer {
  return deflateSync(filtered, { level: 9 });
}

function squeezeFiltered(filtered: Buffer): Buffer {
  return deflateSync(filtered, { level: 9, strategy: 1 });
}

// ---- Per-image driver ----------------------------------------------------------
interface Candidate {
  colorType: number;
  bpp: number;
  plte: Buffer | null;
  trns: Buffer | null;
  filtered: Buffer;
  packed: Buffer;
}

function compressImage(image: DecodedImage): Buffer {
  const { width, height, rgba } = image;
  const info = analyze(rgba);
  const candidates: Candidate[] = [];
  const consider = (colorType: number, bpp: number, samples: Buffer, plte: Buffer | null, trns: Buffer | null, plans: FilterPlan[]): void => {
    const filtereds = filterPlans(samples, width, height, bpp, plans);
    for (const filtered of filtereds) {
      const packed = squeeze(filtered);
      candidates.push({ colorType, bpp, plte, trns, filtered, packed });
    }
  };

  if (info.uniquePairs <= 256) {
    // Palette forms: two entry orderings, three filter plans each.
    for (const order of ['lex', 'freq'] as const) {
      const form = paletteForm(rgba, order);
      consider(3, 1, form.samples, form.plte, form.trns, ['minsum', 'pairs', 4]);
    }
    // A grey image can also be written as plain grey samples; try that too.
    if (info.allGrey) {
      const grey = plainForm(rgba, info.allOpaque ? 0 : 4);
      consider(grey.colorType, grey.bpp, grey.samples, null, null, ['minsum', 'pairs', 4]);
    }
  } else if (info.allGrey) {
    const grey = plainForm(rgba, info.allOpaque ? 0 : 4);
    consider(grey.colorType, grey.bpp, grey.samples, null, null, ['minsum', 'pairs', 0, 4]);
  } else if (info.allOpaque) {
    const rgb = plainForm(rgba, 2);
    consider(2, 3, rgb.samples, null, null, ['pairs', 0, 4]);
  } else {
    const full = plainForm(rgba, 6);
    consider(6, 4, full.samples, null, null, ['pairs', 0, 4]);
  }

  // Keep the smallest packed stream; also try the filtered (Z_FILTERED)
  // strategy on that winner, since it sometimes wins a little more.
  let best = candidates[0];
  for (const c of candidates) {
    if (c.packed.length < best.packed.length) best = c;
  }
  const altPacked = squeezeFiltered(best.filtered);
  const packed = altPacked.length < best.packed.length ? altPacked : best.packed;
  return writePng(width, height, best.colorType, best.plte, best.trns, packed);
}

// ---- Main ----------------------------------------------------------------------
function main(): void {
  for (const id of readdirSync(IN_DIR).sort()) {
    const inputPath = join(IN_DIR, id, 'image.png');
    const image = decodePng(readFileSync(inputPath));
    const png = compressImage(image);
    const outDir = join(OUT_DIR, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'image.png'), png);
  }
}

main();
