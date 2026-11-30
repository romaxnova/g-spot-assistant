/**
 * Photos for PDF pages: what kind of image a file is, which way up a phone
 * meant it (EXIF orientation), and a smaller JPEG of it when the original is
 * larger than a page needs. Decoding and encoding are jpeg-js (pure
 * JavaScript), run in the PDF child process with its memory limits.
 */
import jpeg from 'jpeg-js';
import { PdfOpError } from './pages.js';

export type ImageKind = 'jpeg' | 'png';

/** How photos are kept: the longest side in pixels and the JPEG quality. `original` keeps the bytes as they are. */
export type PhotoQuality = 'original' | 'high' | 'standard' | 'small';

export const PHOTO_PRESETS: Record<Exclude<PhotoQuality, 'original'>, { maxSide: number; quality: number; keepBelowBytes: number }> = {
  // An A4 page is 11.7 inches tall: 2400 px is about 200 dpi, 1800 px 150 dpi, 1200 px 100 dpi.
  high: { maxSide: 2400, quality: 85, keepBelowBytes: 1_500_000 },
  standard: { maxSide: 1800, quality: 75, keepBelowBytes: 700_000 },
  small: { maxSide: 1200, quality: 65, keepBelowBytes: 350_000 },
};

/** The image kinds a PDF page takes; anything else is named so the message can say what it is. */
export function imageKind(data: Uint8Array): ImageKind | 'heic' | 'webp' | 'gif' | 'tiff' | 'bmp' | undefined {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpeg';
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'png';
  const ascii = (from: number, to: number) => String.fromCharCode(...data.subarray(from, to));
  if (data.length >= 12 && ascii(4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif)/.test(ascii(8, 12))) return 'heic';
  if (data.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (data.length >= 4 && ascii(0, 4).startsWith('GIF8')) return 'gif';
  if (data.length >= 4 && (ascii(0, 4) === 'II*\0' || ascii(0, 4) === 'MM\0*')) return 'tiff';
  if (data.length >= 2 && ascii(0, 2) === 'BM') return 'bmp';
  return undefined;
}

export function unsupportedImage(kind: string, name: string): PdfOpError {
  const what = kind === 'heic' ? 'an iPhone HEIC photo' : `a ${kind.toUpperCase()} image`;
  return new PdfOpError(
    `"${name}" is ${what}, which a PDF page cannot take as it is: only JPEG and PNG photos are put into PDFs. ${
      kind === 'heic' ? 'Ask the user to send it as JPEG (on an iPhone: Settings › Camera › Formats › Most Compatible, or share it from Photos, which converts it).' : 'Ask for a JPEG or PNG copy.'
    }`,
  );
}

/** Width and height a JPEG declares in its frame header (SOF), or undefined if none is found. */
export function jpegSize(data: Uint8Array): { width: number; height: number } | undefined {
  let i = 2;
  while (i + 9 < data.length) {
    if (data[i] !== 0xff) return undefined;
    const marker = data[i + 1]!;
    if (marker === 0xff) {
      i++;
      continue;
    }
    const length = (data[i + 2]! << 8) | data[i + 3]!;
    // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (data[i + 5]! << 8) | data[i + 6]!, width: (data[i + 7]! << 8) | data[i + 8]! };
    }
    if (marker === 0xda) return undefined;
    i += 2 + length;
  }
  return undefined;
}

/**
 * The EXIF orientation of a JPEG (1-8; 1 = as stored). Phones store photos the
 * way the sensor saw them and record here how to turn them, so a portrait photo
 * comes out sideways unless this is applied.
 */
export function exifOrientation(data: Uint8Array): number {
  let i = 2;
  while (i + 4 < data.length && data[i] === 0xff) {
    const marker = data[i + 1]!;
    const length = (data[i + 2]! << 8) | data[i + 3]!;
    if (marker === 0xda || length < 2) break;
    if (marker === 0xe1 && length > 14 && String.fromCharCode(...data.subarray(i + 4, i + 8)) === 'Exif') {
      const tiff = i + 10;
      const little = data[tiff] === 0x49;
      const u16 = (at: number) => (little ? data[at]! | (data[at + 1]! << 8) : (data[at]! << 8) | data[at + 1]!);
      const u32 = (at: number) => (little ? (data[at]! | (data[at + 1]! << 8) | (data[at + 2]! << 16)) + data[at + 3]! * 0x1000000 : data[at]! * 0x1000000 + ((data[at + 1]! << 16) | (data[at + 2]! << 8) | data[at + 3]!));
      const end = i + 2 + length;
      if (tiff + 8 > end) return 1;
      const ifd = tiff + u32(tiff + 4);
      if (ifd + 2 > end) return 1;
      const entries = u16(ifd);
      for (let e = 0; e < entries; e++) {
        const at = ifd + 2 + e * 12;
        if (at + 12 > end) break;
        if (u16(at) === 0x0112) {
          const value = u16(at + 8);
          return value >= 1 && value <= 8 ? value : 1;
        }
      }
      return 1;
    }
    i += 2 + length;
  }
  return 1;
}

