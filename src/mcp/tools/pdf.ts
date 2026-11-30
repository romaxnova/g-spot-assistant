/**
 * PDF tools that work without a code sandbox (in voice mode, say): one PDF from
 * photos and PDFs, pages kept, removed, reordered or turned, a PDF split or
 * made smaller, forms inspected and filled. The work happens on this server
 * (src/mcp/pdf/, in a short-lived child process). Sources are any file source: a Drive
 * file, an email attachment, or a staged upload, which is also how files from
 * the WhatsApp and Telegram connectors arrive. Each result is staged as an
 * upload, so it can be attached to mail, saved with drive_save, sent on with
 * send_to_link or passed to the next pdf_* tool; save_to_drive saves it at once.
 *
 * Logs carry counts only: never names or content.
 */
import * as z from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { UploadError } from '../../uploads.js';
import type { InputFile, OpResult } from '../pdf/edit.js';
import type { PdfJob } from '../pdf/ops.js';
import { PdfOpError, runPdfJob } from '../pdf/run.js';
import { accountParam, defineTool, jsonResult, ToolInputError, type ToolContext } from '../registry.js';
import { driveSave } from './drive-save.js';
import { expandUploadLinks, mb, resolveFile, type FileSpec } from './file-sources.js';

/** Largest single source, and all sources of one call together. */
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 150 * 1024 * 1024;

/* ---------- Parameters ---------- */

const sourceShape = {
  drive_file_id: z.string().min(1).optional(),
  gmail_message_id: z.string().min(1).optional(),
  gmail_part_id: z.string().min(1).optional(),
  gmail_attachment_id: z.string().min(1).optional(),
  upload_id: z.string().min(1).optional(),
  from_account: z.string().min(1).optional(),
};

const SOURCE_FORMS =
  '{drive_file_id} (a Google Doc/Sheet/Slides is taken as PDF), {gmail_message_id, gmail_part_id} (an attachment), or {upload_id} (a staged file: from create_upload_link, list_uploads, whatsapp_files_to_link or telegram_files_to_link, or an earlier pdf_* result; a link_id stands for every file uploaded through that link, in upload order). Add from_account for a file of another linked account.';

const sourceParam = z.object(sourceShape).describe(`The PDF: ${SOURCE_FORMS}`);

const filenameParam = z.string().min(1).max(200).optional().describe('Name of the result (".pdf" is added). Default: the source\'s name.');

const saveParam = z
  .object({
    folder: z.string().optional().describe('As for drive_save: a folder id or URL, or a path ("Papiers/Impôts"; "" is My Drive). Missing folders are created.'),
    account: z.string().min(1).optional().describe('Account whose Drive it goes to (default: account).'),
  })
  .optional()
  .describe('Also save the result in Drive now (no drive_save call needed).');

/* ---------- Shared steps ---------- */

async function loadSources(ctx: ToolContext, account: string, specs: FileSpec[]): Promise<InputFile[]> {
  const files: InputFile[] = [];
  let total = 0;
  for (const spec of specs) {
    const blob = await resolveFile(ctx, account, spec, { maxBytes: MAX_SOURCE_BYTES, nativeDefault: 'pdf' });
    total += blob.data.length;
    if (total > MAX_TOTAL_BYTES) throw new ToolInputError(`The files add up to more than ${mb(MAX_TOTAL_BYTES)} MB: work on fewer at a time.`);
    files.push({ name: blob.filename, data: blob.data });
  }
  return files;
}

async function run(job: PdfJob, inputs: InputFile[]): Promise<OpResult> {
  try {
    return await runPdfJob(job, inputs);
  } catch (err) {
    if (err instanceof PdfOpError) throw new ToolInputError(err.message);
    throw err;
  }
}

function baseName(name: string): string {
  return name.replace(/\.(pdf|jpe?g|png|heic|webp|gif|tiff?|bmp|docx?|xlsx?|pptx?)$/i, '').trim() || 'document';
}

function pdfName(name: string): string {
  const n = name.trim().replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim() || 'document';
  return /\.pdf$/i.test(n) ? n : `${n}.pdf`;
}

interface Staged {
  upload_id: string;
  name: string;
  pages: number;
  size: string;
  label?: string;
}

