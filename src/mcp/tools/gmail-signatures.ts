/**
 * Professional email signatures (store: signatures/store.ts). Claude makes or
 * changes one from what the user says (name, title, links, a photo or logo
 * from Drive, an attachment or an upload); the owner sees it rendered on the
 * approval page and saves it with one tap, so a message Claude read cannot
 * slip a link into what goes under every work email. It is then added to an
 * email only when asked (signature: "<name>" in the send and draft tools),
 * which Claude offers for emails about that work.
 */
import * as z from 'zod';
import type { ApprovalAction } from '../../security/approvals.js';
import { MAX_SIGNATURES, type SignatureVersion } from '../../signatures/store.js';
import { checkFields, renderSignature, SignatureInputError, type SignatureFields, type SignatureImage } from '../../signatures/template.js';
import { PdfOpError, runPdfJob } from '../pdf/run.js';
import { accountParam, defineTool, jsonResult, ToolInputError, type ToolContext } from '../registry.js';
import { holdForOwner } from './approval-gate.js';
import { resolveFile } from './file-sources.js';
import type { Signature } from './gmail-identity.js';

const MAX_PICTURE_BYTES = 30 * 1024 * 1024;
/** Stored sizes (shown at half: sharp on high-density screens): a photo 80 px wide, a logo at most 160 × 50 px. */
const PHOTO_PX = 160;
const LOGO_PX = 320;

const NAME_RE = /^[a-z0-9][a-z0-9 _-]{0,29}$/;

function aliasOf(ctx: ToolContext, account: string): string {
  const a = ctx.accounts.list().find((x) => x.alias === account || x.email.toLowerCase() === account.trim().toLowerCase());
  if (!a) throw new ToolInputError(`Unknown account "${account}": list_accounts gives the aliases.`);
  return a.alias;
}

function signatureName(value: string | undefined): string {
  const n = (value ?? 'pro').trim().toLowerCase();
  if (!NAME_RE.test(n)) throw new ToolInputError('A signature name is a short word or two in plain letters and digits, such as "pro" or "studio".');
  return n;
}

function store(ctx: ToolContext) {
  if (!ctx.signatures) throw new ToolInputError('This server keeps no signatures.');
  return ctx.signatures;
}

/** The saved signature to add to an email, for the send and draft tools' `signature` parameter. */
export function savedSignature(ctx: ToolContext, account: string, name: string): Signature {
  const alias = ctx.accounts.list().find((x) => x.alias === account || x.email.toLowerCase() === account.trim().toLowerCase())?.alias ?? account;
  const v = ctx.signatures?.active(alias, name);
  if (!v) {
    const names = ctx.signatures?.list(alias).map((s) => `"${s.name}"`) ?? [];
    throw new ToolInputError(
      `This account has no saved signature called "${name}"${names.length ? `; it has ${names.join(', ')}` : ''}. Use signature: true for the Gmail signature, false for none${names.length ? ', or one of those names' : ', or make one with gmail_signature_save'}.`,
    );
  }
  return { html: v.html, text: v.text };
}

/** The send and draft tools' signature choice: true (Gmail's own), false (none) or a saved signature's name. */
export function signatureChoice(ctx: ToolContext, account: string, value: boolean | string | undefined): boolean | Signature {
  if (typeof value !== 'string') return value ?? true;
  return savedSignature(ctx, account, value.trim().toLowerCase());
}

function describe(v: SignatureVersion, origin: string) {
  return {
    account: v.account,
    name: v.name,
    use_for: v.useFor,
    text: v.text,
    has_photo: v.fields.photo ? true : undefined,
    has_logo: v.fields.logo ? true : undefined,
    updated: new Date(v.createdAt).toISOString(),
    preview_url: `${origin}/admin/signature/${v.id}`,
  };
}

const pictureSource = z
  .object({
    drive_file_id: z.string().min(1).optional(),
    gmail_message_id: z.string().min(1).optional(),
    gmail_part_id: z.string().min(1).optional(),
    gmail_attachment_id: z.string().min(1).optional(),
    upload_id: z.string().min(1).optional(),
    from_account: z.string().min(1).optional(),
  })
  .describe('A JPEG or PNG: {drive_file_id}, {gmail_message_id, gmail_part_id} (an attachment) or {upload_id} (create_upload_link for a photo from the user\'s phone, or a file brought from WhatsApp or Telegram).');

