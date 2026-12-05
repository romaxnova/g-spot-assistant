/**
 * The PDF jobs the tools run, as plain data so they can cross into the child process
 * thread, and the dispatcher that runs one (in the child process, or directly in tests).
 */
import { combine, compress, editPages, split, type CombinePart, type InputFile, type OpResult, type PageEdit, type PhotoLayout } from './edit.js';
import { fill, inspect, type FillParams } from './layout.js';
import { PdfOpError } from './pages.js';
import { signatureImage, type SignatureShape } from './sigimage.js';

export type PdfJob =
  | { op: 'combine'; parts: CombinePart[]; layout: PhotoLayout }
  | { op: 'pages'; edit: PageEdit }
  | { op: 'split'; ranges?: string[]; every?: number }
  | { op: 'compress'; quality: 'high' | 'standard' | 'small' }
  | { op: 'inspect'; pages?: string; maxChars: number }
  | { op: 'fill'; fill: FillParams }
  | { op: 'signature_image'; shape: SignatureShape; size: number };

export async function runJob(job: PdfJob, inputs: InputFile[]): Promise<OpResult> {
  const one = () => {
    if (inputs.length !== 1) throw new PdfOpError('This operation takes one PDF.');
    return inputs[0]!;
  };
  switch (job.op) {
    case 'combine':
      return combine(inputs, job.parts, job.layout);
    case 'pages':
      return editPages(one(), job.edit);
    case 'split':
      return split(one(), job.ranges, job.every);
    case 'compress':
      return compress(one(), job.quality);
    case 'inspect':
      return inspect(one(), job.pages, job.maxChars);
    case 'fill':
      return fill(one(), job.fill);
    case 'signature_image': {
      const img = signatureImage(one().data, one().name, job.shape, job.size);
      return { outputs: [{ data: img.data, pages: 0 }], notes: [], info: { width: img.width, height: img.height } };
    }
  }
}