/** Stages each result as an upload (24 hours), and saves them in Drive when asked. */
async function deliver(ctx: ToolContext, account: string, result: OpResult, names: string[], save: { folder?: string; account?: string } | undefined, extra: Record<string, unknown> = {}): Promise<CallToolResult> {
  const staged: Staged[] = [];
  try {
    result.outputs.forEach((out, i) => {
      const name = pdfName(names[i] ?? names[0] ?? 'document.pdf');
      if (out.data.length > ctx.uploads.limits.maxFileBytes) {
        throw new ToolInputError(
          `The result is ${mb(out.data.length)} MB, above the ${mb(ctx.uploads.limits.maxFileBytes)} MB a file can have here (and an email attachment can be): make it smaller (photo_quality "small", or pdf_compress) or split it.`,
        );
      }
      const file = ctx.uploads.put(Buffer.from(out.data.buffer, out.data.byteOffset, out.data.length), { filename: name, mimeType: 'application/pdf' });
      staged.push({ upload_id: file.id, name, pages: out.pages, size: `${mb(out.data.length)} MB`, label: out.label });
    });
  } catch (err) {
    for (const s of staged) ctx.uploads.delete(s.upload_id);
    if (err instanceof UploadError) throw new ToolInputError(err.message);
    throw err;
  }
  let drive: unknown;
  if (save) {
    const saved = await driveSave.handler({ account: save.account?.trim() || account, folder: save.folder, files: staged.map((s) => ({ upload_id: s.upload_id })) }, ctx);
    const text = saved.content?.[0]?.type === 'text' ? saved.content[0].text : '';
    try {
      drive = saved.isError ? { error: text } : JSON.parse(text);
    } catch {
      drive = { result: text };
    }
  }
  const ids = staged.map((s) => `{"upload_id": "${s.upload_id}"}`).join(', ');
  return jsonResult({
    ...(staged.length === 1 ? { file: staged[0] } : { files: staged }),
    ...extra,
    notes: result.notes.length ? result.notes : undefined,
    drive,
    next: `Use ${ids} as an email attachment (gmail_send, gmail_reply, gmail_create_draft), to save it (drive_save), to send it on WhatsApp or Telegram (send_to_link), or as the source of another pdf_* tool. Kept 24 hours.`,
  });
}

/* ---------- Tools ---------- */

const partSchema = z.object({
  ...sourceShape,
  pages: z.string().max(200).optional().describe('Pages of this PDF to take, in this order: "1-3, 5", "4,2", "last". Default all. Not for photos.'),
  rotate: z.number().int().optional().describe('Turn these pages (or this photo) clockwise: 90, 180, 270 or -90.'),
});

export const pdfCombine = defineTool({
  name: 'pdf_combine',
  title: 'Make one PDF from photos and PDFs',
  description:
    'Builds one PDF, in the order given, from photos (JPEG or PNG: one per page, turned upright as the phone recorded, on A4 pages turned to the photo\'s shape) and PDFs or chosen pages of them. Use it to make a PDF of scanned or photographed documents, merge PDFs, or take, reorder or duplicate pages. Each part is one source: ' +
    SOURCE_FORMS +
    ' The result is staged (upload_id) for attaching, drive_save or send_to_link; save_to_drive saves it at once.',
  inputSchema: {
    account: accountParam,
    parts: z.array(partSchema).min(1).max(60).describe('The parts, in order. Photos of one upload link: {"upload_id": "<link_id>"}.'),
    photo_quality: z.enum(['original', 'high', 'standard', 'small']).optional().describe('Photos: "standard" (default, about 150 dpi on A4, a few hundred KB each), "high", "small" (for mail size limits), or "original" (kept as they are).'),
    page_size: z.enum(['a4', 'letter', 'fit']).optional().describe('Page for photos: a4 (default), letter, or fit (the page takes the photo\'s shape).'),
    margin_mm: z.number().min(0).max(50).optional().describe('White margin around photos on A4/Letter pages, in mm (default 10; 0 for edge to edge).'),
    filename: filenameParam,
    save_to_drive: saveParam,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args, ctx) {
    const parts = (expandUploadLinks(ctx, args.parts as (FileSpec & { pages?: string; rotate?: number })[]) ?? []) as (FileSpec & { pages?: string; rotate?: number })[];
    if (parts.length > 100) throw new ToolInputError(`That is ${parts.length} files once the upload links are counted; at most 100 at a time.`);
    const inputs = await loadSources(
      ctx,
      args.account,
      parts.map(({ pages: _p, rotate: _r, ...spec }) => spec),
    );
    const result = await run(
      {
        op: 'combine',
        parts: parts.map((p, i) => ({ input: i, pages: p.pages, rotate: p.rotate })),
        layout: { quality: args.photo_quality ?? 'standard', pageSize: args.page_size ?? 'a4', marginMm: args.margin_mm ?? 10 },
      },
      inputs,
    );
    return deliver(ctx, args.account, result, [args.filename ?? baseName(inputs[0]!.name)], args.save_to_drive);
  },
});

