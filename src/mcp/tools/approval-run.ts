/**
 * Runs an action the owner approved on the approval page: the email kept as
 * it was built, the drafts in the versions the owner saw (an edited draft is
 * refused), the schedule as it was asked, or the share or invitation through
 * its own tool with the approval marked in the context. The recipients are
 * then known: later actions to them go out directly.
 */
import type { PendingApproval } from '../../security/approvals.js';
import type { ToolContext, ToolDefinition } from '../registry.js';
import { sendRaw, SERVICE } from './gmail.js';
import { gmailWebUrl } from './gmail-identity.js';
import { readDraft } from './gmail-schedule.js';
import { prepareSheet } from '../../forms/submit.js';

export class ApprovalRunError extends Error {}

/** Does it; returns one sentence for the page. Throws ApprovalRunError with a message for the owner. */
export async function runApproval(ctx: ToolContext, tools: readonly ToolDefinition[], p: PendingApproval): Promise<string> {
  const approved: ToolContext = { ...ctx, approval: { id: p.id } };
  const action = p.action;
  let outcome: string;
  switch (action.kind) {
    case 'gmail_message': {
      const sent = await sendRaw(approved, p.account, action.mime, action.threadId);
      outcome = `Sent. It is in the sent mail: ${gmailWebUrl(p.summary.from, 'message', sent.id)}`;
      break;
    }
    case 'gmail_drafts': {
      for (const d of action.drafts) {
        const now = await readDraft(approved, p.account, d.id);
        if (!now) throw new ApprovalRunError('A draft is no longer there (sent or deleted since): nothing was sent.');
        if (now.message!.id !== d.messageId) throw new ApprovalRunError('A draft was changed after this approval was asked, so what you see here is not what would go out: nothing was sent. Ask Claude to send it again to get a new link.');
      }
      for (const d of action.drafts) await approved.google.request(p.account, SERVICE, { method: 'POST', url: '/drafts/send', body: { id: d.id }, idempotent: false });
      outcome = action.drafts.length > 1 ? `${action.drafts.length} drafts sent.` : 'Sent.';
      break;
    }
    case 'gmail_schedule': {
      if (!approved.schedules) throw new ApprovalRunError('This server keeps no schedule of sends.');
      for (const e of action.entries) {
        const now = await readDraft(approved, p.account, e.draft_id);
        if (!now || now.message!.id !== e.message_id) throw new ApprovalRunError('A draft was changed or removed after this approval was asked: nothing was scheduled. Ask Claude again to get a new link.');
      }
      approved.schedules.scheduleMany(action.entries);
      outcome = `Scheduled: it goes out at ${p.summary.fields.find(([k]) => k === 'When')?.[1] ?? 'the time asked'}.`;
      break;
    }
    case 'signature': {
      if (!approved.signatures) throw new ApprovalRunError('This server keeps no signatures.');
      approved.signatures.save({ account: p.account, name: action.name, useFor: action.useFor, fields: action.fields, html: action.html, text: action.text });
      outcome = `Saved. Claude adds it to an email when you ask, with signature "${action.name}".`;
      break;
    }
    case 'form': {
      const form = approved.forms?.byId(action.id);
      if (!form) throw new ApprovalRunError('This form was removed meanwhile: nothing was done.');
      await prepareSheet(approved, form.account, form.config);
      approved.forms!.setStatus(form.id, 'active');
      outcome = `The form is on: each entry from ${form.config.origins.join(', ')} becomes a row in "${form.config.spreadsheetTitle}", tab ${form.config.sheet}.`;
      break;
    }
    case 'tool': {
      const def = tools.find((t) => t.name === action.tool);
      if (!def) throw new ApprovalRunError(`This server no longer has ${action.tool}.`);
      const result = await def.handler(action.args as never, approved);
      const text = result.content?.[0]?.type === 'text' ? result.content[0].text : '';
      if (result.isError) throw new ApprovalRunError(text || 'It failed.');
      outcome = 'Done.';
      break;
    }
  }
  ctx.approvals?.remember(p.account, p.recipients, 'approved');
  return outcome;
}
