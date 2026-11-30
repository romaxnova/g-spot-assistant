/**
 * Where things are on a page, so text can be written onto forms that have no
 * fields (a scanned or flat cerfa): pdf.js gives each piece of text with its
 * position, size and direction. Positions are reported as the page is seen
 * (x from the left edge, y of the text baseline from the top edge, in points),
 * whatever the page's own rotation, and labels are found by their words
 * (accents, case, spaces and colons aside) so text can go right after
 * "Nom de naissance :" without anyone measuring the page.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import fontkit from '@cantoo/fontkit';
import { degrees, rgb, type PDFDocument, type PDFFont } from '@cantoo/pdf-lib';
import { loadPdfJs } from '../extract/pdf-text.js';
import { embedTextFont, finishFields, listFields, loadPdf, setFields, textFontBytes, type FieldInfo, type InputFile, type OpResult } from './edit.js';
import { parsePages, PdfOpError } from './pages.js';

const PDFJS_DIR = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));

/* ---------- Page geometry ---------- */

export interface Geometry {
  /** The visible box in PDF space: [x0, y0, x1, y1]. */
  view: [number, number, number, number];
  /** Clockwise turn of the page when shown. */
  rotate: 0 | 90 | 180 | 270;
}

function asRotation(r: number): Geometry['rotate'] {
  const n = (((Math.round(r / 90) * 90) % 360) + 360) % 360;
  return n as Geometry['rotate'];
}

/** Width and height of the page as shown. */
export function shownSize(g: Geometry): [number, number] {
  const w = g.view[2] - g.view[0];
  const h = g.view[3] - g.view[1];
  return g.rotate === 90 || g.rotate === 270 ? [h, w] : [w, h];
}

/** A PDF-space point as seen: [x from the left, y from the top]. */
export function toShown(g: Geometry, px: number, py: number): [number, number] {
  const [x0, y0, x1, y1] = g.view;
  switch (g.rotate) {
    case 90:
      return [py - y0, px - x0];
    case 180:
      return [x1 - px, py - y0];
    case 270:
      return [y1 - py, x1 - px];
    default:
      return [px - x0, y1 - py];
  }
}

/** The PDF-space point of a position as seen. */
export function toPdf(g: Geometry, x: number, y: number): [number, number] {
  const [x0, y0, x1, y1] = g.view;
  switch (g.rotate) {
    case 90:
      return [x0 + y, y0 + x];
    case 180:
      return [x1 - x, y0 + y];
    case 270:
      return [x1 - y, y1 - x];
    default:
      return [x0 + x, y1 - y];
  }
}

/** The PDF-space direction in which text reads left to right as seen. */
function shownRight(g: Geometry): [number, number] {
  switch (g.rotate) {
    case 90:
      return [0, 1];
    case 180:
      return [-1, 0];
    case 270:
      return [0, -1];
    default:
      return [1, 0];
  }
}

/* ---------- Text runs ---------- */

/** A piece of text as pdf.js gives it, in PDF space. */
export interface Run {
  str: string;
  /** Baseline origin. */
  x: number;
  y: number;
  /** Unit vector of the reading direction. */
  dx: number;
  dy: number;
  /** Advance width along the reading direction, and font size. */
  width: number;
  size: number;
}

export interface PageText {
  index: number;
  geometry: Geometry;
  runs: Run[];
}

interface PdfJsItem {
  str?: string;
  transform?: number[];
  width?: number;
}