export const pdfPages = defineTool({
  name: 'pdf_pages',
  title: 'Keep, remove, reorder or turn PDF pages',
  description:
    'Changes the pages of one PDF: keep only some (in the order given, so "3,1,2" reorders), remove some, and turn pages clockwise. The result is a new staged PDF (upload_id); the source is not changed.',
  inputSchema: {
    account: accountParam,
    source: sourceParam,
    keep: z.string().max(200).optional().describe('Pages to keep, in order: "1-3, 5", "2,1", "last".'),
    remove: z.string().max(200).optional().describe('Pages to remove: "2", "4-6".'),
    rotate: z
      .array(z.object({ pages: z.string().max(200).optional().describe('Pages as in the source, default all.'), degrees: z.number().int().describe('90, 180, 270 or -90, clockwise.') }))
      .max(50)
      .optional()
      .describe('Pages to turn, e.g. [{"pages": "2", "degrees": 90}].'),
    filename: filenameParam,
    save_to_drive: saveParam,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args, ctx) {
    if (!args.keep && !args.remove && !args.rotate?.length) throw new ToolInputError('Say what to change: keep, remove or rotate.');
    const inputs = await loadSources(ctx, args.account, [args.source as FileSpec]);
    const result = await run({ op: 'pages', edit: { keep: args.keep, remove: args.remove, rotate: args.rotate } }, inputs);
    return deliver(ctx, args.account, result, [args.filename ?? baseName(inputs[0]!.name)], args.save_to_drive);
  },
});

export const pdfSplit = defineTool({
  name: 'pdf_split',
  title: 'Split a PDF into several',
  description: 'Splits one PDF into several: by page ranges (["1-2", "3-5"]: one file each) or into pieces of `every` pages (every: 1 gives one file per page). Each file is staged (upload_id).',
  inputSchema: {
    account: accountParam,
    source: sourceParam,
    ranges: z.array(z.string().min(1).max(200)).min(1).max(100).optional().describe('One file per entry: "1-2", "3", "4-".'),
    every: z.number().int().min(1).max(1000).optional().describe('Pieces of this many pages (default 1).'),
    filename: z.string().min(1).max(200).optional().describe('Base name; each file gets " (pages 1-2)" added.'),
    save_to_drive: saveParam,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args, ctx) {
    if (args.ranges?.length && args.every) throw new ToolInputError('Give ranges or every, not both.');
    const inputs = await loadSources(ctx, args.account, [args.source as FileSpec]);
    const result = await run({ op: 'split', ranges: args.ranges, every: args.every }, inputs);
    const base = baseName(args.filename ?? inputs[0]!.name);
    return deliver(
      ctx,
      args.account,
      result,
      result.outputs.map((o) => `${base} (${o.label})`),
      args.save_to_drive,
    );
  },
});

export const pdfCompress = defineTool({
  name: 'pdf_compress',
  title: 'Make a PDF smaller',
  description: 'Makes a PDF smaller, mostly by scaling down and recompressing the photos and scans in it (text stays sharp), e.g. to get under the 25 MB email limit or a website\'s upload limit. The result is staged (upload_id) with the sizes before and after.',
  inputSchema: {
    account: accountParam,
    source: sourceParam,
    quality: z.enum(['high', 'standard', 'small']).optional().describe('"standard" (default, about 150 dpi on A4), "high" (200 dpi), "small" (100 dpi, smallest).'),
    filename: filenameParam,
    save_to_drive: saveParam,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args, ctx) {
    const inputs = await loadSources(ctx, args.account, [args.source as FileSpec]);
    const result = await run({ op: 'compress', quality: args.quality ?? 'standard' }, inputs);
    const before = Number(result.info?.['before_bytes'] ?? 0);
    const after = Number(result.info?.['after_bytes'] ?? 0);
    return deliver(ctx, args.account, result, [args.filename ?? baseName(inputs[0]!.name)], args.save_to_drive, {
      before: `${mb(before)} MB`,
      after: `${mb(after)} MB`,
    });
  },
});

