/**
 * Website forms that write into a sheet (forms/store.ts): sheets_form_create
 * makes one and gives the address to put in the site's form, which works once
 * the owner approves it; sheets_form_list and sheets_form_manage follow them.
 * This replaces Apps Script web apps for the purpose: no code is published,
 * and each form can only append rows to its own tab.
 */
import * as z from 'zod';
import { MAX_FORMS, type FormConfig, type FormEndpoint, type FormField } from '../../forms/store.js';
import { HONEYPOT, prepareSheet } from '../../forms/submit.js';
import { accountParam, defineTool, jsonResult, ToolInputError, type ToolContext } from '../registry.js';
import { holdForOwner } from './approval-gate.js';
import { extractSpreadsheetId } from './sheets-a1.js';

const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

function aliasOf(ctx: ToolContext, account: string): string {
  const a = ctx.accounts.list().find((x) => x.alias === account || x.email.toLowerCase() === account.trim().toLowerCase());
  if (!a) throw new ToolInputError(`Unknown account "${account}": list_accounts gives the aliases.`);
  if (!a.services.includes('sheets')) throw new ToolInputError(`The account ${a.alias} does not grant Sheets: re-link it with Sheets on the admin page.`);
  return a.alias;
}

function store(ctx: ToolContext) {
  if (!ctx.forms) throw new ToolInputError('This server has no website forms.');
  return ctx.forms;
}

/** "https://atelier.example/contact" → "https://atelier.example". */
function originOf(value: string, what: string): string {
  let u: URL;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(value.trim()) ? value.trim() : `https://${value.trim()}`);
  } catch {
    throw new ToolInputError(`${what} is not a web address: "${value}".`);
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local)) || u.username || u.password || !(u.hostname.includes('.') || local)) {
    throw new ToolInputError(`${what} must be an https address of the site: "${value}".`);
  }
  return u.origin;
}

function describe(ctx: ToolContext, f: FormEndpoint, key?: string) {
  const c = f.config;
  return {
    id: f.id,
    account: f.account,
    name: c.name,
    status: f.status,
    ...(key ? { form_url: `${ctx.config.baseUrl.origin}/forms/${key}` } : {}),
    sites: c.origins,
    spreadsheet: c.spreadsheetTitle,
    spreadsheet_url: `https://docs.google.com/spreadsheets/d/${c.spreadsheetId}/edit`,
    sheet: c.sheet,
    fields: c.fields.map((x) => ({ name: x.name, column: x.label, type: x.type, required: x.required || undefined, options: x.options })),
    notify: c.notify,
    thank_you_url: c.thankYouUrl,
    entries: f.submissions,
    last_entry: f.lastAt ? new Date(f.lastAt).toISOString() : undefined,
  };
}

/** How to wire the site's form, for Claude to apply in the site's code. */
function howTo(url: string, c: FormConfig) {
  const inputs = c.fields.map((f) => `name="${f.name}"`).join(', ');
  return {
    html: `<form action="${url}" method="POST"> … inputs with ${inputs} … <input type="text" name="${HONEYPOT}" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px"> <button type="submit">…</button></form>`,
    fetch: `fetch("${url}", { method: "POST", body: new URLSearchParams(new FormData(form)) }).then(r => r.json()) // {ok:true} or {ok:false, error, fields}`,
    notes: [
      'Keep the hidden _gotcha field empty and invisible: robots fill it and are ignored.',
      `Only pages on ${c.origins.join(', ')} can send it (a page opened from a file or another site is refused).`,
      'A plain HTML form lands on the thank-you page (thank_you_url) or a short "Merci" page; with fetch, show your own message from the JSON.',
      'Several values of one name (checkboxes) are joined with commas. Files are not accepted.',
      'If the site sends Referrer-Policy no-referrer or same-origin, browsers hide its origin on plain form posts: use the fetch way there.',
    ],
  };
}

const fieldSchema = z.object({
  name: z.string().describe('The input\'s name attribute: letters, digits, _ or -, starting with a letter.'),
  label: z.string().max(60).optional().describe('Column header in the sheet (default: the name).'),
  type: z.enum(['text', 'long_text', 'email', 'phone', 'date', 'number', 'choice']).optional().describe('Checked on arrival (default text, up to 300 characters; long_text up to 5000).'),
  required: z.boolean().optional(),
  options: z.array(z.string().min(1).max(100)).max(50).optional().describe('For choice: the allowed answers.'),
});

