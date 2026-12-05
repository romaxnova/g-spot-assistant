import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request, type Server } from 'node:http';
import { createApp, loggablePath } from '../app.js';
import { AuthStore } from '../auth/store.js';
import { ClientRegistry } from '../auth/clients.js';
import { ConnectorOAuthProvider } from '../auth/provider.js';
import { GoogleAuth } from '../google/oauth.js';
import { silentLogger } from '../log.js';
import { runTool } from '../mcp/server.js';
import { allTools } from '../mcp/tools/index.js';
import { runApproval } from '../mcp/tools/approval-run.js';
import { ApprovalStore } from '../security/approvals.js';
import { apiCalls, createTestContext, resultJson, type RecordedCall, type TestContext } from '../test-support.js';
import { FormStore } from './store.js';
import { cellText, checkAnswers, FormInputError } from './submit.js';

const tool = (name: string) => allTools.find((t) => t.name === name)!;
const SITE = 'https://atelier.example';

test('answers: required and typed fields checked, unknown ones dropped, nothing a spreadsheet would run', () => {
  const fields = [
    { name: 'nom', label: 'Nom', type: 'text' as const, required: true },
    { name: 'email', label: 'Email', type: 'email' as const, required: true },
    { name: 'tel', label: 'Téléphone', type: 'phone' as const, required: false },
    { name: 'service', label: 'Prestation', type: 'choice' as const, required: false, options: ['Relooking', 'Shopping'] },
    { name: 'message', label: 'Message', type: 'long_text' as const, required: false },
  ];
  const ok = checkAnswers(fields, { nom: ' =HYPERLINK("http://evil.example") ', email: 'a@b.example', tel: '+33 6 12 34 56 78 <script>', service: ['relooking', 'Shopping'], message: 'Bonjour,\r\nà bientôt', extra: 'ignored' });
  assert.deepEqual(ok, { nom: `'=HYPERLINK("http://evil.example")`, email: 'a@b.example', tel: '+33 6 12 34 56 78', service: 'Relooking, Shopping', message: 'Bonjour,\nà bientôt' });
  assert.equal(cellText('@SUM(1)'), "'@SUM(1)");
  assert.equal(cellText('-2+3'), "'-2+3");
  assert.equal(cellText('Marie'), 'Marie');
  assert.throws(
    () => checkAnswers(fields, { email: 'nope', service: 'Coiffure' }),
    (err: unknown) => err instanceof FormInputError && err.fields.join() === 'nom,email,service' && /Nom is required/.test(err.message),
  );
});

/* ---------- Through the web ---------- */

interface Sheet {
  exists: boolean;
  header: string[];
  rows: string[][];
}

let server: Server;
let base: string;
let ctx: TestContext & { approvals: ApprovalStore; forms: FormStore };
const sheet: Sheet = { exists: false, header: [], rows: [] };

function google(c: RecordedCall) {
  const p = decodeURIComponent(c.url.pathname);
  if (p === '/v4/spreadsheets/SHEET1' && c.method === 'GET') return { json: { properties: { title: 'Atelier' } } };
  if (p === "/v4/spreadsheets/SHEET1/values/Réservations!1:1" || p === "/v4/spreadsheets/SHEET1/values/'Réservations'!1:1") {
    if (c.method === 'GET') return sheet.exists ? { json: { values: sheet.header.length ? [sheet.header] : undefined } } : { status: 400, json: { error: { code: 400, message: 'Unable to parse range: Réservations!1:1', status: 'INVALID_ARGUMENT' } } };
    sheet.header = (c.json as { values: string[][] }).values[0]!;
    return { json: {} };
  }
  if (p === '/v4/spreadsheets/SHEET1:batchUpdate') {
    sheet.exists = true;
    return { json: {} };
  }
  if (p.startsWith('/v4/spreadsheets/SHEET1/values/') && p.endsWith(':append')) {
    sheet.rows.push((c.json as { values: string[][] }).values[0]!);
    return { json: { updates: { updatedRows: 1 } } };
  }
  if (c.method === 'POST' && p.endsWith('/messages/send')) return { json: { id: 'n1', threadId: 't' } };
  return undefined;
}