/** Orientations 5-8 turn the photo a quarter: its width and height swap on the page. */
export function swapsSides(orientation: number): boolean {
  return orientation >= 5 && orientation <= 8;
}

export interface PreparedPhoto {
  kind: ImageKind;
  data: Uint8Array;
  /** Pixel size as stored. */
  width: number;
  height: number;
  /** EXIF orientation still to apply when drawing (1 when the pixels are already upright). */
  orientation: number;
  /** True when the photo was decoded and written again (smaller, upright). */
  reencoded: boolean;
}

/**
 * A photo ready for a page. A JPEG larger than the preset needs (in pixels or
 * bytes) is scaled down, turned upright and written again; otherwise, and for
 * `original`, its bytes are kept and its orientation is applied when drawing.
 * Mirrored orientations (2, 4, 5, 7: some front cameras) are always written
 * upright, at full size for `original`. PNGs are kept as they are.
 */
export function preparePhoto(data: Uint8Array, quality: PhotoQuality, name: string): PreparedPhoto {
  const kind = imageKind(data);
  if (kind === 'png') {
    const w = (data[16]! << 24) | (data[17]! << 16) | (data[18]! << 8) | data[19]!;
    const h = (data[20]! << 24) | (data[21]! << 16) | (data[22]! << 8) | data[23]!;
    return { kind, data, width: w >>> 0, height: h >>> 0, orientation: 1, reencoded: false };
  }
  if (kind !== 'jpeg') throw unsupportedImage(kind ?? 'unknown', name);
  const size = jpegSize(data);
  if (!size || !size.width || !size.height) throw new PdfOpError(`"${name}" is not a readable JPEG photo.`);
  const orientation = exifOrientation(data);
  const mirrored = orientation === 2 || orientation === 4 || orientation === 5 || orientation === 7;
  const preset = quality === 'original' ? undefined : PHOTO_PRESETS[quality];
  const longSide = Math.max(size.width, size.height);
  const shrink = preset !== undefined && (longSide > preset.maxSide || data.length > preset.keepBelowBytes);
  if (!shrink && !mirrored) return { kind, data, ...size, orientation, reencoded: false };
  const maxSide = preset ? Math.min(preset.maxSide, longSide) : longSide;
  const out = reencodeJpeg(data, orientation, maxSide, preset?.quality ?? 90, name);
  // A re-encode that saves nothing (a small, already compressed photo) is not worth the loss.
  if (!mirrored && out.data.length >= data.length * 0.9) return { kind, data, ...size, orientation, reencoded: false };
  return { kind, data: out.data, width: out.width, height: out.height, orientation: 1, reencoded: true };
}

/** Decodes a JPEG, scales it so its longest side is at most maxSide, turns it upright and encodes it again. */
export function reencodeJpeg(data: Uint8Array, orientation: number, maxSide: number, quality: number, name: string): { data: Uint8Array; width: number; height: number } {
  let decoded: { width: number; height: number; data: Uint8Array };
  try {
    decoded = jpeg.decode(data, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 120, maxMemoryUsageInMB: 1024 });
  } catch (err) {
    throw new PdfOpError(`"${name}" could not be decoded as a JPEG (${err instanceof Error ? err.message : String(err)}).`);
  }
  const scale = Math.min(1, maxSide / Math.max(decoded.width, decoded.height));
  const w = Math.max(1, Math.round(decoded.width * scale));
  const h = Math.max(1, Math.round(decoded.height * scale));
  const small = scale < 1 ? resample(decoded.data, decoded.width, decoded.height, w, h) : decoded.data;
  const upright = orient(small, w, h, orientation);
  const encoded = jpeg.encode({ data: upright.data, width: upright.width, height: upright.height }, quality);
  return { data: new Uint8Array(encoded.data.buffer, encoded.data.byteOffset, encoded.data.length), width: upright.width, height: upright.height };
}

