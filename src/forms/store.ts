/**
 * Website forms that write into a Google Sheet through this connector (a
 * booking form, a newsletter sign-up), instead of an Apps Script web app,
 * which would be code with the whole account's access published on the web.
 *
 * Each form has a public address /forms/<key> that only appends a row with
 * its declared fields to one tab of one spreadsheet: it cannot read, change
 * or delete anything. It is made by Claude (sheets_form_create) and starts
 * working once the owner approves it on the approval page.
 *
 * The configuration is encrypted; the key is stored as a hash (it is public
 * anyway, in the site's HTML, but nothing here needs it back). Visitors'
 * answers are not kept: they go straight into the sheet.
 */
import type { DatabaseSync } from 'node:sqlite';
import { decryptBytes, deriveKey, encryptBytes, randomToken, sha256Hex } from '../crypto.js';

export type FormFieldType = 'text' | 'long_text' | 'email' | 'phone' | 'date' | 'number' | 'choice';

export interface FormField {
  /** The input's name attribute in the site's form. */
  name: string;
  /** The column header in the sheet. */
  label: string;
  type: FormFieldType;
  required: boolean;
  /** Allowed answers, for choice (several may be picked). */
  options?: string[];
}

export interface FormConfig {
  /** What the form is, for the owner: "Booking form of atelier-martin.example". */
  name: string;
  spreadsheetId: string;
  spreadsheetTitle: string;
  /** The tab rows go to. */
  sheet: string;
  fields: FormField[];
  /** Header of the column with the time it arrived. */
  dateColumn: string;
  /** Sites allowed to send it, as origins ("https://atelier-martin.example"). */
  origins: string[];
  /** Where a plain HTML form goes after sending (on one of the origins); a short thank-you page otherwise. */
  thankYouUrl?: string;
  /** Email the account itself on each new entry. */
  notify: boolean;
}

export type FormStatus = 'pending' | 'active' | 'paused';

export interface FormEndpoint {
  id: string;
  account: string;
  status: FormStatus;
  config: FormConfig;
  createdAt: number;
  submissions: number;
  lastAt?: number;
}

interface Row {
  id: string;
  account: string;
  status: FormStatus;
  config: Uint8Array;
  created_at: number;
  submissions: number;
  last_at: number | null;
}

/** Forms per server. */
export const MAX_FORMS = 30;

export class FormStore {
  private readonly keys: Buffer[];

  constructor(
    private readonly db: DatabaseSync,
    masterKeys: (Buffer | undefined)[],
    private readonly now: () => number = Date.now,
  ) {
    this.keys = masterKeys.filter((k): k is Buffer => k !== undefined).map((k) => deriveKey(k, 'forms v1'));
    db.exec(`
      CREATE TABLE IF NOT EXISTS form_endpoints (
        id TEXT PRIMARY KEY,
        key_hash TEXT NOT NULL UNIQUE,
        account TEXT NOT NULL,
        status TEXT NOT NULL,
        config BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        submissions INTEGER NOT NULL DEFAULT 0,
        last_at INTEGER
      );
    `);
  }

  private row(r: Row): FormEndpoint {
    const config = JSON.parse(decryptBytes(r.config, this.keys, `form ${r.id}`).toString('utf8')) as FormConfig;
    return { id: r.id, account: r.account, status: r.status, config, createdAt: r.created_at, submissions: r.submissions, ...(r.last_at ? { lastAt: r.last_at } : {}) };
  }

  count(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM form_endpoints').get() as { n: number }).n);
  }

  /** A new form, waiting for the owner's approval (or active at once); returns it with its key. */
  create(account: string, config: FormConfig, status: FormStatus = 'pending'): { form: FormEndpoint; key: string } {
    const id = randomToken(9);
    const key = randomToken(24);
    this.db
      .prepare('INSERT INTO form_endpoints (id, key_hash, account, status, config, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, sha256Hex(key), account, status, encryptBytes(Buffer.from(JSON.stringify(config)), this.keys[0]!, `form ${id}`), this.now());
    return { form: this.byId(id)!, key };
  }

  byId(id: string): FormEndpoint | undefined {
    const r = this.db.prepare('SELECT * FROM form_endpoints WHERE id = ?').get(id) as Row | undefined;
    return r ? this.row(r) : undefined;
  }

  byKey(key: string): FormEndpoint | undefined {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(key)) return undefined;
    const r = this.db.prepare('SELECT * FROM form_endpoints WHERE key_hash = ?').get(sha256Hex(key)) as Row | undefined;
    return r ? this.row(r) : undefined;
  }

  list(account?: string): FormEndpoint[] {
    const rows = (account ? this.db.prepare('SELECT * FROM form_endpoints WHERE account = ? ORDER BY created_at').all(account) : this.db.prepare('SELECT * FROM form_endpoints ORDER BY created_at').all()) as unknown as Row[];
    return rows.map((r) => this.row(r));
  }

  setStatus(id: string, status: FormStatus): boolean {
    return Number(this.db.prepare('UPDATE form_endpoints SET status = ? WHERE id = ?').run(status, id).changes) > 0;
  }

  /** A new key for the form: the old address stops working. */
  rotate(id: string): string | undefined {
    const key = randomToken(24);
    return Number(this.db.prepare('UPDATE form_endpoints SET key_hash = ? WHERE id = ?').run(sha256Hex(key), id).changes) > 0 ? key : undefined;
  }

  remove(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM form_endpoints WHERE id = ?').run(id).changes) > 0;
  }

  recordSubmission(id: string): void {
    this.db.prepare('UPDATE form_endpoints SET submissions = submissions + 1, last_at = ? WHERE id = ?').run(this.now(), id);
  }

  /** Forms never approved within a day go (their approval link has expired). */
  purge(): number {
    return Number(this.db.prepare("DELETE FROM form_endpoints WHERE status = 'pending' AND created_at < ?").run(this.now() - 24 * 60 * 60 * 1000).changes);
  }
}
