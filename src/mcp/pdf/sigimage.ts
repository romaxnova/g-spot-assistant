/**
 * Small pictures for email signatures: a photo turned upright, cropped to a
 * circle or a square (or kept whole, for a logo), scaled down and written as
 * a PNG, keeping a logo's transparency. Runs in the PDF child process with
 * the same memory limits, since decoding a phone photo is the heavy part.
 *
 * PNG is decoded and encoded here with node:zlib (8-bit and 16-bit, grey,
 * RGB, palette, with or without alpha; interlaced PNGs are refused with a
 * plain message); JPEG with jpeg-js.
 */
import { deflateSync, inflateSync } from 'node:zlib';
import jpeg from 'jpeg-js';
import { exifOrientation, imageKind, orient, unsupportedImage } from './images.js';
import { PdfOpError } from './pages.js';

export type SignatureShape = 'circle' | 'square' | 'whole';

export interface Rgba {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Largest picture accepted, in megapixels (a 48 MP phone photo is fine; a decompression bomb is not). */
const MAX_MP = 60;

/* ---------- PNG ---------- */

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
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

/** RGBA pixels as a PNG (filter 0 rows; zlib does the work). */
export function encodePng(img: Rgba): Uint8Array {
  const { width, height, data } = img;
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    raw.set(data.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = deflateSync(raw, { level: 9 });
  const parts = [PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', new Uint8Array(idat.buffer, idat.byteOffset, idat.length)), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** A PNG's pixels as RGBA. */
export function decodePng(bytes: Uint8Array, name: string): Rgba {
  const bad = (why: string) => new PdfOpError(`"${name}" is not a readable PNG (${why}).`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colour = 0;
  let palette: Uint8Array | undefined;
  let alphaTable: Uint8Array | undefined;
  const idat: Uint8Array[] = [];
  while (at + 8 <= bytes.length) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (data.length !== length) throw bad('cut short');
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      depth = data[8]!;
      colour = data[9]!;
      if (data[12] !== 0) throw new PdfOpError(`"${name}" is an interlaced PNG, which is not supported here: ask for a JPEG or another PNG of it.`);
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') alphaTable = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + length;
  }
  const channels = CHANNELS[colour];
  if (!width || !height || channels === undefined || ![1, 2, 4, 8, 16].includes(depth)) throw bad('unknown layout');
  if (width * height > MAX_MP * 1e6) throw new PdfOpError(`"${name}" is too large (${Math.round((width * height) / 1e6)} MP).`);
  const bitsPerPixel = channels * depth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, bitsPerPixel >> 3);
  let raw: Uint8Array;
  try {
    const joined = Buffer.concat(idat);
    const inflated = inflateSync(joined, { maxOutputLength: (stride + 1) * height + 1 });
    raw = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.length);
  } catch {
    throw bad('damaged data');
  }
  if (raw.length < (stride + 1) * height) throw bad('cut short');
  // Undo the row filters.
  const rows = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = rows.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rows.subarray((y - 1) * stride, y * stride) : undefined;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp]! : 0;
      const b = prev ? prev[x]! : 0;
      const c = prev && x >= bpp ? prev[x - bpp]! : 0;
      let p: number;
      switch (filter) {
        case 0:
          p = 0;
          break;
        case 1:
          p = a;
          break;
        case 2:
          p = b;
          break;
        case 3:
          p = (a + b) >> 1;
          break;
        case 4: {
          const pa = Math.abs(b - c);
          const pb = Math.abs(a - c);
          const pc = Math.abs(a + b - 2 * c);
          p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default:
          throw bad('unknown row filter');
      }
      row[x] = (src[x]! + p) & 0xff;
    }
  }
  // Samples to RGBA.
  const out = new Uint8Array(width * height * 4);
  const max = (1 << Math.min(depth, 8)) - 1;
  const sample = (row: Uint8Array, i: number): number => {
    if (depth === 8) return row[i]!;
    if (depth === 16) return row[i * 2]!; // the high byte
    const bit = i * depth;
    const v = (row[bit >> 3]! >> (8 - depth - (bit & 7))) & max;
    return colour === 3 ? v : Math.round((v * 255) / max);
  };
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const s = x * channels;
      if (colour === 3) {
        const idx = sample(row, s);
        if (!palette || idx * 3 + 2 >= palette.length) throw bad('missing palette');
        out[o] = palette[idx * 3]!;
        out[o + 1] = palette[idx * 3 + 1]!;
        out[o + 2] = palette[idx * 3 + 2]!;
        out[o + 3] = alphaTable && idx < alphaTable.length ? alphaTable[idx]! : 255;
      } else if (colour === 0 || colour === 4) {
        const g = sample(row, s);
        out[o] = out[o + 1] = out[o + 2] = g;
        out[o + 3] = colour === 4 ? sample(row, s + 1) : 255;
      } else {
        out[o] = sample(row, s);
        out[o + 1] = sample(row, s + 1);
        out[o + 2] = sample(row, s + 2);
        out[o + 3] = colour === 6 ? sample(row, s + 3) : 255;
      }
    }
  }
  return { data: out, width, height };
}

