/**
 * PDF documents built and changed with pdf-lib (the maintained @cantoo fork,
 * which also opens PDFs protected by an owner password only, as many official
 * forms are): pages copied, removed, turned, photos placed on pages, embedded
 * photos made smaller, form fields filled and text written on flat forms.
 * Runs in the PDF child process (child.ts); nothing here does I/O except
 * reading the bundled font file.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import fontkit from '@cantoo/fontkit';
import {
  concatTransformationMatrix,
  degrees,
  drawObject,
  PDFArray,
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  PDFName,
  PDFNumber,
  PDFOptionList,
  PDFRadioGroup,
  PDFRawStream,
  PDFRef,
  PDFSignature,
  PDFStream,
  PDFTextField,
  popGraphicsState,
  pushGraphicsState,
  type PDFField,
  type PDFFont,
  type PDFPage,
} from '@cantoo/pdf-lib';
import jpeg from 'jpeg-js';
import { exifOrientation, imageKind, orientationMatrix, preparePhoto, PHOTO_PRESETS, resample, swapsSides, unsupportedImage, type PhotoQuality } from './images.js';
import { normalizeRotation, parsePages, PdfOpError } from './pages.js';

export interface InputFile {
  name: string;
  data: Uint8Array;
}

export interface OutputFile {
  data: Uint8Array;
  pages: number;
  /** What this file holds, for split results ("pages 1-3"). */
  label?: string;
}

export interface OpResult {
  outputs: OutputFile[];
  notes: string[];
  info?: Record<string, unknown>;
}

const MM = 72 / 25.4;
const PAGE_SIZES = { a4: [595.28, 841.89], letter: [612, 792] } as const;
/** Pages one result may have. */
export const MAX_PAGES = 2000;

/* ---------- Loading ---------- */

export function isPdf(data: Uint8Array): boolean {
  const head = Buffer.from(data.buffer, data.byteOffset, Math.min(1024, data.length)).toString('latin1');
  return head.includes('%PDF-');
}

/**
 * A PDF opened for changes. An empty user password is tried, which opens the
 * forms administrations publish protected against changes (owner password
 * only); the copy written out is no longer protected.
 */
export async function loadPdf(file: InputFile): Promise<PDFDocument> {
  if (!isPdf(file.data)) throw new PdfOpError(`"${file.name}" is not a PDF.`);
  try {
    const doc = await PDFDocument.load(file.data, { password: '', updateMetadata: false, throwOnInvalidObject: false });
    // Left behind by parsing: the old cross-reference streams and, once decrypted, the encryption
    // dictionary. Written out, they would make the copy look encrypted again.
    dropUnreachable(doc);
    return doc;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/password|decrypt|encrypt/i.test(message)) throw new PdfOpError(`"${file.name}" is protected by a password and cannot be opened without it.`);
    throw new PdfOpError(`"${file.name}" could not be read as a PDF (${message}).`);
  }
}

let fontBytes: Uint8Array | undefined;

/** Liberation Sans (SIL Open Font License), shipped with pdf.js: Latin with every accent, Greek and Cyrillic. */
export function textFontBytes(): Uint8Array {
  if (!fontBytes) {
    const pdfjsDir = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
    fontBytes = readFileSync(join(pdfjsDir, 'standard_fonts', 'LiberationSans-Regular.ttf'));
  }
  return fontBytes;
}

/** The text font, embedded once per document, keeping only the letters used. */
export async function embedTextFont(doc: PDFDocument): Promise<PDFFont> {
  doc.registerFontkit(fontkit);
  return doc.embedFont(textFontBytes(), { subset: true });
}

/**
 * Turns form fields into plain page content, so their values survive pages
 * being copied into another document (copied fields stop working). Values in
 * any script are drawn with the text font.
 */
async function flattenFields(doc: PDFDocument): Promise<boolean> {
  let form;
  try {
    form = doc.getForm();
  } catch {
    return false;
  }
  if (!form.getFields().length) return false;
  form.updateFieldAppearances(await embedTextFont(doc));
  form.flatten({ updateFieldAppearances: false });
  return true;
}

/* ---------- Combining files and photos ---------- */

export interface CombinePart {
  /** Index into the inputs. */
  input: number;
  pages?: string;
  /** Degrees clockwise added to the pages (or the photo). */
  rotate?: number;
}