/** Area-average downscaling of RGBA pixels (each target pixel is the mean of the source pixels it covers). */
export function resample(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  const out = new Uint8Array(dw * dh * 4);
  const xs = sw / dw;
  const ys = sh / dh;
  const acc = new Float64Array(dw * 4);
  const weight = new Float64Array(dw);
  for (let y = 0; y < dh; y++) {
    acc.fill(0);
    weight.fill(0);
    const y0 = y * ys;
    const y1 = y0 + ys;
    for (let sy = Math.floor(y0); sy < Math.min(sh, Math.ceil(y1)); sy++) {
      const wy = Math.min(y1, sy + 1) - Math.max(y0, sy);
      if (wy <= 0) continue;
      const row = sy * sw * 4;
      for (let x = 0; x < dw; x++) {
        const x0 = x * xs;
        const x1 = x0 + xs;
        for (let sx = Math.floor(x0); sx < Math.min(sw, Math.ceil(x1)); sx++) {
          const wgt = (Math.min(x1, sx + 1) - Math.max(x0, sx)) * wy;
          if (wgt <= 0) continue;
          const s = row + sx * 4;
          const a = x * 4;
          acc[a] = acc[a]! + src[s]! * wgt;
          acc[a + 1] = acc[a + 1]! + src[s + 1]! * wgt;
          acc[a + 2] = acc[a + 2]! + src[s + 2]! * wgt;
          weight[x] = weight[x]! + wgt;
        }
      }
    }
    for (let x = 0; x < dw; x++) {
      const o = (y * dw + x) * 4;
      const a = x * 4;
      const wgt = weight[x] || 1;
      out[o] = Math.round(acc[a]! / wgt);
      out[o + 1] = Math.round(acc[a + 1]! / wgt);
      out[o + 2] = Math.round(acc[a + 2]! / wgt);
      out[o + 3] = 255;
    }
  }
  return out;
}

/** RGBA pixels turned the way EXIF orientation `o` says, so they display upright with no orientation left to apply. */
export function orient(src: Uint8Array, sw: number, sh: number, o: number): { data: Uint8Array; width: number; height: number } {
  if (o === 1 || o < 1 || o > 8) return { data: src, width: sw, height: sh };
  const swap = swapsSides(o);
  const dw = swap ? sh : sw;
  const dh = swap ? sw : sh;
  const out = new Uint8Array(dw * dh * 4);
  for (let Y = 0; Y < dh; Y++) {
    for (let X = 0; X < dw; X++) {
      let sx: number;
      let sy: number;
      switch (o) {
        case 2: sx = sw - 1 - X; sy = Y; break;
        case 3: sx = sw - 1 - X; sy = sh - 1 - Y; break;
        case 4: sx = X; sy = sh - 1 - Y; break;
        case 5: sx = Y; sy = X; break;
        case 6: sx = Y; sy = sh - 1 - X; break;
        case 7: sx = sw - 1 - Y; sy = sh - 1 - X; break;
        default: sx = sw - 1 - Y; sy = X; break; // 8
      }
      const s = (sy * sw + sx) * 4;
      const d = (Y * dw + X) * 4;
      out[d] = src[s]!;
      out[d + 1] = src[s + 1]!;
      out[d + 2] = src[s + 2]!;
      out[d + 3] = src[s + 3]!;
    }
  }
  return { data: out, width: dw, height: dh };
}

/**
 * The image matrix (PDF "cm") that draws a stored image upright into the box
 * (x, y, w, h), w and h being its displayed size. Only the plain turns 1, 3,
 * 6 and 8 are drawn this way; preparePhoto writes mirrored ones upright.
 */
export function orientationMatrix(o: number, x: number, y: number, w: number, h: number): [number, number, number, number, number, number] {
  switch (o) {
    case 3:
      return [-w, 0, 0, -h, x + w, y + h];
    case 6:
      return [0, -h, w, 0, x, y + h];
    case 8:
      return [0, h, -w, 0, x + w, y];
    default:
      return [w, 0, 0, h, x, y];
  }
}