before(async () => {
  const plain = createTestContext({ google, config: { BASE_URL: 'http://localhost' } });
  ctx = Object.assign(plain, { approvals: new ApprovalStore(plain.db, [plain.config.encryptionKey]), forms: new FormStore(plain.db, [plain.config.encryptionKey]) });
  const config = ctx.config;
  const store = new AuthStore(ctx.db);
  const clients = new ClientRegistry(store, { allowedRedirectUris: config.allowedRedirectUris, cimdAllowedHosts: config.cimdAllowedHosts, dcrEnabled: config.dcrEnabled }, silentLogger);
  const provider = new ConnectorOAuthProvider(store, clients, { mcpUrl: config.mcpUrl, consentPath: '/consent', accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 86400 }, silentLogger);
  const googleAuth = new GoogleAuth({ clientId: 'id', clientSecret: 'secret', redirectUri: 'http://localhost/auth/google/callback' }, async () => new Response('{}'));
  const app = createApp({ config, log: silentLogger, accounts: ctx.accounts, store, clients, provider, googleAuth, googleClient: ctx.google, tools: allTools, followups: ctx.followups, approvals: ctx.approvals, forms: ctx.forms });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

after(() => server.close());

/** A browser's plain form post (fetch cannot send Sec-Fetch-Mode: navigate). */
function navigate(path: string, body: string, headers: Record<string, string>): Promise<{ status: number; location?: string }> {
  return new Promise((resolve, reject) => {
    const req = request(base + path, { method: 'POST', headers: { ...headers, 'sec-fetch-mode': 'navigate', 'content-length': Buffer.byteLength(body) } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, location: res.headers.location });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const post = (path: string, body: string, headers: Record<string, string>) => fetch(base + path, { method: 'POST', redirect: 'manual', headers, body });
const formHeaders = (ip: string, extra: Record<string, string> = {}) => ({ origin: SITE, 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip, ...extra });

test('a form: made by Claude, off until approved, then each entry from its site becomes a row, robots and other sites get nothing', async () => {
  const made = resultJson<{ held_for_approval: boolean; approve_url: string; form: { id: string; form_url: string; status: string }; how_to: { html: string } }>(
    await runTool(
      tool('sheets_form_create'),
      {
        account: 'me',
        spreadsheet_id: 'https://docs.google.com/spreadsheets/d/SHEET1/edit',
        sheet: 'Réservations',
        name: 'Booking form',
        fields: [
          { name: 'nom', label: 'Nom', required: true },
          { name: 'email', label: 'Email', type: 'email', required: true },
          { name: 'service', label: 'Prestation', options: ['Relooking', 'Shopping'] },
        ],
        sites: ['atelier.example/reserver'],
        thank_you_url: '/merci',
      },
      ctx,
    ),
  );
  assert.equal(made.held_for_approval, true);
  assert.equal(made.form.status, 'pending');
  assert.match(made.how_to.html, /name="_gotcha"/);
  const path = new URL(made.form.form_url).pathname;
  const closed = await post(path, 'nom=A&email=a%40b.example', formHeaders('10.0.0.1', { accept: 'application/json' }));
  assert.equal(closed.status, 503, 'off until approved');

  // The owner's tap: the tab is made with its header, the form turns on.
  const pending = ctx.approvals.byToken(made.approve_url.split('/').pop()!)!;
  assert.equal(pending.summary.doLabel, 'Turn the form on');
  assert.match(await runApproval(ctx, allTools, pending), /^The form is on/);
  assert.deepEqual(sheet.header, ['Date', 'Nom', 'Email', 'Prestation']);
  // The user reorders the columns and adds one of their own: rows follow the header as it is.
  sheet.header = ['Nom', 'Notes', 'Date', 'Email', 'Prestation'];

  // A plain HTML form from the site: a row, then the thank-you page.
  const sent = await navigate(path, 'nom=Marie+Durand&email=marie%40example.com&service=relooking&_gotcha=&admin=1', formHeaders('10.0.0.2'));
  assert.equal(sent.status, 303);
  assert.equal(sent.location, `${SITE}/merci`);
  assert.equal(sheet.rows.length, 1);
  const [nom, notes, date, email, service] = sheet.rows[0]!;
  assert.deepEqual([nom, notes, email, service], ['Marie Durand', '', 'marie@example.com', 'Relooking']);
  assert.match(date!, /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
  // The account is told, by an email to itself.
  const note = apiCalls(ctx).filter((c) => c.method === 'POST' && c.url.pathname.endsWith('/messages/send')).pop()!;
  const raw = Buffer.from((note.json as { raw: string }).raw, 'base64url').toString('utf8');
  assert.match(raw, /^To: me@example\.com/m);
  assert.match(raw, /Subject: New entry: Booking form/);

  // fetch() with JSON: CORS for the site, {ok:true}.
  const preflight = await fetch(base + path, { method: 'OPTIONS', headers: { origin: SITE, 'access-control-request-method': 'POST' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), SITE);
  const json = await post(path, JSON.stringify({ nom: 'Léa', email: 'lea@example.com' }), { origin: SITE, 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.3' });
  assert.deepEqual(await json.json(), { ok: true });
  assert.equal(json.headers.get('access-control-allow-origin'), SITE);
  // fetch() with FormData (multipart).
  const fd = new FormData();
  fd.set('nom', 'Zoé');
  fd.set('email', 'zoe@example.com');
  const multi = await fetch(base + path, { method: 'POST', headers: { origin: SITE, 'x-forwarded-for': '10.0.0.4' }, body: fd });
  assert.deepEqual(await multi.json(), { ok: true });
  assert.equal(sheet.rows.length, 3);

  // Refused: another site, a robot (thanked, nothing written), a missing answer.
  assert.equal((await post(path, 'nom=X&email=x%40y.example', formHeaders('10.0.0.5', { origin: 'https://evil.example' }))).status, 403);
  assert.equal((await post(path, 'nom=X&email=x%40y.example', { 'content-type': 'application/x-www-form-urlencoded' })).status, 403, 'no origin: not a browser on the site');
  const robot = await post(path, 'nom=Bot&email=bot%40y.example&_gotcha=http%3A%2F%2Fspam', formHeaders('10.0.0.6', { accept: 'application/json' }));
  assert.deepEqual(await robot.json(), { ok: true });
  const missing = await post(path, 'email=nope', formHeaders('10.0.0.7', { accept: 'application/json' }));
  assert.equal(missing.status, 400);
  assert.deepEqual(((await missing.json()) as { fields: string[] }).fields, ['nom', 'email']);
  assert.equal(sheet.rows.length, 3);

  // One visitor cannot flood it.
  const codes: number[] = [];
  for (let i = 0; i < 7; i++) codes.push((await post(path, `nom=N${i}&email=n${i}%40example.com`, formHeaders('10.0.0.8', { accept: 'application/json' }))).status);
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 200, 429]);

  // Paused, it answers that it is closed; a new address replaces the old one.
  await runTool(tool('sheets_form_manage'), { id: made.form.id, action: 'pause' }, ctx);
  assert.equal((await post(path, 'nom=A&email=a%40b.example', formHeaders('10.0.0.9', { accept: 'application/json' }))).status, 503);
  await runTool(tool('sheets_form_manage'), { id: made.form.id, action: 'resume' }, ctx);
  const rotated = resultJson<{ form: { form_url: string } }>(await runTool(tool('sheets_form_manage'), { id: made.form.id, action: 'rotate' }, ctx));
  assert.equal((await post(path, 'nom=A&email=a%40b.example', formHeaders('10.0.0.10', { accept: 'application/json' }))).status, 404);
  assert.equal((await post(new URL(rotated.form.form_url).pathname, 'nom=A&email=a%40b.example', formHeaders('10.0.0.10', { accept: 'application/json' }))).status, 200);
  const listed = resultJson<{ forms: { entries: number; form_url?: string }[] }>(await runTool(tool('sheets_form_list'), {}, ctx));
  assert.equal(listed.forms[0]!.entries, 10);
  assert.equal(listed.forms[0]!.form_url, undefined, 'the address is only shown when made');
});

test('sheets_form_create refuses what would be unsafe or unclear', async () => {
  const base = { account: 'me', spreadsheet_id: 'SHEET1', sheet: 'Réservations', name: 'F', fields: [{ name: 'nom' }] };
  for (const [args, re] of [
    [{ ...base, sites: ['http://atelier.example'] }, /https address/],
    [{ ...base, sites: [SITE], thank_you_url: 'https://evil.example/merci' }, /page of one of the sites/],
    [{ ...base, sites: [SITE], fields: [{ name: '_gotcha' }] }, /cannot be a field name/],
    [{ ...base, sites: [SITE], fields: [{ name: 'a', label: 'Date' }] }, /also called "Date"/],
    [{ ...base, sites: [SITE], fields: [{ name: 'c', type: 'choice' }] }, /needs its options/],
  ] as const) {
    const out = await runTool(tool('sheets_form_create'), args, ctx);
    assert.equal(out.isError, true, JSON.stringify(args));
    assert.match(out.content?.[0]?.type === 'text' ? out.content[0].text : '', re);
  }
});

test('form keys, approval tokens and picture ids stay out of the request logs', () => {
  assert.equal(loggablePath('/forms/AbCdEfGhIjKlMnOpQrStUvWx'), '/forms/:key');
  assert.equal(loggablePath('/approve/secret-token?x=1'), '/approve/:token');
  assert.equal(loggablePath('/sig/abcdefabcdefabcdefabcdef.png'), '/sig/:id');
});