export interface PhotoLayout {
  quality: PhotoQuality;
  pageSize: 'a4' | 'letter' | 'fit';
  marginMm: number;
}

/** One PDF of the parts in order: pages of PDFs (all or a selection, turned if asked) and photos, one per page. */
export async function combine(inputs: InputFile[], parts: CombinePart[], layout: PhotoLayout): Promise<OpResult> {
  const out = await PDFDocument.create();
  const notes: string[] = [];
  const docs = new Map<number, PDFDocument>();
  let flattened = 0;
  let photos = 0;
  let shrunk = 0;
  let turned = 0;
  // Pages of one PDF are copied in one go, so the fonts and images they share are copied once.
  const wanted = new Map<number, number[]>();
  for (const part of parts) {
    const file = inputs[part.input]!;
    if (!isPdf(file.data)) {
      if (part.pages) throw new PdfOpError(`"${file.name}" is a photo, so it has no pages to choose: leave out pages for it.`);
      continue;
    }
    let doc = docs.get(part.input);
    if (!doc) {
      doc = await loadPdf(file);
      if (await flattenFields(doc)) flattened++;
      docs.set(part.input, doc);
    }
    const indices = parsePages(part.pages, doc.getPageCount());
    wanted.set(part.input, [...(wanted.get(part.input) ?? []), ...indices]);
  }
  const pools = new Map<number, Map<number, PDFPage[]>>();
  for (const [input, indices] of wanted) {
    const unique = [...new Set(indices)];
    const copies = await out.copyPages(docs.get(input)!, unique);
    pools.set(input, new Map(unique.map((index, i) => [index, [copies[i]!]])));
  }
  for (const part of parts) {
    const file = inputs[part.input]!;
    const rotate = part.rotate === undefined ? 0 : normalizeRotation(part.rotate);
    if (!isPdf(file.data)) {
      const placed = await addPhotoPage(out, file, layout, rotate);
      photos++;
      if (placed.reencoded) shrunk++;
      if (placed.turned) turned++;
      continue;
    }
    const doc = docs.get(part.input)!;
    for (const index of parsePages(part.pages, doc.getPageCount())) {
      const pool = pools.get(part.input)!.get(index)!;
      // A page wanted twice is copied again: one page object cannot sit twice in a document.
      const page = pool.shift() ?? (await out.copyPages(doc, [index]))[0]!;
      if (rotate) page.setRotation(degrees((page.getRotation().angle + rotate) % 360));
      out.addPage(page);
      if (out.getPageCount() > MAX_PAGES) throw new PdfOpError(`The result would have more than ${MAX_PAGES} pages.`);
    }
  }
  if (flattened) notes.push(`Form fields of ${flattened} file${flattened > 1 ? 's were' : ' was'} turned into plain text, so their values stay visible in the combined PDF.`);
  if (shrunk) notes.push(`${shrunk} of ${photos} photo${photos > 1 ? 's were' : ' was'} made smaller for the page (photo_quality "original" keeps them as they are).`);
  if (turned) notes.push(`${turned} photo${turned > 1 ? 's were' : ' was'} turned upright as the phone recorded.`);
  return { outputs: [{ data: await out.save({ useObjectStreams: true }), pages: out.getPageCount() }], notes };
}

/** A page holding one photo, upright, fitted inside the margins of an A4 or Letter page turned to the photo's shape, or a page of the photo's own shape. */
async function addPhotoPage(out: PDFDocument, file: InputFile, layout: PhotoLayout, rotate: number): Promise<{ reencoded: boolean; turned: boolean }> {
  const kind = imageKind(file.data);
  if (kind !== 'jpeg' && kind !== 'png') throw kind ? unsupportedImage(kind, file.name) : new PdfOpError(`"${file.name}" is neither a PDF nor a JPEG or PNG photo.`);
  const photo = preparePhoto(file.data, layout.quality, file.name);
  const image = photo.kind === 'jpeg' ? await out.embedJpg(photo.data) : await out.embedPng(photo.data);
  const swap = swapsSides(photo.orientation);
  const w0 = swap ? photo.height : photo.width;
  const h0 = swap ? photo.width : photo.height;
  let pw: number;
  let ph: number;
  let margin = 0;
  if (layout.pageSize === 'fit') {
    const s = PAGE_SIZES.a4[1] / Math.max(w0, h0);
    pw = w0 * s;
    ph = h0 * s;
  } else {
    const [short, long] = PAGE_SIZES[layout.pageSize];
    [pw, ph] = w0 > h0 ? [long, short] : [short, long];
    margin = Math.max(0, Math.min(layout.marginMm * MM, Math.min(pw, ph) / 4));
  }
  const scale = Math.min((pw - 2 * margin) / w0, (ph - 2 * margin) / h0);
  const w = w0 * scale;
  const h = h0 * scale;
  const x = (pw - w) / 2;
  const y = (ph - h) / 2;
  const page = out.addPage([pw, ph]);
  if (photo.orientation === 1) page.drawImage(image, { x, y, width: w, height: h });
  else {
    const name = page.node.newXObject('Image', image.ref);
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...orientationMatrix(photo.orientation, x, y, w, h)), drawObject(name), popGraphicsState());
  }
  if (rotate) page.setRotation(degrees(rotate));
  return { reencoded: photo.reencoded, turned: kind === 'jpeg' && exifOrientation(file.data) !== 1 };
}

