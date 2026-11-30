import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, PDFNumber, PDFRawStream, StandardFonts, degrees } from '@cantoo/pdf-lib';
import jpeg from 'jpeg-js';
import { loadPdfJs } from '../extract/pdf-text.js';
import { combine, compress, editPages, split } from './edit.js';
import { exifOrientation, imageKind, orient, orientationMatrix, preparePhoto } from './images.js';
import { fill, findLabel, inspect, readPages, toPdf, toShown, type Geometry } from './layout.js';
import { describePages, parsePages, PdfOpError } from './pages.js';
import { runPdfJob } from './run.js';

/* ---------- Fixtures ---------- */

/** A PDF whose pages each say their name (e.g. "A1", "A2"), Helvetica 24 pt at (72, 700). */
async function textPdf(names: string[], opts: { rotate?: number } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const n of names) {
    const page = doc.addPage([595, 842]);
    page.drawText(n, { x: 72, y: 700, size: 24, font });
    if (opts.rotate) page.setRotation(degrees(opts.rotate));
  }
  return doc.save();
}

async function pageTexts(data: Uint8Array): Promise<{ text: string; rotate: number; width: number; height: number }[]> {
  const pdfjs = await loadPdfJs();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(data), verbosity: 0, password: '' }).promise;
  const out = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const items = (await page.getTextContent()).items as { str?: string }[];
    out.push({ text: items.map((it) => it.str ?? '').join('').trim(), rotate: page.rotate, width: Math.round(page.view[2]! - page.view[0]!), height: Math.round(page.view[3]! - page.view[1]!) });
  }
  await doc.cleanup();
  return out;
}

/** A JPEG of w×h pixels in four coloured quarters, optionally with an EXIF orientation. */
function photo(w: number, h: number, orientation?: number, quality = 90): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const q = (x < w / 2 ? 0 : 1) + (y < h / 2 ? 0 : 2);
      data[i] = [220, 30, 30, 230][q]!;
      data[i + 1] = [30, 200, 30, 230][q]!;
      data[i + 2] = [30, 30, 220, 30][q]!;
      // Noise, so the JPEG is photo-sized rather than a few kilobytes of flat colour.
      data[i] = Math.min(255, data[i]! + ((x * 7919 + y * 104729) % 23));
      data[i + 3] = 255;
    }
  const bytes = new Uint8Array(jpeg.encode({ data, width: w, height: h }, quality).data);
  if (!orientation) return bytes;
  const app1 = Buffer.from([
    0xff, 0xe1, 0x00, 0x22, ...Buffer.from('Exif\0\0', 'latin1'), 0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ]);
  return Buffer.concat([bytes.subarray(0, 2), app1, bytes.subarray(2)]);
}

/** Widths and heights of the images a PDF holds. */
async function imageSizes(data: Uint8Array): Promise<[number, number][]> {
  const doc = await PDFDocument.load(data);
  const out: [number, number][] = [];
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')) {
      out.push([(obj.dict.get(PDFName.of('Width')) as PDFNumber).asNumber(), (obj.dict.get(PDFName.of('Height')) as PDFNumber).asNumber()]);
    }
  }
  return out;
}

const LAYOUT = { quality: 'standard' as const, pageSize: 'a4' as const, marginMm: 10 };

/* ---------- Pages ---------- */

test('page selections are read as people write them, in their order', () => {
  assert.deepEqual(parsePages('1-3, 5, 8-', 10), [0, 1, 2, 4, 7, 8, 9]);
  assert.deepEqual(parsePages('3,1,2', 3), [2, 0, 1]);
  assert.deepEqual(parsePages('last', 4), [3]);
  assert.deepEqual(parsePages('5-3', 6), [4, 3, 2]);
  assert.deepEqual(parsePages(undefined, 2), [0, 1]);
  assert.deepEqual(parsePages('-2', 5), [0, 1]);
  assert.throws(() => parsePages('11', 10), /does not exist: this PDF has 10 pages/);
  assert.throws(() => parsePages('abc', 10), /not a page or range/);
  assert.equal(describePages([0, 1, 2, 4, 7, 8]), '1-3, 5, 8-9');
});

/* ---------- Photos ---------- */

