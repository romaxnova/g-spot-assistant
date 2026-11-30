import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import jpeg from 'jpeg-js';
import { createTestContext, resultJson, resultText, type FakeGoogle } from '../../test-support.js';
import { runTool } from '../server.js';
import { pdfCombine, pdfCompress, pdfFill, pdfInspect, pdfPages, pdfSplit } from './pdf.js';

async function pdf(pages: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) doc.addPage([595, 842]).drawText(text, { x: 50, y: 760, size: 11, font });
  return Buffer.from(await doc.save());
}

function photo(w: number, h: number): Buffer {
  const data = new Uint8Array(w * h * 4).fill(200);
  return Buffer.from(jpeg.encode({ data, width: w, height: h }, 80).data);
}

async function pageCount(data: Buffer): Promise<number> {
  return (await PDFDocument.load(data)).getPageCount();
}

/** Drive serves one PDF, Gmail one message with a PDF attachment, and Drive uploads are recorded. */
function fakeGoogle(drivePdf: Buffer, mailPdf: Buffer, uploads: { name: string; parents: string[]; bytes: number }[]): FakeGoogle {
  return (c) => {
    const p = c.url.pathname;
    if (p === '/drive/v3/files/d1') return c.url.searchParams.get('alt') === 'media' ? { body: drivePdf } : { json: { id: 'd1', name: 'Bail.pdf', mimeType: 'application/pdf', size: String(drivePdf.length) } };
    if (p === '/gmail/v1/users/me/messages/m1') {
      return { json: { id: 'm1', payload: { mimeType: 'multipart/mixed', parts: [{ partId: '1', mimeType: 'application/pdf', filename: 'Quittance.pdf', body: { attachmentId: 'A1', size: mailPdf.length } }] } } };
    }
    if (p === '/gmail/v1/users/me/messages/m1/attachments/A1') return { json: { size: mailPdf.length, data: mailPdf.toString('base64url') } };
    if (p === '/drive/v3/files' && c.method === 'GET') return { json: { files: [] } };
    if (p === '/upload/drive/v3/files' && c.method === 'POST') {
      const meta = JSON.parse(/\r\n\r\n(\{.*?\})\r\n/s.exec(c.body ?? '')![1]!) as { name: string; parents: string[] };
      uploads.push({ name: meta.name, parents: meta.parents, bytes: (c.body ?? '').length });
      return { json: { id: `new${uploads.length}`, name: meta.name, mimeType: 'application/pdf', webViewLink: 'https://drive.google.com/file/d/x/view', size: '1' } };
    }
    return undefined;
  };
}

test('pdf_combine: photos of an upload link, a Drive file and an attachment in one PDF, staged and saved to Drive', async () => {
  const uploads: { name: string; parents: string[]; bytes: number }[] = [];
  const ctx = createTestContext({ google: fakeGoogle(await pdf(['Bail p1', 'Bail p2', 'Bail p3']), await pdf(['Quittance']), uploads) });
  const link = ctx.uploads.createLink();
  ctx.uploads.consumeLinkFiles(link.token, [
    { data: photo(300, 400), filename: 'IMG_0001.jpg', mimeType: 'image/jpeg' },
    { data: photo(400, 300), filename: 'IMG_0002.jpg', mimeType: 'image/jpeg' },
  ]);
  const out = resultJson<{ file: { upload_id: string; name: string; pages: number }; drive: { files?: { saved?: boolean; name?: string }[] }; next: string }>(
    await runTool(
      pdfCombine,
      {
        account: 'me',
        parts: [{ upload_id: link.linkId }, { drive_file_id: 'd1', pages: '3,1' }, { gmail_message_id: 'm1', gmail_part_id: '1' }],
        filename: 'Dossier location',
        save_to_drive: { folder: 'root' },
      },
      ctx,
    ),
  );
  assert.equal(out.file.name, 'Dossier location.pdf');
  assert.equal(out.file.pages, 5);
  const staged = ctx.uploads.get(out.file.upload_id)!;
  assert.equal(staged.mimeType, 'application/pdf');
  assert.equal(await pageCount(staged.data), 5);
  assert.deepEqual(uploads.map((u) => [u.name, u.parents]), [['Dossier location.pdf', ['root']]]);
  assert.match(JSON.stringify(out.drive), /"saved":true/);
  assert.match(out.next, /send_to_link/);
});

