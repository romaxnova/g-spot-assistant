/**
 * Page selections as people say them: "1-3, 5, 8-" or "last", 1-based, in the
 * order given (so "3,1,2" reorders). Pure functions, shared by every PDF tool.
 */

export class PdfOpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfOpError';
  }
}

/**
 * Zero-based page indices of a selection, in the order written. "-" ranges may
 * run backwards ("5-1"); "8-" runs to the end; "last" and "end" mean the last
 * page. Duplicates are kept (a page can be wanted twice).
 */
export function parsePages(spec: string | undefined, count: number): number[] {
  if (count < 1) throw new PdfOpError('This PDF has no pages.');
  const all = Array.from({ length: count }, (_, i) => i);
  if (spec === undefined || !spec.trim() || /^(all|toutes?|все)$/i.test(spec.trim())) return all;
  const out: number[] = [];
  const page = (word: string, part: string): number => {
    const w = word.trim().toLowerCase();
    if (w === 'last' || w === 'end' || w === 'fin' || w === 'dernière' || w === 'derniere') return count;
    if (!/^\d+$/.test(w)) throw new PdfOpError(`"${part}" is not a page or range: write pages like "1-3, 5, 8-" (1 is the first page; "last" is page ${count}).`);
    const n = Number(w);
    if (n < 1 || n > count) throw new PdfOpError(`Page ${n} does not exist: this PDF has ${count} page${count === 1 ? '' : 's'}.`);
    return n;
  };
  for (const raw of spec.split(/[,;]/)) {
    const part = raw.trim();
    if (!part) continue;
    const range = /^([^-]*)-([^-]*)$/.exec(part);
    if (!range) {
      out.push(page(part, part) - 1);
      continue;
    }
    const from = range[1]!.trim() ? page(range[1]!, part) : 1;
    const to = range[2]!.trim() ? page(range[2]!, part) : count;
    const step = from <= to ? 1 : -1;
    for (let n = from; n !== to + step; n += step) out.push(n - 1);
  }
  if (!out.length) throw new PdfOpError(`No pages in "${spec}".`);
  return out;
}

/** "1-3, 5" for zero-based indices: what a result reports back. */
export function describePages(indices: readonly number[]): string {
  const parts: string[] = [];
  let i = 0;
  while (i < indices.length) {
    let j = i;
    while (j + 1 < indices.length && indices[j + 1] === indices[j]! + 1) j++;
    parts.push(j > i ? `${indices[i]! + 1}-${indices[j]! + 1}` : `${indices[i]! + 1}`);
    i = j + 1;
  }
  return parts.join(', ');
}

/** A rotation in degrees, clockwise as people say it ("90", "-90", "180", "270"), as 0/90/180/270. */
export function normalizeRotation(degrees: number): 0 | 90 | 180 | 270 {
  if (!Number.isInteger(degrees) || degrees % 90 !== 0) throw new PdfOpError(`A rotation is a multiple of 90 degrees, not ${degrees}.`);
  return (((degrees % 360) + 360) % 360) as 0 | 90 | 180 | 270;
}
