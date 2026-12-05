/**
 * Professional email signatures kept by the connector, not in Gmail: Gmail's
 * own signature goes into every email, while these are added only to the
 * emails they are meant for (signature: "<name>" in the send and draft tools),
 * which Claude offers when an email is about that work.
 *
 * Each account can keep several, by name ("pro", "studio"), each with what it
 * is for. A change is saved as a new version once the owner approves it on the
 * approval page; the last versions are kept so one can be restored.
 *
 * Pictures (photo, logo) are stored here and served at /sig/<id>.png, since a
 * signature can only show pictures by address; the id is long and random. Text
 * and pictures are encrypted at rest.
 */
import type { DatabaseSync } from 'node:sqlite';
import { decryptBytes, deriveKey, encryptBytes, randomToken } from '../crypto.js';
import type { SignatureFields } from './template.js';

/** Versions kept per signature (the active one and the ones before it). */
export const KEPT_VERSIONS = 5;
/** Pictures not used by any version or waiting approval are removed after this. */
const UNUSED_IMAGE_TTL_MS = 2 * 24 * 60 * 60 * 1000;
/** Signatures per account. */
export const MAX_SIGNATURES = 10;

export interface SignatureVersion {
  id: string;
  account: string;
  name: string;
  /** When Claude should offer it: "emails about my styling and design work". */
  useFor: string;
  fields: SignatureFields;
  html: string;
  text: string;
  createdAt: number;
}

interface VersionRow {
  id: string;
  account: string;
  name: string;
  payload: Uint8Array;
  created_at: number;
  active: number;
}

export class SignatureStore {
  private readonly keys: Buffer[];