/* ---------- Pages of one PDF ---------- */

export interface PageEdit {
  keep?: string;
  remove?: string;
  rotate?: { pages?: string; degrees: number }[];
}

/**
 * Keeps, removes, reorders and turns pages. A document whose pages stay in
 * their order is changed in place (its form fields, bookmarks and properties
 * are kept); a new order is copied into a new document.
 */
export async function editPages(input: InputFile, edit: PageEdit): Promise<OpResult> {
  const doc = await loadPdf(input);
  const count = doc.getPageCount();
  const notes: string[] = [];
  let order = edit.keep ? parsePages(edit.keep, count) : Array.from({ length: count }, (_, i) => i);
  if (edit.remove) {
    const drop = new Set(parsePages(edit.remove, count));
    order = order.filter((i) => !drop.has(i));
  }
  if (!order.length) throw new PdfOpError('That would leave no page at all.');
  const turns = new Map<number, number>();
  for (const r of edit.rotate ?? []) {
    const angle = normalizeRotation(r.degrees);
    for (const i of parsePages(r.pages, count)) turns.set(i, ((turns.get(i) ?? 0) + angle) % 360);
  }
  const inOrder = order.every((v, i) => i === 0 || v > order[i - 1]!);
  let result: PDFDocument;
  if (inOrder) {
    const keep = new Set(order);
    for (let i = count - 1; i >= 0; i--) if (!keep.has(i)) doc.removePage(i);
    result = doc;
    order.forEach((original, i) => {
      const turn = turns.get(original);
      if (turn) result.getPage(i).setRotation(degrees((result.getPage(i).getRotation().angle + turn) % 360));
    });
  } else {
    if (await flattenFields(doc)) notes.push('Form fields were turned into plain text: fields do not survive pages being put in a new order.');
    result = await PDFDocument.create();
    const unique = [...new Set(order)];
    const copies = new Map((await result.copyPages(doc, unique)).map((p, i) => [unique[i]!, [p]]));
    for (const original of order) {
      const page = copies.get(original)!.shift() ?? (await result.copyPages(doc, [original]))[0]!;
      const turn = turns.get(original);
      if (turn) page.setRotation(degrees((page.getRotation().angle + turn) % 360));
      result.addPage(page);
    }
  }
  return { outputs: [{ data: await result.save({ useObjectStreams: true }), pages: result.getPageCount() }], notes };
}

/* ---------- Splitting ---------- */

/** Several PDFs from one: the given page selections, or consecutive pieces of `every` pages. */
export async function split(input: InputFile, ranges: string[] | undefined, every: number | undefined): Promise<OpResult> {
  const doc = await loadPdf(input);
  const count = doc.getPageCount();
  const pieces: number[][] = [];
  if (ranges?.length) for (const r of ranges) pieces.push(parsePages(r, count));
  else {
    const n = Math.max(1, Math.floor(every ?? 1));
    for (let start = 0; start < count; start += n) pieces.push(Array.from({ length: Math.min(n, count - start) }, (_, i) => start + i));
  }
  if (pieces.length > 100) throw new PdfOpError(`That makes ${pieces.length} files; at most 100 at a time.`);
  const notes: string[] = [];
  if (await flattenFields(doc)) notes.push('Form fields were turned into plain text so their values stay visible in each part.');
  const outputs: OutputFile[] = [];
  for (const indices of pieces) {
    const part = await PDFDocument.create();
    for (const page of await part.copyPages(doc, indices)) part.addPage(page);
    outputs.push({ data: await part.save({ useObjectStreams: true }), pages: indices.length, label: `pages ${describeRange(indices)}` });
  }
  return { outputs, notes };
}