/** The text runs and geometry of the given pages (zero-based). */
export async function readPages(data: Uint8Array, indices: number[]): Promise<PageText[]> {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({
    data: new Uint8Array(data),
    password: '',
    cMapUrl: join(PDFJS_DIR, 'cmaps') + '/',
    cMapPacked: true,
    standardFontDataUrl: join(PDFJS_DIR, 'standard_fonts') + '/',
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: false,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
  try {
    let doc;
    try {
      doc = await task.promise;
    } catch (err) {
      if ((err as { name?: string }).name === 'PasswordException') throw new PdfOpError('This PDF is protected by a password and cannot be opened without it.');
      throw new PdfOpError(`The file could not be read as a PDF (${err instanceof Error ? err.message : String(err)}).`);
    }
    const pages: PageText[] = [];
    for (const index of indices) {
      if (index >= doc.numPages) continue;
      const page = await doc.getPage(index + 1);
      const v = page.view;
      const geometry: Geometry = { view: [Math.min(v[0]!, v[2]!), Math.min(v[1]!, v[3]!), Math.max(v[0]!, v[2]!), Math.max(v[1]!, v[3]!)], rotate: asRotation(page.rotate) };
      const runs: Run[] = [];
      try {
        for (const item of (await page.getTextContent()).items as PdfJsItem[]) {
          const t = item.transform;
          if (typeof item.str !== 'string' || !item.str || !t) continue;
          const len = Math.hypot(t[0]!, t[1]!);
          const size = Math.hypot(t[2]!, t[3]!) || len;
          if (!len || !size) continue;
          runs.push({ str: item.str, x: t[4]!, y: t[5]!, dx: t[0]! / len, dy: t[1]! / len, width: item.width ?? 0, size });
        }
      } catch {
        // a damaged page has no text to place against
      }
      page.cleanup();
      pages.push({ index, geometry, runs });
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

/* ---------- Lines ---------- */

let metrics: ((ch: string) => number) | undefined;

/**
 * Relative width of a character, from Liberation Sans, whose widths match
 * Helvetica and Arial: pdf.js gives the width of a whole run only, and a run's
 * width shared out by these widths puts each character close to where it is
 * (dots and spaces are narrow, capitals wide), even in other fonts.
 */
function charWidth(ch: string): number {
  if (!metrics) {
    const font = fontkit.create(textFontBytes()) as { unitsPerEm: number; glyphForCodePoint(cp: number): { advanceWidth: number } | null };
    const cache = new Map<string, number>();
    metrics = (c) => {
      let w = cache.get(c);
      if (w === undefined) {
        const glyph = font.glyphForCodePoint(c.codePointAt(0)!);
        w = glyph && glyph.advanceWidth > 0 ? glyph.advanceWidth / font.unitsPerEm : 0.55;
        cache.set(c, w);
      }
      return w;
    };
  }
  return metrics(ch);
}

/** One line of text: runs on one baseline, in reading order, with the position of every character. */
interface Line {
  text: string;
  /** For each character of text: where it starts and ends (a space added between runs spans the gap). */
  at: { x: number; y: number }[];
  ends: { x: number; y: number }[];
  /** The end point of the last character. */
  end: { x: number; y: number };
  dx: number;
  dy: number;
  size: number;
}

/** Runs grouped into lines along their own direction (so turned pages and turned text work alike). A wide gap starts a new line: form columns stay apart. */
export function linesOf(runs: Run[]): Line[] {
  const lines: Line[] = [];
  const sorted = [...runs].sort((a, b) => {
    // Order by distance across the reading direction, then along it.
    const across = -(a.x * -a.dy + a.y * a.dx) - -(b.x * -b.dy + b.y * b.dx);
    return Math.abs(across) > Math.min(a.size, b.size) * 0.4 ? across : a.x * a.dx + a.y * a.dy - (b.x * b.dx + b.y * b.dy);
  });
  let current: (Line & { across: number; alongEnd: number }) | undefined;
  // pdf.js adds space-only items across gaps; they would glue separate fields of a line together.
  for (const r of sorted.filter((run) => run.str.trim())) {
    const across = r.x * -r.dy + r.y * r.dx;
    const along = r.x * r.dx + r.y * r.dy;
    const sameLine =
      current &&
      Math.abs(current.dx * r.dx + current.dy * r.dy - 1) < 0.01 &&
      Math.abs(current.across - across) <= Math.max(current.size, r.size) * 0.4 &&
      along >= current.alongEnd - r.size * 0.6 &&
      along - current.alongEnd <= r.size * 4;
    if (!sameLine) {
      current = { text: '', at: [], ends: [], end: { x: r.x, y: r.y }, dx: r.dx, dy: r.dy, size: r.size, across, alongEnd: along };
      lines.push(current);
    } else if (along - current!.alongEnd > r.size * 0.15 && !/\s$/.test(current!.text) && !/^\s/.test(r.str)) {
      current!.text += ' ';
      current!.at.push({ ...current!.end });
      current!.ends.push({ x: r.x, y: r.y });
    }
    const line = current!;
    const chars = [...r.str];
    const widths = chars.map(charWidth);
    const total = widths.reduce((a, b) => a + b, 0) || 1;
    let before = 0;
    chars.forEach((ch, i) => {
      const f = (before / total) * r.width;
      before += widths[i]!;
      const g = (before / total) * r.width;
      line.text += ch;
      line.at.push({ x: r.x + r.dx * f, y: r.y + r.dy * f });
      line.ends.push({ x: r.x + r.dx * g, y: r.y + r.dy * g });
    });
    line.end = { x: r.x + r.dx * r.width, y: r.y + r.dy * r.width };
    line.alongEnd = along + r.width;
    line.size = Math.max(line.size, r.size);
  }
  return lines.filter((l) => l.text.trim());
}

/** A line as seen: [x, y of the baseline, font size, text], rounded. */
export type ShownLine = [number, number, number, string];

function shownLines(page: PageText): ShownLine[] {
  const g = page.geometry;
  const out = linesOf(page.runs).map((l): ShownLine => {
    const [x, y] = toShown(g, l.at[0]!.x, l.at[0]!.y);
    return [Math.round(x), Math.round(y), Math.round(l.size * 10) / 10, l.text.replace(/\s+/g, ' ').trim()];
  });
  return out.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

/* ---------- Finding labels ---------- */

const IGNORED = /[\s:：.…_*•·]/u;

/** Folded characters of a line with the index of the original character each came from. */
function folded(text: string): { chars: string; from: number[] } {
  let chars = '';
  const from: number[] = [];
  [...text].forEach((ch, i) => {
    if (IGNORED.test(ch)) return;
    for (const c of ch.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()) {
      chars += c;
      from.push(i);
    }
  });
  return { chars, from };
}

export interface LabelMatch {
  page: number;
  line: Line;
  /** Index of the label's first character in line.text. */
  start: number;
  /** Where text written after the label starts: on a dot leader that follows it, else just past the label (its word and colon included). */
  afterAt: { x: number; y: number };
  /** Whether afterAt is the start of a leader (written on as it is) or the label's end (a small gap is added). */
  onLeader: boolean;
}

/** Dots and underscores that mark where to write. */
const LEADER = /[.…_]/u;

/** Every place the label appears, in page order. */
export function findLabel(pages: PageText[], label: string): LabelMatch[] {
  const target = folded(label).chars;
  if (!target) throw new PdfOpError(`"${label}" has no letters to look for.`);
  const found: LabelMatch[] = [];
  for (const page of pages) {
    for (const line of linesOf(page.runs)) {
      const f = folded(line.text);
      for (let k = f.chars.indexOf(target); k >= 0; k = f.chars.indexOf(target, k + 1)) {
        const chars = [...line.text];
        const start = f.from[k]!;
        let last = f.from[k + target.length - 1]!;
        let i = last + 1;
        // The rest of the word the label ends in ("Prénom" in "Prénom(s)"), then spaces and a colon.
        while (i < chars.length && !/\s/u.test(chars[i]!) && !LEADER.test(chars[i]!) && !/[:：]/u.test(chars[i]!)) last = i++;
        while (i < chars.length && /[\s:：]/u.test(chars[i]!)) {
          if (!/\s/u.test(chars[i]!)) last = i;
          i++;
        }
        const onLeader = i < chars.length && LEADER.test(chars[i]!);
        found.push({ page: page.index, line, start, afterAt: onLeader ? line.at[i]! : line.ends[last]!, onLeader });
      }
    }
  }
  return found;
}

/* ---------- Writing on pages ---------- */

export interface Placement {
  text?: string;
  /** Write after, before or below a label found on the page. */
  after?: string;
  before?: string;
  below?: string;
  /** 1-based page (to choose among pages, and required with x and y). */
  page?: number;
  /** Which appearance of the label, 1-based, when it appears several times. */
  occurrence?: number;
  /** Position as seen (points from the left and top edges; y is the baseline). */
  x?: number;
  y?: number;
  size?: number;
  /** Shift right and down from the found position, in points. */
  dx?: number;
  dy?: number;
  /** Distance between the starts of successive characters, for forms with one box per letter. */
  spacing?: number;
}

export interface FillParams {
  fields?: Record<string, string | number | boolean | string[]>;
  texts?: Placement[];
  checks?: Placement[];
  flatten?: boolean;
}

interface Spot {
  page: number;
  x: number;
  y: number;
  dx: number;
  dy: number;
  size: number;
}

function labelOf(p: Placement): { mode: 'after' | 'before' | 'below'; label: string } | undefined {
  const modes = (['after', 'before', 'below'] as const).filter((m) => p[m]?.trim());
  if (modes.length > 1) throw new PdfOpError('Give one of after, before or below for each text, not several.');
  return modes.length ? { mode: modes[0]!, label: p[modes[0]!]!.trim() } : undefined;
}

/** Where a text or mark goes, in PDF space, with its reading direction. */
function locate(p: Placement, pages: PageText[], width: (size: number) => number): Spot {
  const anchor = labelOf(p);
  if (!anchor) {
    if (p.page === undefined || p.x === undefined || p.y === undefined) throw new PdfOpError('Each text needs a label to write next to (after, before or below), or page with x and y (from pdf_inspect).');
    const page = pages.find((pg) => pg.index === p.page! - 1);
    if (!page) throw new PdfOpError(`Page ${p.page} does not exist.`);
    const [px, py] = toPdf(page.geometry, p.x + (p.dx ?? 0), p.y + (p.dy ?? 0));
    const [dx, dy] = shownRight(page.geometry);
    return { page: page.index, x: px, y: py, dx, dy, size: p.size ?? 10 };
  }
  const mode = anchor.mode;
  let matches = findLabel(pages, anchor.label);
  if (p.page !== undefined) matches = matches.filter((m) => m.page === p.page! - 1);
  if (!matches.length) throw new PdfOpError(`"${anchor.label}" was not found${p.page ? ` on page ${p.page}` : ''}. pdf_inspect shows the page's text; a scanned page has none (write by x and y instead).`);
  if (p.occurrence !== undefined) {
    if (p.occurrence < 1 || p.occurrence > matches.length) throw new PdfOpError(`"${anchor.label}" appears ${matches.length} time${matches.length > 1 ? 's' : ''}; occurrence ${p.occurrence} does not exist.`);
    matches = [matches[p.occurrence - 1]!];
  }
  if (matches.length > 1) {
    const list = matches.slice(0, 8).map((m, i) => `${i + 1}: page ${m.page + 1}, "${m.line.text.trim().slice(0, 60)}"`);
    throw new PdfOpError(`"${anchor.label}" appears ${matches.length} times; say which with occurrence (or page): ${list.join('; ')}.`);
  }
  const m = matches[0]!;
  const { dx, dy } = m.line;
  const size = p.size ?? Math.min(11, Math.max(7, m.line.size));
  let x: number;
  let y: number;
  if (mode === 'after') {
    // On a dot leader as it is; otherwise a small gap after the label, never over the next word.
    const gap = m.onLeader ? 0 : size * 0.4;
    // Written on dots, the text sits a little above them, as a hand would write.
    const lift = m.onLeader ? size * 0.2 : 0;
    x = m.afterAt.x + dx * gap - dy * lift;
    y = m.afterAt.y + dy * gap + dx * lift;
  } else if (mode === 'before') {
    const start = m.line.at[m.start]!;
    const back = width(size) + size * 0.4;
    x = start.x - dx * back;
    y = start.y - dy * back;
  } else {
    const start = m.line.at[m.start]!;
    // "Down" as read: the reading direction turned a quarter clockwise.
    x = start.x + dy * size * 1.4;
    y = start.y - dx * size * 1.4;
  }
  x += dx * (p.dx ?? 0) + dy * (p.dy ?? 0);
  y += dy * (p.dx ?? 0) - dx * (p.dy ?? 0);
  return { page: m.page, x, y, dx, dy, size };
}

function draw(doc: PDFDocument, font: PDFFont, spot: Spot, text: string, spacing: number | undefined): void {
  const page = doc.getPage(spot.page);
  const rotate = degrees((Math.atan2(spot.dy, spot.dx) * 180) / Math.PI);
  const color = rgb(0, 0, 0);
  if (!spacing) {
    page.drawText(text, { x: spot.x, y: spot.y, size: spot.size, font, rotate, color });
    return;
  }
  [...text].forEach((ch, i) => {
    if (!ch.trim()) return;
    // Each letter centred in its box.
    const offset = i * spacing + (spacing - font.widthOfTextAtSize(ch, spot.size)) / 2;
    page.drawText(ch, { x: spot.x + spot.dx * offset, y: spot.y + spot.dy * offset, size: spot.size, font, rotate, color });
  });
}

/** Characters the text font cannot draw (emoji and the like), named for the message. */
function checkDrawable(font: PDFFont, text: string): void {
  const missing = [...new Set([...text].filter((ch) => ch.trim() && !font.getCharacterSet().includes(ch.codePointAt(0)!)))];
  if (missing.length) throw new PdfOpError(`The font cannot draw ${missing.map((c) => `"${c}"`).join(', ')}: write those characters another way.`);
}

/**
 * Fills a form: its fields by name, text written next to labels or at
 * positions, and boxes marked with an X. Field values in any script are drawn
 * with the text font; the fields stay editable unless flatten is set.
 */
export async function fill(input: InputFile, params: FillParams): Promise<OpResult> {
  const doc = await loadPdf(input);
  const notes: string[] = [];
  let fieldsSet = 0;
  if (params.fields && Object.keys(params.fields).length) fieldsSet = setFields(doc, params.fields);
  const texts = params.texts ?? [];
  const checks = params.checks ?? [];
  const placed: { what: string; page: number; x: number; y: number }[] = [];
  if (texts.length || checks.length) {
    const pages = await readPages(input.data, Array.from({ length: doc.getPageCount() }, (_, i) => i));
    const font = await embedTextFont(doc);
    const record = (what: string, spot: Spot) => {
      const g = pages.find((p) => p.index === spot.page)!.geometry;
      const [x, y] = toShown(g, spot.x, spot.y);
      placed.push({ what: what.length > 40 ? `${what.slice(0, 40)}…` : what, page: spot.page + 1, x: Math.round(x), y: Math.round(y) });
    };
    for (const t of texts) {
      const text = t.text ?? '';
      if (!text.trim()) throw new PdfOpError('Each entry of texts needs the text to write.');
      checkDrawable(font, text);
      const spot = locate(t, pages, (size) => font.widthOfTextAtSize(text, size));
      draw(doc, font, spot, text, t.spacing);
      record(text, spot);
    }
    for (const c of checks) {
      const mark = c.text?.trim() || 'X';
      checkDrawable(font, mark);
      const spot = locate(c, pages, (size) => font.widthOfTextAtSize(mark, size));
      draw(doc, font, spot, mark, undefined);
      record(mark, spot);
    }
  }
  if (fieldsSet || params.flatten) {
    let hasFields = fieldsSet > 0;
    if (!hasFields) {
      try {
        hasFields = doc.getForm().getFields().length > 0;
      } catch {
        hasFields = false;
      }
    }
    if (hasFields) await finishFields(doc, params.flatten ?? false);
    if (params.flatten && hasFields) notes.push('Fields were turned into plain text: the form can no longer be edited.');
  }
  if (!fieldsSet && !texts.length && !checks.length && !params.flatten) throw new PdfOpError('Nothing to fill: give fields, texts or checks.');
  const data = await doc.save({ useObjectStreams: true });
  return { outputs: [{ data, pages: doc.getPageCount() }], notes, info: { fields_set: fieldsSet || undefined, written: placed.length ? placed : undefined } };
}

/* ---------- Inspecting ---------- */

interface ShownField extends FieldInfo {
  /** The text nearest to the field's left or above it: usually its question. */
  label?: string;
}

/**
 * What is on the pages: the form fields (name, type, tooltip, the label next to
 * them, value, choices, box) and the text lines with their positions, so Claude
 * can fill fields by name or write next to labels.
 */
export async function inspect(input: InputFile, pagesSpec: string | undefined, maxChars: number): Promise<OpResult> {
  const doc = await loadPdf(input);
  const count = doc.getPageCount();
  const indices = [...new Set(parsePages(pagesSpec, count))].sort((a, b) => a - b);
  const pages = await readPages(input.data, indices);
  const notes: string[] = [];
  const byIndex = new Map(pages.map((p) => [p.index, p]));
  const lines = new Map(pages.map((p) => [p.index, shownLines(p)]));
  const fields: ShownField[] = [];
  for (const { info, pageIndex, rect } of listFields(doc)) {
    if (pageIndex !== undefined && !byIndex.has(pageIndex)) continue;
    const field: ShownField = { ...info };
    if (pageIndex !== undefined && rect) {
      const page = byIndex.get(pageIndex)!;
      const corners = [toShown(page.geometry, rect.x, rect.y), toShown(page.geometry, rect.x + rect.width, rect.y + rect.height)];
      const left = Math.min(corners[0]![0], corners[1]![0]);
      const top = Math.min(corners[0]![1], corners[1]![1]);
      const right = Math.max(corners[0]![0], corners[1]![0]);
      const bottom = Math.max(corners[0]![1], corners[1]![1]);
      field.page = pageIndex + 1;
      field.box = [Math.round(left), Math.round(top), Math.round(right - left), Math.round(bottom - top)];
      field.label = nearestLabel(lines.get(pageIndex) ?? [], left, top, bottom);
    }
    fields.push(field);
  }
  const text: { page: number; size: [number, number]; rotation?: number; lines: ShownLine[] }[] = [];
  let chars = 0;
  let cut = false;
  for (const page of pages) {
    const [w, h] = shownSize(page.geometry);
    const all = lines.get(page.index) ?? [];
    const kept: ShownLine[] = [];
    for (const l of all) {
      if (chars + l[3].length > maxChars) {
        cut = true;
        break;
      }
      chars += l[3].length + 12;
      kept.push(l);
    }
    text.push({ page: page.index + 1, size: [Math.round(w), Math.round(h)], rotation: page.geometry.rotate || undefined, lines: kept });
    if (cut) break;
  }
  if (cut) notes.push(`Text was cut at ${maxChars} characters: ask for fewer pages (pages "3-4") or raise max_chars.`);
  if (pages.length && pages.every((p) => !p.runs.length)) notes.push('These pages have no text layer (a scan): write by x and y, using the page size to estimate positions.');
  if (fields.length > 300) {
    notes.push(`${fields.length} fields; the first 300 are listed (ask for fewer pages).`);
    fields.length = 300;
  }
  return {
    outputs: [],
    notes,
    info: {
      pages: count,
      fields: fields.length ? fields : undefined,
      fields_note: fields.length ? undefined : 'No form fields: write next to labels with pdf_fill texts/checks.',
      line_format: '[x, y, font size, text]: x from the left edge and y of the text baseline from the top edge of the page as seen, in points (1/72 inch).',
      text,
    },
  };
}

/** The closest line ending left of the box on its level, else the closest line just above it. */
function nearestLabel(lines: ShownLine[], left: number, top: number, bottom: number): string | undefined {
  let best: { score: number; text: string } | undefined;
  for (const [x, y, size, text] of lines) {
    const approxRight = x + text.length * size * 0.5;
    let score: number | undefined;
    if (y >= top - size * 0.2 && y - size <= bottom && x < left) score = Math.max(0, left - approxRight);
    else if (y <= top && top - y < 30 && x < left + 200) score = 20 + (top - y) + Math.abs(x - left) * 0.1;
    if (score !== undefined && (!best || score < best.score)) best = { score, text };
  }
  return best && best.text.length > 80 ? `${best.text.slice(0, 80)}…` : best?.text;
}