  constructor(
    private readonly db: DatabaseSync,
    masterKeys: (Buffer | undefined)[],
    private readonly now: () => number = Date.now,
  ) {
    this.keys = masterKeys.filter((k): k is Buffer => k !== undefined).map((k) => deriveKey(k, 'signatures v1'));
    db.exec(`
      CREATE TABLE IF NOT EXISTS signature_versions (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        name TEXT NOT NULL,
        payload BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS signature_versions_by_name ON signature_versions (account, name, created_at);
      CREATE TABLE IF NOT EXISTS signature_images (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        data BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  private seal(value: unknown, context: string): Buffer {
    return encryptBytes(Buffer.from(JSON.stringify(value)), this.keys[0]!, context);
  }

  private open<T>(blob: Uint8Array, context: string): T {
    return JSON.parse(decryptBytes(blob, this.keys, context).toString('utf8')) as T;
  }

  private version(row: VersionRow): SignatureVersion {
    const p = this.open<Omit<SignatureVersion, 'id' | 'account' | 'name' | 'createdAt'>>(row.payload, `signature ${row.id}`);
    return { id: row.id, account: row.account, name: row.name, createdAt: row.created_at, ...p };
  }

  /* ---------- Pictures ---------- */

  /** Keeps a picture (PNG bytes) and returns its id. */
  addImage(account: string, png: Uint8Array): string {
    const id = randomToken(18);
    this.db.prepare('INSERT INTO signature_images (id, account, data, created_at) VALUES (?, ?, ?, ?)').run(id, account.toLowerCase(), encryptBytes(png, this.keys[0]!, `image ${id}`), this.now());
    return id;
  }

  /** The PNG bytes of a picture, or undefined. */
  image(id: string): Buffer | undefined {
    if (!/^[A-Za-z0-9_-]{20,40}$/.test(id)) return undefined;
    const row = this.db.prepare('SELECT data FROM signature_images WHERE id = ?').get(id) as { data: Uint8Array } | undefined;
    if (!row) return undefined;
    try {
      return decryptBytes(row.data, this.keys, `image ${id}`);
    } catch {
      return undefined;
    }
  }

  /* ---------- Signatures ---------- */

  /** The signature in use under that name, or undefined. */
  active(account: string, name: string): SignatureVersion | undefined {
    const row = this.db
      .prepare('SELECT * FROM signature_versions WHERE account = ? AND name = ? AND active = 1')
      .get(account.toLowerCase(), name.trim().toLowerCase()) as VersionRow | undefined;
    return row ? this.version(row) : undefined;
  }

  /** Every signature in use, of one account or all of them. */
  list(account?: string): SignatureVersion[] {
    const rows = (
      account
        ? this.db.prepare('SELECT * FROM signature_versions WHERE active = 1 AND account = ? ORDER BY name').all(account.toLowerCase())
        : this.db.prepare('SELECT * FROM signature_versions WHERE active = 1 ORDER BY account, name').all()
    ) as unknown as VersionRow[];
    return rows.map((r) => this.version(r));
  }

  /** Earlier versions of a signature, newest first (without the active one). */
  history(account: string, name: string): SignatureVersion[] {
    const rows = this.db
      .prepare('SELECT * FROM signature_versions WHERE account = ? AND name = ? AND active = 0 ORDER BY created_at DESC')
      .all(account.toLowerCase(), name.trim().toLowerCase()) as unknown as VersionRow[];
    return rows.map((r) => this.version(r));
  }

  byId(id: string): SignatureVersion | undefined {
    const row = this.db.prepare('SELECT * FROM signature_versions WHERE id = ?').get(id) as VersionRow | undefined;
    return row ? this.version(row) : undefined;
  }

  /** Whether one more signature may be created for the account. */
  roomFor(account: string, name: string): boolean {
    if (this.active(account, name)) return true;
    const n = (this.db.prepare('SELECT COUNT(DISTINCT name) AS n FROM signature_versions WHERE account = ? AND active = 1').get(account.toLowerCase()) as { n: number }).n;
    return Number(n) < MAX_SIGNATURES;
  }

  /** Saves a new version and makes it the one in use; older versions beyond KEPT_VERSIONS go. */
  save(v: { account: string; name: string; useFor: string; fields: SignatureFields; html: string; text: string }): SignatureVersion {
    const id = randomToken(12);
    const account = v.account.toLowerCase();
    const name = v.name.trim().toLowerCase();
    const createdAt = this.now();
    const payload = this.seal({ useFor: v.useFor, fields: v.fields, html: v.html, text: v.text }, `signature ${id}`);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE signature_versions SET active = 0 WHERE account = ? AND name = ?').run(account, name);
      this.db.prepare('INSERT INTO signature_versions (id, account, name, payload, created_at, active) VALUES (?, ?, ?, ?, ?, 1)').run(id, account, name, payload, createdAt);
      this.trim(account, name);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return { id, account, name, useFor: v.useFor, fields: v.fields, html: v.html, text: v.text, createdAt };
  }

  /** Makes an earlier version the one in use again. */
  restore(account: string, name: string, id: string): SignatureVersion | undefined {
    const row = this.db.prepare('SELECT * FROM signature_versions WHERE id = ? AND account = ? AND name = ?').get(id, account.toLowerCase(), name.trim().toLowerCase()) as VersionRow | undefined;
    if (!row) return undefined;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE signature_versions SET active = 0 WHERE account = ? AND name = ?').run(row.account, row.name);
      // Restored, it becomes the newest, so the one it replaces can itself be restored.
      this.db.prepare('UPDATE signature_versions SET active = 1, created_at = ? WHERE id = ?').run(this.now(), id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.byId(id);
  }

  /** Removes a signature with its versions; its pictures go with the next purge. */
  remove(account: string, name: string): boolean {
    return Number(this.db.prepare('DELETE FROM signature_versions WHERE account = ? AND name = ?').run(account.toLowerCase(), name.trim().toLowerCase()).changes) > 0;
  }

  private trim(account: string, name: string): void {
    const old = this.db
      .prepare('SELECT id FROM signature_versions WHERE account = ? AND name = ? AND active = 0 ORDER BY created_at DESC LIMIT -1 OFFSET ?')
      .all(account, name, KEPT_VERSIONS - 1) as { id: string }[];
    const del = this.db.prepare('DELETE FROM signature_versions WHERE id = ?');
    for (const r of old) del.run(r.id);
  }

  /**
   * Removes pictures no kept version uses, once they are old enough that no approval can still be waiting for
   * them (`waiting`: picture ids of signatures waiting for approval).
   */
  purge(waiting: Iterable<string> = []): number {
    const used = new Set<string>(waiting);
    for (const row of this.db.prepare('SELECT * FROM signature_versions').all() as unknown as VersionRow[]) {
      try {
        const v = this.version(row);
        if (v.fields.photo) used.add(v.fields.photo.id);
        if (v.fields.logo) used.add(v.fields.logo.id);
      } catch {
        // A version the current keys cannot read keeps nothing alive.
      }
    }
    const old = this.db.prepare('SELECT id FROM signature_images WHERE created_at < ?').all(this.now() - UNUSED_IMAGE_TTL_MS) as { id: string }[];
    const del = this.db.prepare('DELETE FROM signature_images WHERE id = ?');
    let n = 0;
    for (const r of old) if (!used.has(r.id)) n += Number(del.run(r.id).changes);
    return n;
  }
}