export const pdfInspect = defineTool({
  name: 'pdf_inspect',
  title: 'See the fields and layout of a PDF form',
  description:
    'Shows what is on the pages of a PDF, to fill it with pdf_fill: its form fields (name, type, the label next to each, tooltip, value, choices, page and box), and its text lines with their positions (x, y in points from the top-left of the page as seen). A PDF without fields (a flat or scanned form) is filled by writing next to its labels.',
  inputSchema: {
    account: accountParam,
    source: sourceParam,
    pages: z.string().max(200).optional().describe('Pages to show, e.g. "1-2" (default all).'),
    max_chars: z.number().int().min(1000).max(60_000).optional().describe('Most text to show (default 12000 characters).'),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(args, ctx) {
    const inputs = await loadSources(ctx, args.account, [args.source as FileSpec]);
    const result = await run({ op: 'inspect', pages: args.pages, maxChars: args.max_chars ?? 12_000 }, inputs);
    return jsonResult({ ...result.info, notes: result.notes.length ? result.notes : undefined });
  },
});

const placementShape = {
  after: z.string().max(200).optional().describe('Write right after this label, as printed ("Nom de naissance"; accents, case and colons do not matter).'),
  before: z.string().max(200).optional().describe('Write just before this label (the box in front of "Oui").'),
  below: z.string().max(200).optional().describe('Write on the line below this label.'),
  page: z.number().int().min(1).optional().describe('Page (1 = first): picks among labels on several pages; required with x and y.'),
  occurrence: z.number().int().min(1).optional().describe('Which appearance of the label when it appears more than once (1 = first).'),
  x: z.number().optional().describe('Instead of a label: points from the left edge (pdf_inspect gives positions).'),
  y: z.number().optional().describe('With x: points from the top edge to the text baseline.'),
  size: z.number().min(4).max(40).optional().describe('Font size in points (default: the label\'s, 7-11; 10 with x and y).'),
  dx: z.number().min(-600).max(600).optional().describe('Shift right (negative: left), in points.'),
  dy: z.number().min(-600).max(600).optional().describe('Shift down (negative: up), in points.'),
};

export const pdfFill = defineTool({
  name: 'pdf_fill',
  title: 'Fill in a PDF form',
  description:
    'Fills a PDF form, such as a cerfa, and stages the filled copy (upload_id). Fillable forms: `fields` by name (pdf_inspect lists names, labels and choices; a field\'s tooltip or the last part of its name also works). Forms without fields, including official forms protected against editing: `texts` written after, before or below a printed label (or at x, y), and `checks` putting an X in front of a choice ("Oui"). Any language, accents and Cyrillic included. Call pdf_inspect first unless the labels are known; the result says where each text went, to confirm with the user.',
  inputSchema: {
    account: accountParam,
    source: sourceParam,
    fields: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
      .optional()
      .describe('Field name → value: text, true/false for a checkbox, the choice for a radio group or list.'),
    texts: z
      .array(z.object({ text: z.string().min(1).max(1000), ...placementShape, spacing: z.number().min(1).max(100).optional().describe('For one box per letter: distance between box starts, in points.') }))
      .max(100)
      .optional()
      .describe('Text to write on the page, each next to a label or at x, y.'),
    checks: z
      .array(z.object({ ...placementShape, text: z.string().min(1).max(3).optional().describe('The mark (default "X").') }))
      .max(100)
      .optional()
      .describe('Boxes to tick: usually {"before": "Oui"}.'),
    flatten: z.boolean().optional().describe('Make the fields plain text so the form can no longer be edited (default false).'),
    filename: filenameParam,
    save_to_drive: saveParam,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args, ctx) {
    const inputs = await loadSources(ctx, args.account, [args.source as FileSpec]);
    const result = await run({ op: 'fill', fill: { fields: args.fields, texts: args.texts, checks: args.checks, flatten: args.flatten } }, inputs);
    return deliver(ctx, args.account, result, [args.filename ?? baseName(inputs[0]!.name)], args.save_to_drive, { fields_set: result.info?.['fields_set'], written: result.info?.['written'] });
  },
});

export const pdfTools = [pdfCombine, pdfPages, pdfSplit, pdfCompress, pdfInspect, pdfFill];
