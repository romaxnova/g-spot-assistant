/**
 * One answer to a website form: checked against the form's declared fields,
 * written as one row under the tab's header, and (if asked) announced by an
 * email the account sends itself. Nothing is kept here.
 *
 * Values are stored as plain text (RAW), and an answer that starts like a
 * formula gets a leading apostrophe, so neither Sheets nor a CSV export opened
 * in a spreadsheet program can run what a visitor typed.
 */
import { GoogleApiError } from '../google/client.js';
import type { ToolContext } from '../mcp/registry.js';
import { fromHeader, gmailIdentity } from '../mcp/tools/gmail-identity.js';
import { buildMimeMessage } from '../mcp/tools/gmail-mime.js';
import { sendRaw } from '../mcp/tools/gmail.js';
import { quoteTab } from '../mcp/tools/sheets-a1.js';
import type { FormConfig, FormEndpoint, FormField } from './store.js';

/** The hidden field robots fill in and people never see. */
export const HONEYPOT = '_gotcha';

const MAX_CHARS: Record<FormField['type'], number> = { text: 300, long_text: 5000, email: 254, phone: 40, date: 40, number: 40, choice: 500 };

export class FormInputError extends Error {
  constructor(readonly fields: string[], message: string) {
    super(message);
  }
}

/** Text a visitor typed, made safe to store: control characters out, and no formula. */
export function cellText(value: string): string {
  const clean = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  return /^[=+\-@\t]/.test(clean) ? `'${clean}` : clean;
}

/** The row's values by field name, or FormInputError naming the fields that are missing or wrong. */
export function checkAnswers(fields: FormField[], raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const wrong: string[] = [];
  const notes: string[] = [];
  for (const f of fields) {
    const given = raw[f.name];
    const values = (Array.isArray(given) ? given : given === undefined || given === null ? [] : [given]).map((v) => String(v).trim()).filter(Boolean);
    let value = f.type === 'long_text' ? values.join('\n') : values.join(', ').replace(/\s+/g, ' ');
    if (!value) {
      if (f.required) {
        wrong.push(f.name);
        notes.push(`${f.label} is required`);
      }
      continue;
    }
    if (value.length > MAX_CHARS[f.type]) {
      wrong.push(f.name);
      notes.push(`${f.label} is too long`);
      continue;
    }
    if (f.type === 'email' && !/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[A-Za-z]{2,}$/.test(value)) {
      wrong.push(f.name);
      notes.push(`${f.label} is not an email address`);
      continue;
    }
    if (f.type === 'phone') {
      value = value.replace(/[^\d+().\s-]/g, '').trim();
      if (value.replace(/\D/g, '').length < 6) {
        wrong.push(f.name);
        notes.push(`${f.label} is not a phone number`);
        continue;
      }
    }
    if (f.type === 'number' && !/^-?\d+(?:[.,]\d+)?$/.test(value)) {
      wrong.push(f.name);
      notes.push(`${f.label} is not a number`);
      continue;
    }
    if (f.type === 'choice' && f.options?.length) {
      const allowed = new Map(f.options.map((o) => [o.toLowerCase(), o]));
      const picked = values.map((v) => allowed.get(v.toLowerCase()));
      if (picked.some((p) => p === undefined)) {
        wrong.push(f.name);
        notes.push(`${f.label}: not one of the choices`);
        continue;
      }
      value = picked.join(', ');
    }
    // A cleaned phone number ("+33 6 12 34 56 78") holds no formula: it keeps its leading +.
    out[f.name] = f.type === 'phone' ? value : cellText(value);
  }
  if (wrong.length) throw new FormInputError(wrong, `${notes.join('; ')}.`);
  return out;
}

/** Date and time of arrival in the server's timezone, as a sheet reads it well: "2026-12-05 14:03". */
function stamp(timeZone: string, now = new Date()): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((x) => [x.type, x.value]));
  return `${p['year']}-${p['month']}-${p['day']} ${p['hour']}:${p['minute']}`;
}

const sheetPath = (id: string, range: string, suffix = '') => `/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}${suffix}`;

/**
 * The tab's header, made to hold the form's columns: the tab is added when missing, an empty header is written,
 * and columns the header lacks are added at its end. Returns the header as it now is.
 */
export async function prepareSheet(ctx: ToolContext, account: string, c: FormConfig): Promise<string[]> {
  const wanted = [c.dateColumn, ...c.fields.map((f) => f.label)];
  let header: string[];
  try {
    const got = await ctx.google.request<{ values?: unknown[][] }>(account, 'sheets', { url: sheetPath(c.spreadsheetId, `${quoteTab(c.sheet)}!1:1`) });
    header = (got.values?.[0] ?? []).map((v) => String(v ?? '').trim());
  } catch (err) {
    if (!(err instanceof GoogleApiError && err.status === 400 && /unable to parse range/i.test(err.message))) throw err;
    await ctx.google.request(account, 'sheets', {
      method: 'POST',
      url: `/spreadsheets/${encodeURIComponent(c.spreadsheetId)}:batchUpdate`,
      body: { requests: [{ addSheet: { properties: { title: c.sheet, gridProperties: { frozenRowCount: 1 } } } }] },
    });
    header = [];
  }
  const known = new Set(header.map((h) => h.toLowerCase()));
  const missing = wanted.filter((w) => !known.has(w.toLowerCase()));
  if (missing.length) {
    const next = [...header, ...missing];
    await ctx.google.request(account, 'sheets', {
      method: 'PUT',
      url: sheetPath(c.spreadsheetId, `${quoteTab(c.sheet)}!1:1`),
      query: { valueInputOption: 'RAW' },
      body: { values: [next] },
    });
    header = next;
  }
  return header;
}

/** Writes one answer; sends the notification when the form asks for it (a failure there loses nothing). */
export async function submitAnswer(ctx: ToolContext, form: FormEndpoint, answers: Record<string, string>): Promise<void> {
  const c = form.config;
  const header = await prepareSheet(ctx, form.account, c);
  const byLabel = new Map(c.fields.map((f) => [f.label.toLowerCase(), answers[f.name] ?? '']));
  const row = header.map((h) => (h.toLowerCase() === c.dateColumn.toLowerCase() ? stamp(ctx.config.defaultTimezone) : (byLabel.get(h.toLowerCase()) ?? '')));
  await ctx.google.request(form.account, 'sheets', {
    method: 'POST',
    url: sheetPath(c.spreadsheetId, quoteTab(c.sheet), ':append'),
    query: { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' },
    body: { values: [row] },
  });
  if (!c.notify) return;
  try {
    const account = ctx.accounts.list().find((a) => a.alias === form.account);
    if (!account?.services.includes('gmail')) return;
    const identity = await gmailIdentity(ctx, form.account);
    const lines = c.fields.filter((f) => answers[f.name]).map((f) => `${f.label}: ${answers[f.name]!.replace(/^'/, '')}`);
    const text = `${lines.join('\n')}\n\nAdded to "${c.spreadsheetTitle}", tab ${c.sheet}: https://docs.google.com/spreadsheets/d/${encodeURIComponent(c.spreadsheetId)}/edit\n`;
    const mime = buildMimeMessage({ from: fromHeader(identity), to: [identity.email], subject: `New entry: ${c.name}`, text });
    await sendRaw(ctx, form.account, mime);
  } catch (err) {
    ctx.log.warn('form notification not sent', { form: form.id, error: err instanceof Error ? err.name : 'error' });
  }
}