test('image kinds, EXIF orientation and the pixel turns a phone asks for', () => {
  assert.equal(imageKind(photo(8, 8)), 'jpeg');
  assert.equal(imageKind(Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1')), 'heic');
  assert.equal(exifOrientation(photo(8, 8)), 1);
  assert.equal(exifOrientation(photo(8, 8, 6)), 6);
  // A 3×2 image whose pixels are numbered 0-5 in reading order (red channel).
  const px = new Uint8Array(24);
  for (let i = 0; i < 6; i++) px[i * 4] = i;
  const red = (o: number) => {
    const r = orient(px, 3, 2, o);
    return { w: r.width, h: r.height, order: Array.from({ length: 6 }, (_, i) => r.data[i * 4]) };
  };
  assert.deepEqual(red(1), { w: 3, h: 2, order: [0, 1, 2, 3, 4, 5] });
  assert.deepEqual(red(3), { w: 3, h: 2, order: [5, 4, 3, 2, 1, 0] });
  // 6: turned a quarter clockwise, the bottom-left pixel comes to the top-left.
  assert.deepEqual(red(6), { w: 2, h: 3, order: [3, 0, 4, 1, 5, 2] });
  // 8: a quarter counter-clockwise, the top-right pixel comes to the top-left.
  assert.deepEqual(red(8), { w: 2, h: 3, order: [2, 5, 1, 4, 0, 3] });
  assert.deepEqual(red(2), { w: 3, h: 2, order: [2, 1, 0, 5, 4, 3] });
  assert.deepEqual(red(5), { w: 2, h: 3, order: [0, 3, 1, 4, 2, 5] });
  // The drawing matrix for 6 puts the stored top-left corner (0,1) at the shown top-right.
  const [a, b, c, d, e, f] = orientationMatrix(6, 10, 20, 300, 400);
  assert.deepEqual([a * 0 + c * 1 + e, b * 0 + d * 1 + f], [310, 420]);
});

test('large photos are made smaller and upright; small ones keep their bytes and their orientation', () => {
  const big = preparePhoto(photo(3000, 2000, 6), 'standard', 'big.jpg');
  assert.equal(big.reencoded, true);
  assert.equal(big.orientation, 1);
  assert.deepEqual([big.width, big.height], [1200, 1800]);
  const small = preparePhoto(photo(300, 200, 6), 'standard', 'small.jpg');
  assert.equal(small.reencoded, false);
  assert.equal(small.orientation, 6);
  const original = preparePhoto(photo(3000, 2000, 6), 'original', 'big.jpg');
  assert.equal(original.reencoded, false);
  assert.throws(() => preparePhoto(Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1'), 'standard', 'IMG_1.HEIC'), /HEIC photo/);
});

/* ---------- Combining ---------- */

test('combine: chosen pages of PDFs and photos, in order, turned as asked', async () => {
  const a = { name: 'a.pdf', data: await textPdf(['A1', 'A2']) };
  const b = { name: 'b.pdf', data: await textPdf(['B1', 'B2', 'B3']) };
  const portrait = { name: 'IMG_1.jpg', data: photo(400, 300, 6) };
  const landscape = { name: 'scan.jpg', data: photo(3000, 2000) };
  const r = await combine([a, b, portrait, landscape], [{ input: 0, pages: '2' }, { input: 2 }, { input: 1, pages: '3,1', rotate: 90 }, { input: 3 }, { input: 0, pages: '2' }], LAYOUT);
  const pages = await pageTexts(r.outputs[0]!.data);
  assert.equal(r.outputs[0]!.pages, 6);
  assert.deepEqual(pages.map((p) => p.text), ['A2', '', 'B3', 'B1', '', 'A2']);
  assert.deepEqual(pages.map((p) => p.rotate), [0, 0, 90, 90, 0, 0]);
  // The sideways phone photo is upright on a portrait page; the wide scan gets a landscape page.
  assert.deepEqual([pages[1]!.width, pages[1]!.height], [595, 842]);
  assert.deepEqual([pages[3 + 1]!.width, pages[3 + 1]!.height], [842, 595]);
  assert.deepEqual((await imageSizes(r.outputs[0]!.data)).sort((x, y) => x[0] - y[0]), [[400, 300], [1800, 1200]]);
  assert.match(r.notes.join(' '), /1 of 2 photos were made smaller/);
  assert.match(r.notes.join(' '), /turned upright/);
});

test('combine refuses what a page cannot take, with a message for the user', async () => {
  await assert.rejects(combine([{ name: 'IMG_2.HEIC', data: Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1') }], [{ input: 0 }], LAYOUT), /iPhone HEIC photo.*Most Compatible/);
  await assert.rejects(combine([{ name: 'a.jpg', data: photo(10, 10) }], [{ input: 0, pages: '1' }], LAYOUT), /photo, so it has no pages/);
  await assert.rejects(combine([{ name: 'notes.txt', data: Buffer.from('hello') }], [{ input: 0 }], LAYOUT), /neither a PDF nor a JPEG or PNG/);
  const locked = await PDFDocument.create();
  locked.addPage();
  locked.encrypt({ userPassword: 'secret', ownerPassword: 'owner' });
  await assert.rejects(combine([{ name: 'locked.pdf', data: await locked.save() }], [{ input: 0 }], LAYOUT), PdfOpError);
});

/* ---------- Pages of one PDF ---------- */

test('pages: removing and turning keeps the document; a new order copies it', async () => {
  const doc = { name: 'd.pdf', data: await textPdf(['P1', 'P2', 'P3', 'P4']) };
  const kept = await editPages(doc, { keep: '1-3', remove: '2', rotate: [{ pages: '3', degrees: 90 }, { pages: '1', degrees: -90 }] });
  assert.deepEqual((await pageTexts(kept.outputs[0]!.data)).map((p) => [p.text, p.rotate]), [['P1', 270], ['P3', 90]]);
  const reordered = await editPages(doc, { keep: '4,1,1' });
  assert.deepEqual((await pageTexts(reordered.outputs[0]!.data)).map((p) => p.text), ['P4', 'P1', 'P1']);
  await assert.rejects(editPages(doc, { remove: '1-4' }), /no page at all/);
  await assert.rejects(editPages(doc, { rotate: [{ pages: '1', degrees: 45 }] }), /multiple of 90/);
});

test('split: by ranges or every n pages', async () => {
  const doc = { name: 'd.pdf', data: await textPdf(['1', '2', '3', '4', '5']) };
  const byRange = await split(doc, ['1-2', '3-5'], undefined);
  assert.deepEqual(byRange.outputs.map((o) => [o.pages, o.label]), [[2, 'pages 1-2'], [3, 'pages 3-5']]);
  assert.deepEqual((await pageTexts(byRange.outputs[1]!.data)).map((p) => p.text), ['3', '4', '5']);
  const every = await split(doc, undefined, 2);
  assert.deepEqual(every.outputs.map((o) => o.label), ['pages 1-2', 'pages 3-4', 'pages 5']);
});

/* ---------- Compressing ---------- */

test('compress: embedded photos get smaller, text-only PDFs come back as they were', async () => {
  const doc = await PDFDocument.create();
  const image = await doc.embedJpg(photo(3000, 2000, undefined, 95));
  doc.addPage([842, 595]).drawImage(image, { x: 0, y: 0, width: 842, height: 595 });
  const heavy = await doc.save();
  const r = await compress({ name: 'scan.pdf', data: heavy }, 'standard');
  assert.ok(r.outputs[0]!.data.length < heavy.length / 2, `${r.outputs[0]!.data.length} < ${heavy.length / 2}`);
  assert.deepEqual(await imageSizes(r.outputs[0]!.data), [[1800, 1200]]);
  const text = await textPdf(['Hello']);
  const same = await compress({ name: 't.pdf', data: text }, 'small');
  assert.equal(same.outputs[0]!.data, text);
  assert.match(same.notes.join(' '), /could not be made smaller/);
});

/* ---------- Forms ---------- */

/** A cerfa-like form: labels, a text field with a tooltip, a checkbox, a dropdown, a radio group; protected by an owner password only. */
async function formPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Nom de naissance :', { x: 50, y: 760, size: 11, font });
  page.drawText('Pays :', { x: 50, y: 650, size: 11, font });
  const form = doc.getForm();
  const name = form.createTextField('topmostSubform[0].Page1[0].Champ1[0]');
  name.addToPage(page, { x: 160, y: 755, width: 200, height: 18 });
  name.acroField.dict.set(PDFName.of('TU'), doc.context.obj('Votre nom de naissance') as never);
  form.createCheckBox('oui').addToPage(page, { x: 50, y: 698, width: 12, height: 12 });
  const pays = form.createDropdown('pays');
  pays.addOptions(['France', 'Portugal']);
  pays.addToPage(page, { x: 160, y: 645, width: 120, height: 18 });
  const sexe = form.createRadioGroup('sexe');
  sexe.addOptionToPage('M', page, { x: 50, y: 600, width: 12, height: 12 });
  sexe.addOptionToPage('F', page, { x: 80, y: 600, width: 12, height: 12 });
  doc.encrypt({ ownerPassword: 'owner-only', userPassword: '', permissions: { modifying: false }, algorithm: 'AES-128' });
  return doc.save();
}

test('fill: fields of a protected form by name, short name or tooltip, in any script', async () => {
  const form = { name: 'cerfa.pdf', data: await formPdf() };
  const r = await fill(form, { fields: { 'Votre nom de naissance': 'Иванова Élodie', oui: true, pays: 'portugal', sexe: 'F' } });
  const doc = await PDFDocument.load(r.outputs[0]!.data);
  const f = doc.getForm();
  assert.equal(f.getTextField('topmostSubform[0].Page1[0].Champ1[0]').getText(), 'Иванова Élodie');
  assert.equal(f.getCheckBox('oui').isChecked(), true);
  assert.deepEqual(f.getDropdown('pays').getSelected(), ['Portugal']);
  assert.equal(f.getRadioGroup('sexe').getSelected(), 'F');
  assert.equal(r.info?.['fields_set'], 4);
  const flat = await fill(form, { fields: { Champ1: 'Dupont' }, flatten: true });
  assert.match((await pageTexts(flat.outputs[0]!.data))[0]!.text, /Dupont/);
  await assert.rejects(fill(form, { fields: { pays: 'Espagne' } }), /"Espagne" is not a choice of field "pays": "France", "Portugal"/);
  await assert.rejects(fill(form, { fields: { prenom: 'x' } }), /no field "prenom"/);
});

test('inspect: fields with the label next to them, and the text with positions as seen', async () => {
  const r = await inspect({ name: 'cerfa.pdf', data: await formPdf() }, undefined, 10_000);
  const info = r.info as { pages: number; fields: { name: string; type: string; tooltip?: string; label?: string; page?: number; box?: number[]; options?: string[] }[]; text: { page: number; size: number[]; lines: [number, number, number, string][] }[] };
  assert.equal(info.pages, 1);
  const name = info.fields.find((f) => f.type === 'text')!;
  assert.equal(name.tooltip, 'Votre nom de naissance');
  assert.equal(name.label, 'Nom de naissance :');
  // pdf-lib draws a 1-point border around the box it was given.
  assert.ok(name.box!.every((v, i) => Math.abs(v - [160, 842 - 773, 200, 18][i]!) <= 1), `box ${name.box!.join(',')}`);
  assert.deepEqual(info.fields.find((f) => f.name === 'pays')!.options, ['France', 'Portugal']);
  assert.deepEqual(info.text[0]!.size, [595, 842]);
  assert.deepEqual(info.text[0]!.lines[0], [50, 82, 11, 'Nom de naissance :']);
});

/** A flat form (no fields), two pages, with labels to write next to. */
async function flatForm(rotate = 0): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([595, 842]);
  p1.drawText('Nom de naissance : ..............................', { x: 50, y: 760, size: 11, font });
  p1.drawText('Oui', { x: 70, y: 700, size: 11, font });
  p1.drawText('Non', { x: 150, y: 700, size: 11, font });
  p1.drawText('Date :', { x: 50, y: 300, size: 11, font });
  const p2 = doc.addPage([595, 842]);
  p2.drawText('Date :', { x: 300, y: 100, size: 11, font });
  if (rotate) p2.setRotation(degrees(rotate));
  return doc.save();
}

test('fill: text after labels, an X before a box label, text at a position; ambiguous labels are named', async () => {
  const data = await flatForm();
  const r = await fill({ name: 'f.pdf', data }, {
    texts: [
      { after: 'nom de naissance', text: 'Dupont-Иванова' },
      { after: 'Date', page: 2, text: '01/12/2026' },
      { page: 1, x: 100, y: 200, text: 'Fait à Paris' },
      { below: 'Oui', text: 'détail', size: 9 },
    ],
    checks: [{ before: 'oui' }],
  });
  const written = r.info?.['written'] as { what: string; page: number; x: number; y: number }[];
  const nom = written[0]!;
  assert.equal(nom.page, 1);
  // On a dot leader the text sits 0.2 × 11 pt above the dots.
  assert.equal(nom.y, 842 - 760 - 2);
  assert.ok(nom.x > 140 && nom.x < 160, `after "Nom de naissance :" (x=${nom.x})`);
  // "Date :" is 29 points wide at 11 pt; the text starts a small gap after it.
  assert.equal(written[1]!.y, 842 - 100);
  assert.ok(written[1]!.x >= 331 && written[1]!.x <= 336, `after "Date :" (x=${written[1]!.x})`);
  assert.deepEqual(written[2], { what: 'Fait à Paris', page: 1, x: 100, y: 200 });
  assert.equal(written[3]!.x, 70);
  assert.ok(written[3]!.y > 142 + 10);
  const mark = written[4]!;
  assert.equal(mark.what, 'X');
  assert.ok(mark.x < 70 && mark.x > 55, `before "Oui" (x=${mark.x})`);
  const text = await pageTexts(r.outputs[0]!.data);
  assert.match(text[0]!.text, /Dupont-Иванова/);
  assert.match(text[0]!.text, /Fait à Paris/);
  assert.match(text[1]!.text, /01\/12\/2026/);
  await assert.rejects(fill({ name: 'f.pdf', data }, { texts: [{ after: 'Date', text: 'x' }] }), /appears 2 times; say which with occurrence \(or page\): 1: page 1, "Date :"; 2: page 2, "Date :"/);
  await assert.rejects(fill({ name: 'f.pdf', data }, { texts: [{ after: 'Prénom', text: 'x' }] }), /"Prénom" was not found/);
  await assert.rejects(fill({ name: 'f.pdf', data }, { texts: [{ after: 'Date', occurrence: 1, text: '🙂' }] }), /cannot draw "🙂"/);
});

test('positions as seen convert both ways on turned pages, and labels are found on them', async () => {
  for (const rotate of [0, 90, 180, 270] as const) {
    const g: Geometry = { view: [0, 0, 595, 842], rotate };
    const [px, py] = toPdf(g, 100, 200);
    assert.deepEqual(toShown(g, px, py), [100, 200]);
  }
  const data = await flatForm(90);
  const pages = await readPages(data, [0, 1]);
  assert.equal(pages[1]!.geometry.rotate, 90);
  assert.equal(findLabel(pages, 'DATE').length, 2);
  const r = await fill({ name: 'f.pdf', data }, { texts: [{ page: 2, x: 50, y: 60, text: 'Vu' }] });
  const written = r.info?.['written'] as { x: number; y: number }[];
  assert.deepEqual(written[0], { what: 'Vu', page: 2, x: 50, y: 60 });
});

/* ---------- Worker ---------- */

test('jobs run in a child process and come back intact', async () => {
  const a = await textPdf(['W1', 'W2']);
  const r = await runPdfJob({ op: 'combine', parts: [{ input: 0, pages: '2' }, { input: 1 }], layout: LAYOUT }, [
    { name: 'a.pdf', data: a },
    { name: 'p.jpg', data: photo(200, 100) },
  ]);
  assert.equal(r.outputs[0]!.pages, 2);
  assert.deepEqual((await pageTexts(r.outputs[0]!.data)).map((p) => p.text), ['W2', '']);
  await assert.rejects(runPdfJob({ op: 'pages', edit: { keep: '9' } }, [{ name: 'a.pdf', data: a }]), (err: Error) => err instanceof PdfOpError && /Page 9 does not exist/.test(err.message));
});