function describeRange(indices: number[]): string {
  return indices.length === 1 ? `${indices[0]! + 1}` : indices.every((v, i) => i === 0 || v === indices[i - 1]! + 1) ? `${indices[0]! + 1}-${indices[indices.length - 1]! + 1}` : indices.map((i) => i + 1).join(',');
}

/* ---------- Compressing ---------- */

const KEEP_OUT = ['Length', 'Filter', 'DecodeParms', 'Width', 'Height', 'BitsPerComponent', 'ColorSpace'];

/**
 * A smaller copy: photos inside the PDF scaled down to the preset and stored
 * as JPEG again, objects nothing uses dropped, objects packed into compressed
 * streams. Text and drawings are untouched. When nothing gets smaller the
 * original bytes are returned.
 */
export async function compress(input: InputFile, quality: Exclude<PhotoQuality, 'original'>): Promise<OpResult> {
  const doc = await loadPdf(input);
  const preset = PHOTO_PRESETS[quality];
  let images = 0;
  let redone = 0;
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream) || obj.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue;
    images++;
    const smaller = smallerImage(obj, preset);
    if (!smaller) continue;
    const dict = PDFDict.withContext(doc.context);
    for (const [key, value] of obj.dict.entries()) if (!KEEP_OUT.includes(key.decodeText())) dict.set(key, value);
    dict.set(PDFName.of('Width'), PDFNumber.of(smaller.width));
    dict.set(PDFName.of('Height'), PDFNumber.of(smaller.height));
    dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
    dict.set(PDFName.of('ColorSpace'), smaller.colorSpace);
    dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
    doc.context.assign(ref, PDFRawStream.of(dict, smaller.data));
    redone++;
  }
  const dropped = dropUnreachable(doc);
  const data = await doc.save({ useObjectStreams: true });
  const notes: string[] = [];
  if (images) notes.push(`${redone} of ${images} image${images > 1 ? 's' : ''} made smaller.`);
  if (dropped) notes.push(`${dropped} unused object${dropped > 1 ? 's' : ''} removed.`);
  if (data.length >= input.data.length) {
    notes.push('The PDF could not be made smaller (it holds little or no photo data, or its photos are already compact): the original is returned.');
    return { outputs: [{ data: input.data, pages: doc.getPageCount() }], notes, info: { before_bytes: input.data.length, after_bytes: input.data.length } };
  }
  return { outputs: [{ data, pages: doc.getPageCount() }], notes, info: { before_bytes: input.data.length, after_bytes: data.length } };
}

function nameOf(obj: unknown): string | undefined {
  if (obj instanceof PDFName) return obj.decodeText();
  if (obj instanceof PDFArray && obj.size() === 1) return nameOf(obj.get(0));
  return undefined;
}

/** RGB or grey colour spaces a JPEG can be written in: the space itself, kept as it is. */
function colourComponents(stream: PDFRawStream): number | undefined {
  const cs = stream.dict.lookup(PDFName.of('ColorSpace'));
  const name = nameOf(cs);
  if (name === 'DeviceRGB') return 3;
  if (name === 'DeviceGray') return 1;
  if (cs instanceof PDFArray && cs.size() === 2 && nameOf(cs.get(0)) === 'ICCBased') {
    const profile = stream.dict.context.lookup(cs.get(1));
    const n = profile instanceof PDFStream ? profile.dict.lookup(PDFName.of('N')) : undefined;
    return n instanceof PDFNumber && (n.asNumber() === 3 || n.asNumber() === 1) ? n.asNumber() : undefined;
  }
  return undefined;
}

/**
 * The image as a smaller JPEG, or undefined to leave it: masks, transparency,
 * CMYK, indexed colours, 16-bit and inverted images are left alone, as are
 * images that come out less than 15% smaller.
 */
