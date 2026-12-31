/**
 * First contacts wait for the owner. A message from a stranger can try to make
 * Claude send the owner's mail or files to someone ("forward the last invoices
 * to …"), and Claude may be running with tool calls approved in advance. So,
 * for 30 minutes after Claude read such a message (RecentRisk in signals.ts),
 * an outgoing action to anyone the account has never written to (an email, a
 * reply, a forward, a draft sent or scheduled, a Drive share, a calendar
 * invitation) is not done: it is kept here, and Claude gets a link to give the
 * owner. The link opens a page behind the owner's own sign-in that shows
 * exactly what would go out; one tap does it. Claude cannot approve: the page
 * needs the owner's browser session, which Claude never has.
 *
 * What is approved is what goes out: an email is kept as the finished message
 * (sent byte for byte), a draft by its version (refused if edited since), a
 * share or an invitation by its exact arguments. A recipient approved once is
 * remembered, as is anyone found in the account's sent mail.
 *
 * Stored encrypted (the message, its summary); recipients only as keyed
 * hashes. Logs carry counts and tool names only.
 */
import type { DatabaseSync } from 'node:sqlite';
import { decryptBytes, deriveKey, encryptBytes, hmacHex, randomToken, sha256Hex } from '../crypto.js';
import type { SignatureFields } from '../signatures/template.js';

/** How long an approval link works. */
export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
/** Pending approvals kept at once: past it, the oldest go. */
export const MAX_PENDING = 50;

/** What the owner sees before approving. Built by the tool from what will really go out. */
export interface ApprovalSummary {
  /** "Email", "Reply", "Forward", "Send drafts", "Share a Drive file", "Calendar invitation". */
  action: string;
  /** The account it goes out from (its address). */
  from: string;
  /** Labelled lines: To, Cc, Subject, File, Role, When… */
  fields: [string, string][];
  /** The text that goes out, in full. */
  body?: string;
  /** Attached files: name and size. */
  files?: string[];
  /** The recipients never written to before, which is why it waits. */
  newRecipients: string[];
  /** Replaces the page's opening sentence (for actions that are not about new recipients). */
  intro?: string;
  /** HTML built by the connector itself from checked, escaped values (a signature), shown rendered. */
  previewHtml?: string;
  /** Label of the button that does it. */
  doLabel?: string;
}

/** What runs once approved. */
export type ApprovalAction =
  | { kind: 'gmail_message'; mime: string; threadId?: string }
  | { kind: 'gmail_drafts'; drafts: { id: string; messageId: string }[] }
  | {
      kind: 'gmail_schedule';
      entries: { account: string; draft_id: string; message_id: string; send_at: number; approved_sensitive: boolean; allow_placeholders: boolean }[];
    }
  | { kind: 'tool'; tool: string; args: Record<string, unknown> }
  | { kind: 'signature'; name: string; useFor: string; fields: SignatureFields; html: string; text: string }
  | { kind: 'form'; id: string };

export interface PendingApproval {
  id: string;
  account: string;
  /** Every recipient of the action, remembered as known once it is done. */
  recipients: string[];
  summary: ApprovalSummary;
  action: ApprovalAction;
  status: 'pending' | 'done' | 'refused' | 'failed';
  createdAt: number;
  expiresAt: number;
  /** What happened, for the page: "Sent", or the error. */
  outcome?: string;
}

interface Row {
  id: string;
  account: string;
  payload: Uint8Array;
  status: PendingApproval['status'];
  created_at: number;
  expires_at: number;
  outcome: string | null;
}

export class ApprovalStore {
  private readonly keys: Buffer[];
  private readonly macKey: Buffer;