test('pdf_pages, pdf_split and pdf_compress work on staged files', async () => {
  const ctx = createTestContext();
  const doc = ctx.uploads.put(await pdf(['1', '2', '3', '4']), { filename: 'scan.pdf', mimeType: 'application/pdf' });
  const pages = resultJson<{ file: { upload_id: string; pages: number; name: string } }>(await runTool(pdfPages, { account: 'me', source: { upload_id: doc.id }, remove: '2', rotate: [{ pages: '1', degrees: 90 }] }, ctx));
  assert.equal(pages.file.pages, 3);
  assert.equal(pages.file.name, 'scan.pdf');
  const parts = resultJson<{ files: { name: string; pages: number; upload_id: string }[] }>(await runTool(pdfSplit, { account: 'me', source: { upload_id: pages.file.upload_id }, ranges: ['1', '2-3'] }, ctx));
  assert.deepEqual(parts.files.map((f) => [f.name, f.pages]), [['scan (pages 1).pdf', 1], ['scan (pages 2-3).pdf', 2]]);
  const small = resultJson<{ before: string; after: string; notes: string[] }>(await runTool(pdfCompress, { account: 'me', source: { upload_id: doc.id } }, ctx));
  assert.equal(small.before, small.after);
  assert.match(small.notes.join(' '), /could not be made smaller/);
  const nothing = await runTool(pdfPages, { account: 'me', source: { upload_id: doc.id } }, ctx);
  assert.equal(nothing.isError, true);
  assert.match(resultText(nothing), /keep, remove or rotate/);
});

test('pdf_inspect and pdf_fill: a flat form filled next to its labels', async () => {
  const ctx = createTestContext();
  const form = ctx.uploads.put(await pdf(['Nom de naissance :']), { filename: 'cerfa_12345.pdf', mimeType: 'application/pdf' });
  const seen = resultJson<{ pages: number; text: { lines: [number, number, number, string][] }[]; fields_note: string }>(await runTool(pdfInspect, { account: 'me', source: { upload_id: form.id } }, ctx));
  assert.equal(seen.pages, 1);
  assert.deepEqual(seen.text[0]!.lines[0], [50, 82, 11, 'Nom de naissance :']);
  assert.match(seen.fields_note, /No form fields/);
  const filled = resultJson<{ file: { upload_id: string; name: string }; written: { what: string; page: number; x: number; y: number }[] }>(
    await runTool(pdfFill, { account: 'me', source: { upload_id: form.id }, texts: [{ after: 'nom de naissance', text: 'Dupont' }] }, ctx),
  );
  assert.equal(filled.file.name, 'cerfa_12345.pdf');
  assert.equal(filled.written[0]!.y, 82);
  assert.ok(filled.written[0]!.x > 140);
  const missing = await runTool(pdfFill, { account: 'me', source: { upload_id: form.id }, texts: [{ after: 'Prénom', text: 'x' }] }, ctx);
  assert.equal(missing.isError, true);
  assert.match(resultText(missing), /"Prénom" was not found/);
});

test('pdf tools explain what they cannot take', async () => {
  const ctx = createTestContext();
  const heic = ctx.uploads.put(Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1'), { filename: 'IMG_9.HEIC' });
  const r = await runTool(pdfCombine, { account: 'me', parts: [{ upload_id: heic.id }] }, ctx);
  assert.equal(r.isError, true);
  assert.match(resultText(r), /iPhone HEIC photo/);
  const none = await runTool(pdfCombine, { account: 'me', parts: [{ upload_id: 'up_missing' }] }, ctx);
  assert.equal(none.isError, true);
  assert.match(resultText(none), /No staged file/);
});