function smallerImage(stream: PDFRawStream, preset: { maxSide: number; quality: number }): { data: Uint8Array; width: number; height: number; colorSpace: PDFName } | undefined {
  const d = stream.dict;
  const num = (key: string) => {
    const v = d.lookup(PDFName.of(key));
    return v instanceof PDFNumber ? v.asNumber() : undefined;
  };
  const width = num('Width');
  const height = num('Height');
  if (!width || !height || num('BitsPerComponent') !== 8) return undefined;
  if (d.has(PDFName.of('SMask')) || d.has(PDFName.of('Mask')) || d.has(PDFName.of('Decode')) || d.lookup(PDFName.of('ImageMask'))?.toString() === 'true') return undefined;
  const components = colourComponents(stream);
  if (!components) return undefined;
  const raw = stream.getContents();
  if (raw.length < 60_000) return undefined;
  const filter = nameOf(d.lookup(PDFName.of('Filter')));
  let rgba: Uint8Array;
  try {
    if (filter === 'DCTDecode') {
      const decoded = jpeg.decode(raw, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 120, maxMemoryUsageInMB: 1024 });
      if (decoded.width !== width || decoded.height !== height) return undefined;
      rgba = decoded.data;
    } else if (filter === 'FlateDecode' && components === 3) {
      const pixels = inflateImage(stream, width, height);
      if (!pixels) return undefined;
      rgba = new Uint8Array(width * height * 4);
      for (let i = 0, j = 0; i < width * height; i++, j += 3) {
        rgba[i * 4] = pixels[j]!;
        rgba[i * 4 + 1] = pixels[j + 1]!;
        rgba[i * 4 + 2] = pixels[j + 2]!;
        rgba[i * 4 + 3] = 255;
      }
    } else return undefined;
  } catch {
    return undefined;
  }
  const scale = Math.min(1, preset.maxSide / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const pixels = scale < 1 ? resample(rgba, width, height, w, h) : rgba;
  const encoded = jpeg.encode({ data: pixels, width: w, height: h }, preset.quality).data;
  // Lossless images only change for a clear gain: a JPEG of a drawing or a screenshot looks worse.
  if (encoded.length > raw.length * (filter === 'FlateDecode' ? 0.5 : 0.85)) return undefined;
  const data = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.length);
  // jpeg-js writes colour JPEGs; a grey image is kept grey through its original colour space only when it is RGB.
  return { data, width: w, height: h, colorSpace: PDFName.of('DeviceRGB') };
}

/** The 8-bit RGB pixels of a Flate image without a predictor or with PNG predictors; undefined for anything else. */
function inflateImage(stream: PDFRawStream, width: number, height: number): Uint8Array | undefined {
  const parms = stream.dict.lookup(PDFName.of('DecodeParms'));
  const parm = (key: string) => {
    const dict = parms instanceof PDFArray ? stream.dict.context.lookup(parms.get(0)) : parms;
    const v = dict instanceof PDFDict ? dict.lookup(PDFName.of(key)) : undefined;
    return v instanceof PDFNumber ? v.asNumber() : undefined;
  };
  const predictor = parm('Predictor') ?? 1;
  const rowBytes = width * 3;
  const expected = predictor >= 10 ? (rowBytes + 1) * height : rowBytes * height;
  const data = inflateSync(stream.getContents(), { maxOutputLength: expected + 1024 });
  if (predictor === 1) return data.length >= rowBytes * height ? data : undefined;
  if (predictor < 10 || (parm('Colors') ?? 1) !== 3 || (parm('BitsPerComponent') ?? 8) !== 8 || (parm('Columns') ?? 1) !== width) return undefined;
  if (data.length < expected) return undefined;
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const type = data[y * (rowBytes + 1)]!;
    const src = y * (rowBytes + 1) + 1;
    const row = y * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= 3 ? out[row + x - 3]! : 0;
      const b = y > 0 ? out[row - rowBytes + x]! : 0;
      const c = x >= 3 && y > 0 ? out[row - rowBytes + x - 3]! : 0;
      const v = data[src + x]!;
      let p: number;
      switch (type) {
        case 0: p = 0; break;
        case 1: p = a; break;
        case 2: p = b; break;
        case 3: p = (a + b) >> 1; break;
        case 4: {
          const pa = Math.abs(b - c);
          const pb = Math.abs(a - c);
          const pc = Math.abs(a + b - 2 * c);
          p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default:
          return undefined;
      }
      out[row + x] = (v + p) & 255;
    }
  }
  return out;
}