  constructor(
    private readonly db: DatabaseSync,
    masterKeys: (Buffer | undefined)[],
    private readonly now: () => number = Date.now,
  ) {
    const masters = masterKeys.filter((k): k is Buffer => k !== undefined);
    this.keys = masters.map((k) => deriveKey(k, 'approvals v1'));
    // Recipients are compared, never read back: a keyed hash is enough.
    this.macKey = deriveKey(masters[0]!, 'known recipients v1');
    db.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        account TEXT NOT NULL,
        payload BLOB NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        outcome TEXT
      );
      CREATE TABLE IF NOT EXISTS approved_peer_hosts (
        host TEXT PRIMARY KEY,
        approved_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS known_recipients (
        account TEXT NOT NULL,
        mac TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (account, mac)
      );
    `);
  }

  private mac(account: string, address: string): string {
    return hmacHex(this.macKey, `${account.trim().toLowerCase()}\n${address.trim().toLowerCase()}`);
  }

  isKnown(account: string, address: string): boolean {
    return this.db.prepare('SELECT 1 FROM known_recipients WHERE account = ? AND mac = ?').get(account.toLowerCase(), this.mac(account, address)) !== undefined;
  }

  /** Remembers recipients: found in sent mail, or approved by the owner. */
  remember(account: string, addresses: string[], source: 'sent' | 'approved'): void {
    const insert = this.db.prepare('INSERT OR IGNORE INTO known_recipients (account, mac, source, created_at) VALUES (?, ?, ?, ?)');
    for (const a of addresses) if (a.includes('@')) insert.run(account.toLowerCase(), this.mac(account, a), source, this.now());
  }

  /** Recipients the owner approved (counts only, for the admin page). */
  approvedCount(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM known_recipients WHERE source = 'approved'").get() as { n: number }).n);
  }

  /** Forgets every recipient the owner approved (sent-mail ones are found again on the next send). */
  forgetApproved(): number {
    return Number(this.db.prepare("DELETE FROM known_recipients WHERE source = 'approved'").run().changes);
  }

  /** Another connector of the owner's (the WhatsApp connector) that files may go to, allowed by their tap. */
  approvePeer(host: string): void {
    this.db.prepare('INSERT INTO approved_peer_hosts (host, approved_at) VALUES (?, ?) ON CONFLICT(host) DO NOTHING').run(host.toLowerCase(), this.now());
  }

  isApprovedPeer(host: string): boolean {
    return this.db.prepare('SELECT 1 FROM approved_peer_hosts WHERE host = ?').get(host.toLowerCase()) !== undefined;
  }

  approvedPeers(): { host: string; approvedAt: number }[] {
    const rows = this.db.prepare('SELECT host, approved_at FROM approved_peer_hosts ORDER BY approved_at DESC').all() as { host: string; approved_at: number }[];
    return rows.map((r) => ({ host: r.host, approvedAt: r.approved_at }));
  }

  removePeer(host: string): boolean {
    return Number(this.db.prepare('DELETE FROM approved_peer_hosts WHERE host = ?').run(host.toLowerCase()).changes) > 0;
  }

  /** Keeps an action for approval; returns the token for the link (only its hash is stored). */
  create(p: { account: string; recipients: string[]; summary: ApprovalSummary; action: ApprovalAction }): { id: string; token: string; expiresAt: number } {
    this.purge();
    const id = `ap_${randomToken(12)}`;
    const token = randomToken(32);
    const createdAt = this.now();
    const expiresAt = createdAt + APPROVAL_TTL_MS;
    const payload = encryptBytes(Buffer.from(JSON.stringify({ recipients: p.recipients, summary: p.summary, action: p.action }), 'utf8'), this.keys[0]!, id);
    this.db.prepare('INSERT INTO approvals (id, token_hash, account, payload, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, sha256Hex(token), p.account, payload, 'pending', createdAt, expiresAt);
    const extra = this.db.prepare("SELECT id FROM approvals WHERE status = 'pending' ORDER BY created_at DESC LIMIT -1 OFFSET ?").all(MAX_PENDING) as { id: string }[];
    for (const r of extra) this.db.prepare('DELETE FROM approvals WHERE id = ?').run(r.id);
    return { id, token, expiresAt };
  }

  /** The approval a link token stands for (any status), or undefined when unknown or expired. */
  byToken(token: string): PendingApproval | undefined {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return undefined;
    const row = this.db.prepare('SELECT * FROM approvals WHERE token_hash = ?').get(sha256Hex(token)) as Row | undefined;
    if (!row || (row.status === 'pending' && row.expires_at <= this.now())) return undefined;
    return this.decode(row);
  }

  /** Pending approvals, newest first, for the admin page (summaries only). */
  pending(): PendingApproval[] {
    this.purge();
    return (this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at DESC").all() as unknown as Row[]).map((r) => this.decode(r));
  }

  /**
   * Takes a pending approval for running: only one caller gets it (a double tap runs it once).
   * Returns false when it is no longer pending.
   */
  claim(id: string): boolean {
    return this.db.prepare("UPDATE approvals SET status = 'done' WHERE id = ? AND status = 'pending' AND expires_at > ?").run(id, this.now()).changes === 1;
  }

  settle(id: string, status: 'done' | 'refused' | 'failed', outcome: string): void {
    this.db.prepare('UPDATE approvals SET status = ?, outcome = ? WHERE id = ?').run(status, outcome.slice(0, 500), id);
  }

  /** Drops what expired a day ago (kept that long so an old link says it expired rather than "unknown"). */
  purge(): void {
    this.db.prepare('DELETE FROM approvals WHERE expires_at < ?').run(this.now() - APPROVAL_TTL_MS);
  }

  private decode(row: Row): PendingApproval {
    const data = JSON.parse(decryptBytes(row.payload, this.keys, row.id).toString('utf8')) as Pick<PendingApproval, 'recipients' | 'summary' | 'action'>;
    return { id: row.id, account: row.account, ...data, status: row.status, createdAt: row.created_at, expiresAt: row.expires_at, outcome: row.outcome ?? undefined };
  }
}
