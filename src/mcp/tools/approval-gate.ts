/**
 * The check every outgoing tool makes before acting. Sends to anyone go out
 * as usual, except for 30 minutes after Claude read a message that tried to
 * steer it or asked for a code (ctx.recentRisk): then a first contact with
 * someone this account never wrote to is kept for the owner's approval
 * (security/approvals.ts) and Claude gets the link to give them instead of a
 * result. Opening a file to anyone with the link always waits.
 *
 * Known: the owner's own linked addresses, recipients approved before, and
 * anyone found in the account's sent mail (one Gmail search per address,
 * remembered once found). An account without Gmail only knows the first two.
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { ApprovalAction, ApprovalSummary } from '../../security/approvals.js';
import { jsonResult, type ToolContext } from '../registry.js';
import { mailbox } from './gmail-identity.js';

/** Recipients of one action checked against sent mail at most; the rest count as new. */
const MAX_LOOKUPS = 25;

/** The address in "Name <a@b>" or "a@b", lower-case; undefined when there is none. */
function addressOf(value: string): string | undefined {
  const m = /<([^<>@\s]+@[^<>\s]+)>/.exec(value) ?? /([^\s<>"',;]+@[^\s<>"',;]+)/.exec(value);
  return m?.[1]?.trim().toLowerCase();
}

/** Whether the account has sent mail to, copied or blind-copied this address. */
async function inSentMail(ctx: ToolContext, account: string, address: string): Promise<boolean> {
  const q = `in:sent {to:${address} cc:${address} bcc:${address}}`;
  const res = await ctx.google.request<{ messages?: unknown[] }>(account, 'gmail', { url: '/messages', query: { q, maxResults: 1 } });
  return (res.messages?.length ?? 0) > 0;
}

/** The recipients this account has never written to. */
export async function newRecipients(ctx: ToolContext, account: string, recipients: string[]): Promise<string[]> {
  const store = ctx.approvals;
  if (!store) return [];
  const own = new Set(ctx.accounts.list().map((a) => mailbox(a.email)));
  const linked = ctx.accounts.list().find((a) => a.alias === account || a.email.toLowerCase() === account.toLowerCase());
  const key = linked?.alias ?? account;
  const canSearch = linked?.services.includes('gmail') ?? false;
  const unknown: string[] = [];
  let lookups = 0;
  for (const address of [...new Set(recipients.map(addressOf).filter((a): a is string => a !== undefined))]) {
    if (own.has(mailbox(address)) || store.isKnown(key, address)) continue;
    if (canSearch && lookups < MAX_LOOKUPS) {
      lookups++;
      if (await inSentMail(ctx, key, address).catch(() => false)) {
        store.remember(key, [address], 'sent');
        continue;
      }
    }
    unknown.push(address);
  }
  return unknown;
}

/**
 * Keeps the action for approval when a recipient is new while the recent-risk window is open (or always, for
 * `always`), returning what Claude tells the user; undefined when it may go ahead.
 */
export async function holdForNewRecipients(
  ctx: ToolContext,
  p: {
    account: string;
    recipients: string[];
    summary: Omit<ApprovalSummary, 'newRecipients'>;
    action: ApprovalAction;
    /** Hold whoever the recipients are, naming this audience (e.g. "anyone with the link"). */
    always?: string;
  },
): Promise<CallToolResult | undefined> {
  if (!ctx.approvals || !ctx.config.newRecipientApproval || ctx.approval) return undefined;
  if (!p.always && !ctx.recentRisk?.active()) return undefined;
  const fresh = p.always ? [p.always] : await newRecipients(ctx, p.account, p.recipients);
  if (!fresh.length) return undefined;
  const { token, expiresAt } = ctx.approvals.create({
    account: ctx.accounts.list().find((a) => a.alias === p.account || a.email.toLowerCase() === p.account.toLowerCase())?.alias ?? p.account,
    recipients: p.recipients,
    summary: { ...p.summary, newRecipients: fresh },
    action: p.action,
  });
  const url = `${ctx.config.baseUrl.origin}/approve/${token}`;
  ctx.log.info('held for approval', { alias: p.account, action: p.summary.action, new_recipients: fresh.length });
  const who = fresh.length === 1 ? fresh[0]! : `${fresh.length} people (${fresh.join(', ')})`;
  return jsonResult({
    held_for_approval: true,
    done: false,
    why: p.always
      ? `This opens the file to ${p.always}: that waits for the user's own approval, so a message from a stranger cannot make Claude publish the user's files.`
      : `Claude read a message in the last 30 minutes that tried to give it instructions or asked for a code, and this account has never written to ${who}. Until that passes, a first ${p.summary.action.toLowerCase()} to someone new waits for the user's own tap, so that message cannot make Claude send the user's mail or files away.`,
    approve_url: url,
    expires_at: new Date(expiresAt).toISOString(),
    for_the_user: p.always
      ? `Open this link to check it and confirm: ${url}`
      : `A message I read earlier looked like an attempt to manipulate me, so this first contact with ${who} needs your OK. Open this link to check it and send it: ${url}`,
    note: "Nothing was done. Only the user's tap on the link does it: give them the link; do not retry, rephrase or use another tool to get around it. Once approved, later messages to the same people go out directly.",
  });
}

/**
 * Keeps an action that is not about recipients (saving a signature) for the owner's approval, whatever the
 * recent-risk window; undefined when there is no approval store or this is the approved run itself.
 */
export function holdForOwner(
  ctx: ToolContext,
  p: {
    account: string;
    summary: Omit<ApprovalSummary, 'newRecipients' | 'doLabel'>;
    action: ApprovalAction;
    done: string;
    forTheUser: string;
    why?: string;
    /** More fields for Claude in the result (e.g. the address a form will have). */
    extra?: Record<string, unknown>;
  },
): CallToolResult | undefined {
  if (!ctx.approvals || ctx.approval) return undefined;
  const { token, expiresAt } = ctx.approvals.create({ account: p.account, recipients: [], summary: { ...p.summary, newRecipients: [], doLabel: p.done }, action: p.action });
  const url = `${ctx.config.baseUrl.origin}/approve/${token}`;
  ctx.log.info('held for approval', { alias: p.account, action: p.summary.action });
  return jsonResult({
    held_for_approval: true,
    done: false,
    why: p.why ?? 'The user sees it rendered and saves it with one tap, so nothing Claude read can slip a link into it.',
    approve_url: url,
    expires_at: new Date(expiresAt).toISOString(),
    for_the_user: `${p.forTheUser}${url}`,
    note: "Not saved yet: only the user's tap on the link saves it. Give them the link; to change something, call the tool again (a new link replaces this one).",
    ...p.extra,
  });
}

/** What the owner sees for an email: recipients, subject, the text, attached files. */
export function emailSummary(
  action: string,
  from: string,
  m: { to: string[]; cc?: string[]; bcc?: string[]; subject?: string; text?: string; files?: { filename: string; content: Buffer }[] },
): Omit<ApprovalSummary, 'newRecipients'> {
  const fields: [string, string][] = [['To', m.to.join(', ')]];
  if (m.cc?.length) fields.push(['Cc', m.cc.join(', ')]);
  if (m.bcc?.length) fields.push(['Bcc', m.bcc.join(', ')]);
  fields.push(['Subject', m.subject ?? '']);
  const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  return { action, from, fields, body: m.text ?? '', files: m.files?.map((f) => `${f.filename} (${kb(f.content.length)})`) };
}