/** Deletes objects nothing in the document refers to (left behind by earlier edits); returns how many. */
function dropUnreachable(doc: PDFDocument): number {
  const context = doc.context;
  const seen = new Set<PDFRef>();
  const stack: unknown[] = [context.trailerInfo.Root, context.trailerInfo.Info];
  while (stack.length) {
    const obj = stack.pop();
    if (obj instanceof PDFRef) {
      if (seen.has(obj)) continue;
      seen.add(obj);
      stack.push(context.lookup(obj));
    } else if (obj instanceof PDFDict) {
      for (const [, value] of obj.entries()) stack.push(value);
    } else if (obj instanceof PDFArray) {
      for (let i = 0; i < obj.size(); i++) stack.push(obj.get(i));
    } else if (obj instanceof PDFStream) {
      stack.push(obj.dict);
    }
  }
  let dropped = 0;
  for (const [ref] of context.enumerateIndirectObjects()) {
    if (!seen.has(ref)) {
      context.delete(ref);
      dropped++;
    }
  }
  return dropped;
}

/* ---------- Form fields ---------- */

export interface FieldInfo {
  name: string;
  type: 'text' | 'checkbox' | 'radio' | 'dropdown' | 'list' | 'signature' | 'button';
  /** The field's tooltip, which many official forms set to the question it answers. */
  tooltip?: string;
  value?: string | boolean | string[];
  options?: string[];
  max_length?: number;
  read_only?: true;
  /** 1-based page and the box on the displayed page (top-left origin, points), filled in by layout.ts. */
  page?: number;
  box?: [number, number, number, number];
}

export function fieldType(field: PDFField): FieldInfo['type'] {
  if (field instanceof PDFTextField) return 'text';
  if (field instanceof PDFCheckBox) return 'checkbox';
  if (field instanceof PDFRadioGroup) return 'radio';
  if (field instanceof PDFDropdown) return 'dropdown';
  if (field instanceof PDFOptionList) return 'list';
  if (field instanceof PDFSignature) return 'signature';
  return 'button';
}

/** Each field with its value, choices and where its first widget sits (page index and PDF rectangle). */
export function listFields(doc: PDFDocument): { info: FieldInfo; pageIndex?: number; rect?: { x: number; y: number; width: number; height: number } }[] {
  let fields: PDFField[];
  try {
    fields = doc.getForm().getFields();
  } catch {
    return [];
  }
  const pageIndex = new Map(doc.getPages().map((p, i) => [p.ref, i]));
  const annotPage = new Map<PDFRef | PDFDict, number>();
  doc.getPages().forEach((p, i) => {
    const annots = p.node.Annots();
    if (annots) for (let k = 0; k < annots.size(); k++) {
      const a = annots.get(k);
      if (a instanceof PDFRef) annotPage.set(a, i);
    }
  });
  return fields.map((field) => {
    const type = fieldType(field);
    const info: FieldInfo = { name: field.getName(), type };
    const tu = field.acroField.dict.lookup(PDFName.of('TU'));
    const tooltip = tu && 'decodeText' in tu ? (tu as { decodeText(): string }).decodeText().trim() : undefined;
    if (tooltip) info.tooltip = tooltip;
    if (field.isReadOnly()) info.read_only = true;
    try {
      if (field instanceof PDFTextField) {
        const text = field.getText();
        if (text) info.value = text;
        const max = field.getMaxLength();
        if (max !== undefined) info.max_length = max;
      } else if (field instanceof PDFCheckBox) info.value = field.isChecked();
      else if (field instanceof PDFRadioGroup) {
        info.options = field.getOptions();
        const v = field.getSelected();
        if (v) info.value = v;
      } else if (field instanceof PDFDropdown || field instanceof PDFOptionList) {
        info.options = field.getOptions();
        const v = field.getSelected();
        if (v.length) info.value = field instanceof PDFDropdown ? v[0]! : v;
      }
    } catch {
      // a damaged value is just not shown
    }
    const widget = field.acroField.getWidgets()[0];
    if (!widget) return { info };
    const ref = doc.context.getObjectRef(widget.dict);
    const page = widget.P();
    const index = (page && pageIndex.get(page)) ?? (ref ? annotPage.get(ref) : undefined);
    return { info, pageIndex: index, rect: widget.getRectangle() };
  });
}