/** Turns the source into a stored signature picture. */
async function picture(ctx: ToolContext, account: string, source: z.infer<typeof pictureSource>, shape: 'circle' | 'square' | 'whole', px: number): Promise<SignatureImage> {
  const blob = await resolveFile(ctx, account, source, { maxBytes: MAX_PICTURE_BYTES, nativeDefault: 'pdf' });
  let out;
  try {
    out = await runPdfJob({ op: 'signature_image', shape, size: px }, [{ name: blob.filename, data: blob.data }], { timeoutMs: 60_000 });
  } catch (err) {
    if (err instanceof PdfOpError) throw new ToolInputError(err.message);
    throw err;
  }
  const png = out.outputs[0]!.data;
  const info = out.info as { width: number; height: number };
  return { id: store(ctx).addImage(account, png), width: info.width, height: info.height };
}

const text = (max: number) => z.string().max(max).optional();

export const gmailSignatureSave = defineTool({
  name: 'gmail_signature_save',
  title: 'Make or change a professional email signature',
  description:
    'Makes a professional email signature (name, title, company, phone, website, social links, a round photo or a logo) or changes one, kept by the connector for emails about that work, not in Gmail\'s settings, so personal emails stay without it. ' +
    'To change one, pass only what changes: the other fields are kept ("" removes a field; remove_photo / remove_logo drop a picture). ' +
    'It is not saved yet: the result has approve_url, a page where the user sees it rendered and saves it with one tap. Give them the link; once saved it is used with signature: "<name>" in gmail_send, gmail_reply, gmail_create_draft and the other send tools. Never put the user\'s private address or details they did not ask for into it.',
  inputSchema: {
    account: accountParam,
    name: z.string().optional().describe('Short name to pick it by (default "pro"); an account can keep several, e.g. one per activity.'),
    use_for: z.string().max(200).optional().describe('When it should be offered, in the user\'s terms: "emails about my styling and design work, to clients and partners". Required when making a new one.'),
    full_name: text(80).describe('Name as it should appear.'),
    title: text(120).describe('Job title: "Styliste & designer".'),
    company: text(120),
    tagline: text(160).describe('One short line under the title, if wanted.'),
    phone: text(40),
    email: text(120).describe('Contact address, when it should be shown (often not needed: it is the sender).'),
    website: text(300),
    address: text(160).describe('Studio or office address, if the user wants it public.'),
    links: z
      .array(z.object({ url: z.string().min(1).max(500), label: z.string().max(40).optional().describe('Default: the platform\'s name (Instagram, LinkedIn…) or the site.') }))
      .max(8)
      .optional()
      .describe('Social and portfolio links, in order. Replaces the earlier list when given.'),
    photo: z
      .object({ source: pictureSource, shape: z.enum(['circle', 'square']).optional().describe('Default circle.') })
      .optional()
      .describe('A portrait: cut to a centred circle or square (the upper part of a tall photo, where the face usually is) and made small.'),
    logo: z.object({ source: pictureSource }).optional().describe('A logo, kept whole (transparency kept) and made small.'),
    remove_photo: z.boolean().optional(),
    remove_logo: z.boolean().optional(),
    layout: z.enum(['side', 'stacked']).optional().describe('"side": photo left of the text (default); "stacked": photo above.'),
    accent: z.string().max(7).optional().describe('Colour of the title, links and divider, like #2f5d8a (default a calm blue).'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  handler: async (args, ctx) => {
    const signatures = store(ctx);
    const alias = aliasOf(ctx, args.account);
    const name = signatureName(args.name);
    const current = signatures.active(alias, name);
    if (!current && !signatures.roomFor(alias, name)) throw new ToolInputError(`An account keeps at most ${MAX_SIGNATURES} signatures: change or remove one first.`);
    const useFor = (args.use_for ?? current?.useFor ?? '').replace(/\s+/g, ' ').trim();
    if (!useFor) throw new ToolInputError('Say which emails it is for (use_for), e.g. "emails about my styling work to clients and partners": Claude offers it for those.');
    const base: SignatureFields = current?.fields ?? { name: '' };
    const pick = (v: string | undefined, old: string | undefined) => (v === undefined ? old : v.trim() || undefined);
    const fields: SignatureFields = {
      name: pick(args.full_name, base.name) ?? '',
      title: pick(args.title, base.title),
      company: pick(args.company, base.company),
      tagline: pick(args.tagline, base.tagline),
      phone: pick(args.phone, base.phone),
      email: pick(args.email, base.email),
      website: pick(args.website, base.website),
      address: pick(args.address, base.address),
      links: args.links ?? base.links,
      photo: args.remove_photo ? undefined : base.photo,
      logo: args.remove_logo ? undefined : base.logo,
      layout: args.layout ?? base.layout,
      accent: pick(args.accent, base.accent),
    };
    let checked: SignatureFields;
    try {
      checked = checkFields(fields);
    } catch (err) {
      if (err instanceof SignatureInputError) throw new ToolInputError(err.message);
      throw err;
    }
    // Pictures last: the text is checked before any work on a photo.
    if (args.photo) checked.photo = await picture(ctx, alias, args.photo.source, args.photo.shape ?? 'circle', PHOTO_PX);
    if (args.logo) checked.logo = await picture(ctx, alias, args.logo.source, 'whole', LOGO_PX);
    const origin = ctx.config.baseUrl.origin;
    const rendered = renderSignature(checked, origin);
    const action: ApprovalAction = { kind: 'signature', name, useFor, fields: checked, html: rendered.html, text: rendered.text };
    const held = holdForOwner(ctx, {
      account: alias,
      summary: {
        action: current ? 'Change a signature' : 'New signature',
        from: ctx.accounts.get(alias)?.email ?? alias,
        intro: `Claude made this email signature${current ? ` (a new version of "${name}")` : ''}. Check every line and link: once saved, it goes under the work emails you add it to.`,
        fields: [
          ['Name', name],
          ['Offered for', useFor],
        ],
        previewHtml: rendered.html,
        body: rendered.text,
      },
      action,
      done: 'Save the signature',
      forTheUser: `Here is the signature, to check and save: `,
    });
    if (held) return held;
    const saved = signatures.save({ account: alias, name, useFor, fields: checked, html: rendered.html, text: rendered.text });
    return jsonResult({ saved: true, ...describe(saved, origin) });
  },
});

export const gmailSignatureList = defineTool({
  name: 'gmail_signature_list',
  title: 'List saved email signatures',
  description:
    'Lists the professional signatures kept by the connector: per account, its name, which emails it is for (use_for), its text and a preview link (owner sign-in). Add one to an email with signature: "<name>". Without account: all accounts.',
  inputSchema: { account: accountParam.optional() },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  handler: async (args, ctx) => {
    const signatures = store(ctx);
    const alias = args.account ? aliasOf(ctx, args.account) : undefined;
    const origin = ctx.config.baseUrl.origin;
    const list = signatures.list(alias).map((v) => ({ ...describe(v, origin), earlier_versions: signatures.history(v.account, v.name).length || undefined }));
    return jsonResult({ signatures: list, note: list.length ? undefined : 'No saved signature: gmail_signature_save makes one.' });
  },
});

export const gmailSignatureRestore = defineTool({
  name: 'gmail_signature_restore',
  title: 'Go back to an earlier version of a signature',
  description: 'Puts back the version of a saved signature from before the last change (the owner approved it then, so it applies at once). Called again, it goes back one more step; the last five versions are kept.',
  inputSchema: { account: accountParam, name: z.string().optional().describe('Default "pro".') },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  handler: async (args, ctx) => {
    const signatures = store(ctx);
    const alias = aliasOf(ctx, args.account);
    const name = signatureName(args.name);
    const before = signatures.history(alias, name)[0];
    if (!before) throw new ToolInputError(signatures.active(alias, name) ? `"${name}" has no earlier version.` : `This account has no signature called "${name}".`);
    const restored = signatures.restore(alias, name, before.id)!;
    return jsonResult({ restored: true, ...describe(restored, ctx.config.baseUrl.origin) });
  },
});

export const gmailSignatureDelete = defineTool({
  name: 'gmail_signature_delete',
  title: 'Delete a saved signature',
  description: 'Deletes a saved signature with its earlier versions. Emails already sent keep theirs. Only when the user asks.',
  inputSchema: { account: accountParam, name: z.string().optional().describe('Default "pro".') },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  handler: async (args, ctx) => {
    const name = signatureName(args.name);
    const removed = store(ctx).remove(aliasOf(ctx, args.account), name);
    return jsonResult({ deleted: removed, note: removed ? undefined : `There was no signature called "${name}".` });
  },
});

export const signatureTools = [gmailSignatureSave, gmailSignatureList, gmailSignatureRestore, gmailSignatureDelete];