/* ---------- Pixels ---------- */

/** Area-average downscaling that keeps transparency (colours weighted by alpha, so edges do not darken). */
export function shrink(src: Rgba, dw: number, dh: number): Rgba {
  const { data, width: sw, height: sh } = src;
  if (dw >= sw && dh >= sh) return src;
  const out = new Uint8Array(dw * dh * 4);
  const xs = sw / dw;
  const ys = sh / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = y * ys;
    const y1 = y0 + ys;
    for (let x = 0; x < dw; x++) {
      const x0 = x * xs;
      const x1 = x0 + xs;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let area = 0;
      for (let sy = Math.floor(y0); sy < Math.min(sh, Math.ceil(y1)); sy++) {
        const wy = Math.min(y1, sy + 1) - Math.max(y0, sy);
        for (let sx = Math.floor(x0); sx < Math.min(sw, Math.ceil(x1)); sx++) {
          const w = (Math.min(x1, sx + 1) - Math.max(x0, sx)) * wy;
          if (w <= 0) continue;
          const s = (sy * sw + sx) * 4;
          const wa = w * data[s + 3]!;
          r += data[s]! * wa;
          g += data[s + 1]! * wa;
          b += data[s + 2]! * wa;
          a += wa;
          area += w;
        }
      }
      const o = (y * dw + x) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round(a / (area || 1));
    }
  }
  return { data: out, width: dw, height: dh };
}

/** The centred square of the picture (the top third kept for portraits taller than wide, where faces are). */
export function cropSquare(src: Rgba): Rgba {
  const side = Math.min(src.width, src.height);
  const left = Math.floor((src.width - side) / 2);
  const top = src.height > src.width ? Math.floor((src.height - side) * 0.25) : Math.floor((src.height - side) / 2);
  const out = new Uint8Array(side * side * 4);
  for (let y = 0; y < side; y++) out.set(src.data.subarray(((top + y) * src.width + left) * 4, ((top + y) * src.width + left + side) * 4), y * side * 4);
  return { data: out, width: side, height: side };
}

/** A square picture with everything outside its inscribed circle made transparent (smooth edge). */
export function circleMask(src: Rgba): Rgba {
  const out = Uint8Array.from(src.data);
  const r = src.width / 2;
  for (let y = 0; y < src.height; y++) {
    for (let x = 0; x < src.width; x++) {
      const d = Math.hypot(x + 0.5 - r, y + 0.5 - r);
      const cover = Math.max(0, Math.min(1, r - d + 0.5));
      const o = (y * src.width + x) * 4 + 3;
      out[o] = Math.round(out[o]! * cover);
    }
  }
  return { data: out, width: src.width, height: src.height };
}

/** Any JPEG (turned upright) or PNG as RGBA pixels. */
function decode(bytes: Uint8Array, name: string): Rgba {
  const kind = imageKind(bytes);
  if (kind === 'png') return decodePng(bytes, name);
  if (kind !== 'jpeg') throw unsupportedImage(kind ?? 'unknown', name);
  let decoded: { width: number; height: number; data: Uint8Array };
  try {
    decoded = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: MAX_MP, maxMemoryUsageInMB: 700 });
  } catch (err) {
    throw new PdfOpError(`"${name}" could not be decoded as a JPEG (${err instanceof Error ? err.message : String(err)}).`);
  }
  return orient(decoded.data, decoded.width, decoded.height, exifOrientation(bytes));
}

/**
 * The picture for a signature: upright, cut to `shape` and scaled so its longest side is `size` pixels
 * (pictures already smaller are not enlarged), as a PNG.
 */
export function signatureImage(bytes: Uint8Array, name: string, shape: SignatureShape, size: number): { data: Uint8Array; width: number; height: number } {
  let img = decode(bytes, name);
  if (shape !== 'whole') img = cropSquare(img);
  const scale = Math.min(1, size / Math.max(img.width, img.height));
  img = shrink(img, Math.max(1, Math.round(img.width * scale)), Math.max(1, Math.round(img.height * scale)));
  if (shape === 'circle') img = circleMask(img);
  return { data: encodePng(img), width: img.width, height: img.height };
}