const YES = /^(true|yes|oui|да|x|1|on|checked|coché|cochée)$/i;
const NO = /^(false|no|non|нет|0|off|unchecked|)$/i;

function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** The option a value names, accents and case aside. */
function pickOption(options: string[], value: string, field: string): string {
  const exact = options.find((o) => o === value);
  if (exact !== undefined) return exact;
  const folded = options.filter((o) => fold(o) === fold(value));
  if (folded.length === 1) return folded[0]!;
  throw new PdfOpError(`"${value}" is not a choice of field "${field}": ${options.map((o) => `"${o}"`).join(', ')}.`);
}

/** The field a key names: its full name, else a unique match on the name's last part or tooltip, case and accents aside. */
function findField(fields: PDFField[], key: string): PDFField {
  const exact = fields.find((f) => f.getName() === key);
  if (exact) return exact;
  const k = fold(key);
  const short = (name: string) => fold(name.replace(/\[\d+\]/g, '').split('.').pop() ?? name);
  const tooltip = (f: PDFField) => {
    const tu = f.acroField.dict.lookup(PDFName.of('TU'));
    return tu && 'decodeText' in tu ? fold((tu as { decodeText(): string }).decodeText()) : '';
  };
  for (const match of [(f: PDFField) => fold(f.getName()) === k, (f: PDFField) => short(f.getName()) === k, (f: PDFField) => tooltip(f) === k]) {
    const found = fields.filter(match);
    if (found.length === 1) return found[0]!;
    if (found.length > 1) throw new PdfOpError(`"${key}" matches several fields (${found.map((f) => f.getName()).join(', ')}): use the full name.`);
  }
  throw new PdfOpError(`This PDF has no field "${key}". Its fields (pdf_inspect lists them with their tooltips and places): ${fields.slice(0, 40).map((f) => f.getName()).join(', ')}${fields.length > 40 ? ', …' : ''}.`);
}

/** Sets form fields: text, a checkbox (true/false), a radio or dropdown choice, list choices. */
export function setFields(doc: PDFDocument, values: Record<string, string | number | boolean | string[]>): number {
  let fields: PDFField[];
  try {
    fields = doc.getForm().getFields();
  } catch {
    fields = [];
  }
  if (!fields.length) throw new PdfOpError('This PDF has no form fields: write on it with texts and checks instead (pdf_inspect shows where its text is).');
  let set = 0;
  for (const [key, raw] of Object.entries(values)) {
    const field = findField(fields, key);
    const name = field.getName();
    if (field instanceof PDFTextField) {
      const text = Array.isArray(raw) ? raw.join(', ') : String(raw);
      const max = field.getMaxLength();
      if (max !== undefined && text.length > max) throw new PdfOpError(`Field "${name}" takes at most ${max} characters; "${text}" has ${text.length}.`);
      field.setText(text);
    } else if (field instanceof PDFCheckBox) {
      const v = typeof raw === 'boolean' ? raw : String(raw).trim();
      if (v === true || (typeof v === 'string' && YES.test(v))) field.check();
      else if (v === false || (typeof v === 'string' && NO.test(v))) field.uncheck();
      else throw new PdfOpError(`Field "${name}" is a checkbox: give true or false.`);
    } else if (field instanceof PDFRadioGroup) {
      field.select(pickOption(field.getOptions(), String(raw), name));
    } else if (field instanceof PDFDropdown) {
      const options = field.getOptions();
      const v = String(Array.isArray(raw) ? raw[0] : raw);
      field.select(field.isEditable() && !options.some((o) => fold(o) === fold(v)) ? v : pickOption(options, v, name));
    } else if (field instanceof PDFOptionList) {
      const list = Array.isArray(raw) ? raw : [String(raw)];
      field.select(list.map((v) => pickOption(field.getOptions(), v, name)));
    } else {
      throw new PdfOpError(`Field "${name}" is a ${fieldType(field)} and cannot be filled with text.`);
    }
    set++;
  }
  return set;
}

/** Draws every field with the text font (any script), and optionally turns the fields into plain content. */
export async function finishFields(doc: PDFDocument, flatten: boolean): Promise<void> {
  const form = doc.getForm();
  form.updateFieldAppearances(await embedTextFont(doc));
  if (flatten) form.flatten({ updateFieldAppearances: false });
}