export const sheetsFormCreate = defineTool({
  name: 'sheets_form_create',
  title: 'Connect a website form to a sheet',
  description:
    "Gives a website's form (booking, contact, newsletter) an address on this connector that adds each entry as a row to a tab of a Google Sheet, with the time it arrived, and can email the account about each one. Use it instead of an Apps Script web app: nothing to deploy, no code published, and the form can only append rows to its tab. " +
    'The tab is created if missing; its header gets a column per field (existing columns with the same header are reused, in their order). ' +
    'The result has form_url and how_to for the site\'s code, and approve_url: the form works once the user opens that link and approves it. Give them the link.',
  inputSchema: {
    account: accountParam.describe('Account that owns (or can edit) the spreadsheet.'),
    spreadsheet_id: z.string().min(1).describe('Spreadsheet id or URL (sheets_create makes a new one).'),
    sheet: z.string().min(1).max(100).describe('Tab for the entries, e.g. "Réservations".'),
    name: z.string().min(1).max(100).describe('What the form is, for the user: "Booking form, atelier-martin.example".'),
    fields: z.array(fieldSchema).min(1).max(30).describe('The inputs the form sends, in column order.'),
    sites: z.array(z.string().min(1)).min(1).max(5).describe('The site(s) whose pages send it: "https://atelier-martin.example" (with and without www if both are used; http://localhost for testing).'),
    notify: z.boolean().optional().describe('Email the account itself about each entry, with its answers (default true).'),
    thank_you_url: z.string().optional().describe('Page of the site to show after a plain HTML form is sent.'),
    date_column: z.string().max(60).optional().describe('Header of the arrival-time column (default "Date").'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  handler: async (args, ctx) => {
    const forms = store(ctx);
    if (forms.count() >= MAX_FORMS) throw new ToolInputError(`This server keeps at most ${MAX_FORMS} forms: remove one with sheets_form_manage first.`);
    const account = aliasOf(ctx, args.account);
    const spreadsheetId = extractSpreadsheetId(args.spreadsheet_id);
    const origins = [...new Set(args.sites.map((s, i) => originOf(s, `Site ${i + 1}`)))];
    const seen = new Set<string>();
    const fields: FormField[] = args.fields.map((f) => {
      const name = f.name.trim();
      if (!FIELD_NAME.test(name) || name === HONEYPOT) throw new ToolInputError(`"${f.name}" cannot be a field name: letters, digits, _ or -, starting with a letter.`);
      const label = (f.label ?? name).replace(/\s+/g, ' ').trim();
      if (seen.has(name.toLowerCase()) || seen.has(`label:${label.toLowerCase()}`)) throw new ToolInputError(`The field "${name}" (or its column) appears twice.`);
      seen.add(name.toLowerCase());
      seen.add(`label:${label.toLowerCase()}`);
      const type = f.type ?? (f.options?.length ? 'choice' : 'text');
      if (type === 'choice' && !f.options?.length) throw new ToolInputError(`The choice field "${name}" needs its options.`);
      return { name, label, type, required: f.required ?? false, ...(type === 'choice' ? { options: f.options } : {}) };
    });
    const dateColumn = (args.date_column ?? 'Date').trim() || 'Date';
    if (fields.some((f) => f.label.toLowerCase() === dateColumn.toLowerCase())) throw new ToolInputError(`A field's column is also called "${dateColumn}": rename one (date_column or the field's label).`);
    let thankYouUrl: string | undefined;
    if (args.thank_you_url?.trim()) {
      const u = new URL(args.thank_you_url.trim(), origins[0]);
      if (!origins.includes(u.origin)) throw new ToolInputError('thank_you_url must be a page of one of the sites.');
      thankYouUrl = u.toString();
    }
    // The spreadsheet must be there and editable by this account; its title is shown to the user.
    const info = await ctx.google.request<{ properties?: { title?: string } }>(account, 'sheets', { url: `/spreadsheets/${encodeURIComponent(spreadsheetId)}`, query: { fields: 'properties(title)' } });
    const config: FormConfig = {
      name: args.name.trim(),
      spreadsheetId,
      spreadsheetTitle: info.properties?.title ?? spreadsheetId,
      sheet: args.sheet.trim(),
      fields,
      dateColumn,
      origins,
      ...(thankYouUrl ? { thankYouUrl } : {}),
      notify: args.notify ?? true,
    };
    const { form, key } = forms.create(account, config, ctx.approvals ? 'pending' : 'active');
    const url = `${ctx.config.baseUrl.origin}/forms/${key}`;
    const held = holdForOwner(ctx, {
      account,
      summary: {
        action: 'Website form',
        from: ctx.accounts.get(account)?.email ?? account,
        intro: 'Claude set up a form address for a website: each entry sent from these sites becomes a row in this sheet. It can only add rows to this tab, nothing else. Turn it on if you asked for it.',
        fields: [
          ['Form', config.name],
          ['Sites', origins.join(', ')],
          ['Spreadsheet', config.spreadsheetTitle],
          ['Tab', config.sheet],
          ['Columns', [dateColumn, ...fields.map((f) => f.label)].join(' | ')],
          ['Email about each entry', config.notify ? 'yes, to this account' : 'no'],
        ],
      },
      action: { kind: 'form', id: form.id },
      done: 'Turn the form on',
      forTheUser: 'To turn on the website form, open: ',
      why: 'A form address writes into the user\'s sheet from the web, so the user turns it on.',
      extra: { form: describe(ctx, form, key), how_to: howTo(url, config) },
    });
    if (held) return held;
    await prepareSheet(ctx, account, config);
    return jsonResult({ form: describe(ctx, forms.byId(form.id)!, key), how_to: howTo(url, config) });
  },
});

export const sheetsFormList = defineTool({
  name: 'sheets_form_list',
  title: 'List website forms',
  description: 'Lists the website forms writing into sheets: sites, spreadsheet and tab, fields, status (pending approval, active, paused), how many entries arrived and the last one. The address itself is only shown when made or renewed (sheets_form_manage rotate).',
  inputSchema: { account: accountParam.optional() },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  handler: async (args, ctx) => {
    const forms = store(ctx);
    const account = args.account ? ctx.accounts.list().find((x) => x.alias === args.account || x.email.toLowerCase() === args.account!.toLowerCase())?.alias : undefined;
    const list = forms.list(account).map((f) => describe(ctx, f));
    return jsonResult({ forms: list, note: list.length ? undefined : 'No website form yet: sheets_form_create makes one.' });
  },
});

export const sheetsFormManage = defineTool({
  name: 'sheets_form_manage',
  title: 'Pause, resume, renew or remove a website form',
  description:
    'pause: the form answers that it is closed (nothing is written); resume: it works again; rotate: a new address replaces the old one (put the new form_url in the site: the old one stops at once), for when spam found it; delete: removes it (the sheet and its rows stay).',
  inputSchema: {
    id: z.string().min(1).describe('The form id from sheets_form_list.'),
    action: z.enum(['pause', 'resume', 'rotate', 'delete']),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  handler: async (args, ctx) => {
    const forms = store(ctx);
    const f = forms.byId(args.id);
    if (!f) throw new ToolInputError('No form has that id: sheets_form_list gives them.');
    if (args.action === 'delete') return jsonResult({ deleted: forms.remove(f.id) });
    if (f.status === 'pending') throw new ToolInputError('This form is still waiting for the user\'s approval: they turn it on with the link they were given.');
    if (args.action === 'rotate') {
      const key = forms.rotate(f.id)!;
      const url = `${ctx.config.baseUrl.origin}/forms/${key}`;
      return jsonResult({ form: describe(ctx, f, key), how_to: howTo(url, f.config), note: 'Update the site with the new form_url: the old address no longer works.' });
    }
    forms.setStatus(f.id, args.action === 'pause' ? 'paused' : 'active');
    return jsonResult({ form: describe(ctx, forms.byId(f.id)!) });
  },
});

export const formTools = [sheetsFormCreate, sheetsFormList, sheetsFormManage];
