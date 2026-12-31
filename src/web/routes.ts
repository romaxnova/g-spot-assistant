/**
 * Browser routes: the landing page (with the remaining setup steps on a fresh
 * install), owner sign-in, consent screen for Claude, and the admin page where
 * Google accounts are linked, re-linked and removed, and the follow-up digest
 * is set up.
 */
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { IDENTITY_SCOPES, SERVICES, SERVICE_LABELS, type Config, type Service } from '../config.js';
import { ALIAS_RE, isService, scopesForServices, servicesFromScopes, type AccountStore } from '../accounts.js';
import { INVITE_TTL, type AuthStore } from '../auth/store.js';
import type { ConnectorOAuthProvider } from '../auth/provider.js';
import type { ClientRegistry } from '../auth/clients.js';
import { attachSession, clearSessionCookie, requireSameOrigin, setSessionCookie } from '../auth/session.js';
import { decodeIdToken, pkcePair, type GoogleAuth } from '../google/oauth.js';
import type { KeyShareHub } from '../keyshare/hub.js';
import type { KeyShareMember, MemberView } from '../keyshare/member.js';
import type { GoogleClient } from '../google/client.js';
import { DIGEST_LANGS, digestInbox, DigestSettingsError, WEEKDAYS, type DigestScheduler, type DigestSettings } from '../followups/digest.js';
import type { Logger } from '../log.js';
import { errorSummary } from '../log.js';
import { esc, fmtTime, page } from './html.js';
import { memoryReport } from '../memory.js';
import type { ApprovalStore, PendingApproval } from '../security/approvals.js';
import type { RecentRisk } from '../security/signals.js';
import type { SignatureStore } from '../signatures/store.js';
import type { FormStore } from '../forms/store.js';

export interface WebDeps {
  keyHub?: KeyShareHub;
  keyMember?: KeyShareMember;
  config: Config;
  accounts: AccountStore;
  store: AuthStore;
  clients: ClientRegistry;
  provider: ConnectorOAuthProvider;
  googleAuth: GoogleAuth;
  googleClient: GoogleClient;
  log: Logger;
  digest: DigestScheduler;
  /** First contacts waiting for the owner, and what runs one once approved. */
  approvals?: ApprovalStore;
  /** Open after a risky read; the admin page shows it and can close it. */
  recentRisk?: RecentRisk;
  /** Saved email signatures: their pictures are public at /sig/<id>.png, their previews owner-only. */
  signatures?: SignatureStore;
  /** Website forms: listed on the admin page, which can pause or resume them. */
  forms?: FormStore;
  runApproval?: (p: PendingApproval) => Promise<string>;
}

const OWNER_LINK_TTL = 15 * 60;
/** "Every day at 08:00", "Every Monday at 09:00". */
function scheduleText(s: Pick<DigestSettings, 'frequency' | 'weekday' | 'time'>): string {
  return s.frequency === 'weekly' ? `Every ${s.weekday[0]!.toUpperCase()}${s.weekday.slice(1)} at ${s.time}` : `Every day at ${s.time}`;
}

const DIGEST_LANG_LABELS: Record<(typeof DIGEST_LANGS)[number], string> = { en: 'English', fr: 'Français' };
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Only relative paths on this site may be used as a post-login destination. */
export function safeNext(v: unknown): string {
  const s = str(v);
  return /^\/(?!\/)[\w\-./?=&%+]*$/.test(s) && s.length < 512 ? s : '/admin';
}

function servicesCheckboxes(checked: readonly Service[]): string {
  return SERVICES.map(
    (s) => `<label><input type="checkbox" name="services" value="${s}"${checked.includes(s) ? ' checked' : ''}> ${esc(SERVICE_LABELS[s])}</label>`,
  ).join('');
}

function contact(config: Config): string {
  return config.ownerEmails.map((e) => `<a href="mailto:${esc(e)}">${esc(e)}</a>`).join(', ');
}

export function privacyPolicy(config: Config): string {
  return `<div class="card">
<p>${esc(config.serverName)} is a private, single-owner service. It connects the owner's Claude assistant to Google accounts that their owners have explicitly linked. It is not offered to the public.</p>
<h2>What is accessed</h2>
<p>For each linked Google account, only the services chosen when it was linked: Gmail, Google Calendar, Google Sheets and/or Google Drive, plus the account's email address to confirm who signed in. Data is read or changed only when the owner's Claude assistant asks for it.</p>
<h2>What is stored</h2>
<p>The linked account's email address, the list of granted services, and an encrypted Google refresh token. No email, calendar, spreadsheet or file content is stored, and none is written to logs.</p>
<h2>Where data goes</h2>
<p>Content fetched from Google is passed only to the owner's Claude assistant (Anthropic) to answer the owner's request. It is never sold, shared with anyone else, or used for advertising or model training by this service.</p>
<p>Use of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>
<h2>Revoking access</h2>
<p>An account owner can revoke access at any time at <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>. The service owner can also unlink an account, which deletes its stored token and revokes it at Google.</p>
<h2>Contact</h2>
<p>${contact(config)}</p></div>`;
}

/** Google Cloud pages the setup steps open, each at the step it is needed for. */
const GCP = {
  project: 'https://console.cloud.google.com/projectcreate',
  // One link enables the four APIs at once (Google's "enable APIs" flow).
  apis: 'https://console.cloud.google.com/flows/enableapi?apiid=gmail.googleapis.com,calendar-json.googleapis.com,sheets.googleapis.com,drive.googleapis.com',
  consent: 'https://console.cloud.google.com/auth/overview',
  branding: 'https://console.cloud.google.com/auth/branding',
  audience: 'https://console.cloud.google.com/auth/audience',
  client: 'https://console.cloud.google.com/auth/clients/create',
};

/** A value to paste somewhere: one tap selects all of it (no script, the pages run under a strict CSP). */
const pick = (v: string) => `<code class="pick">${esc(v)}</code>`;

/** The address Google sends sign-ins back to; whoever owns the Google key must allow it. */
export function redirectUri(config: Config): string {
  return `${config.baseUrl.origin}/auth/google/callback`;
}

/** For a server set up with a Google key someone shared: what to send them so that sign-in works. */
export function sharedKeyNote(config: Config): string {
  if (config.googleFromKeyServer) return `<p class="muted">Google sign-in uses the key ${esc(config.sharedKeyOwner)} shares from ${esc(config.sharedKeyServer?.hostname ?? '')}.</p>`;
  return `<p class="muted">Using a Google key that someone shared with you? Send them this server's two addresses, to add to their Google Cloud client: redirect URI ${pick(redirectUri(config))} and authorized domain ${pick(config.baseUrl.hostname)}.</p>`;
}

/** What is left to do on a fresh install, with this server's own addresses filled in. */
export function setupSteps(config: Config, asked?: MemberView): string {
  const origin = config.baseUrl.origin;
  const guide = config.sourceUrl.startsWith('https://github.com/') ? `${config.sourceUrl}/blob/main/docs/SETUP.md` : config.sourceUrl;
  return `<div class="alert warn">Almost there: Google sign-in is not set up yet.</div>
${asked ? keyRequestCard(asked) : ''}<div class="card"><h2>${asked ? 'Or: someone sent you the two values of a Google key?' : 'Someone gave you a shared Google key?'}</h2>
<p>Put the two values in this server's <strong>Variables</strong> as <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> (on Railway: the service, then Variables, then deploy), and send the person who gave them this redirect URI ${pick(redirectUri(config))} and authorized domain ${pick(config.baseUrl.hostname)}. Then skip to the last two steps below.</p></div>
<div class="card"><h2>Finish the setup with your own Google key</h2><p class="muted">About 10 minutes, free. Each link opens the right Google Cloud page; tap a grey value once to select it, then copy.</p><ol>
<li><a href="${GCP.project}">Create a project</a> (any name), and make sure it is the one selected in the top bar.</li>
<li><a href="${GCP.apis}">Enable the four APIs</a> (Gmail, Calendar, Sheets, Drive) in one click: <strong>Next</strong>, then <strong>Enable</strong>.</li>
<li><a href="${GCP.consent}">Consent screen</a> → <strong>Get started</strong>: any app name, your email, audience <strong>External</strong>, then <strong>Create</strong>.</li>
<li><a href="${GCP.branding}">Branding</a>: no logo (a logo forces Google's review). Fill in home page ${pick(`${origin}/`)} · privacy policy ${pick(`${origin}/privacy`)} · terms ${pick(`${origin}/terms`)} · authorized domain ${pick(config.baseUrl.hostname)}, then <strong>Save</strong>.</li>
<li><a href="${GCP.audience}">Audience</a> → <strong>Publish app</strong> → <strong>Confirm</strong>, so it reads <strong>In production</strong> (in Testing, Google ends every link after 7 days). Do not ask for verification.</li>
<li><a href="${GCP.client}">Create an OAuth client</a>: type <strong>Web application</strong>, authorized redirect URI ${pick(redirectUri(config))}, then <strong>Create</strong>. Copy the client ID and the client secret.</li>
<li>Put them in this server's environment variables <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> (on Railway: the service's <strong>Variables</strong> tab), and let the server restart.</li>
<li>Come back here, open the admin page and sign in with the owner's Google account (the one in <code>OWNER_EMAILS</code>), then link your Google accounts.</li>
<li>In Claude (Settings → Connectors → Add custom connector), paste ${pick(config.mcpUrl.href)}.</li>
</ol><p class="muted">Every step in detail: the <a href="${esc(guide)}">setup guide</a>.</p></div>`;
}

/** Asking the key owner's server for its Google key: the button, then the code to send them. */
export function keyRequestCard(v: MemberView): string {
  const owner = esc(v.owner);
  const ask = (label: string) => `<form method="post" action="/setup/key-request"><label>Your name, so ${owner} knows who is asking<br><input type="text" name="name" required maxlength="60" value="${esc(v.name ?? '')}"></label><p><button class="primary" type="submit">${label}</button></p></form>`;
  if (v.status === 'pending') {
    return `<div class="card"><h2>Waiting for ${owner}</h2><p>Send ${owner} this code, so they know the request is yours:</p><p><strong style="font-size:1.6em;letter-spacing:.08em">${esc(v.checkCode ?? '')}</strong></p>
<p class="muted">Once ${owner} approves it, this server starts using the key by itself within a minute: reload this page then. Nothing else to copy or paste.</p>
<details><summary class="muted">Ask again</summary>${ask('Send a new request')}</details></div>`;
  }
  const why =
    v.status === 'declined' ? `<div class="alert warn">${owner} declined the request. Check with them, then ask again.</div>`
    : v.status === 'removed' ? `<div class="alert warn">${owner} no longer shares the key with this server. Check with them, then ask again.</div>`
    : v.status === 'error' && v.error ? `<div class="alert error">${esc(v.error)}</div>` : '';
  return `<div class="card"><h2>Use ${owner}'s Google key (2 minutes)</h2>${why}<p>The quickest way: ${owner} shares their Google key with your server. Press the button, then send ${owner} the code that appears. No Google Cloud, nothing to copy.</p>${ask(`Ask ${owner} for the key`)}</div>`;
}

export function termsOfService(config: Config): string {
  return `<div class="card">
<p>${esc(config.serverName)} is a private tool run by its owner for personal use. Only the owner and people who have agreed to link their own Google account use it.</p>
<p>By linking a Google account you allow the owner's Claude assistant to read and act on the services you granted, on the owner's instructions. You can revoke this at any time at <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>.</p>
<p>The service is provided as is, without warranty. See the <a href="/privacy">privacy policy</a> for how data is handled.</p>
<p>Contact: ${contact(config)}</p></div>`;
}

export function createWebRouter(d: WebDeps): Router {
  const r = Router();
  const secure = d.config.baseUrl.protocol === 'https:';
  const form = express.urlencoded({ extended: false, limit: '16kb' });
  const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false });
  const adminUrl = `${d.config.baseUrl.origin}/admin`;

  r.use(attachSession(d.store));
  r.use(requireSameOrigin(d.config.baseUrl.origin));
  r.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const fail = (res: Response, status: number, message: string, signedInAs?: string) =>
    res.status(status).send(page({ title: status >= 500 ? 'Something went wrong' : 'Cannot continue', body: `<div class="alert error">${esc(message)}</div><p><a href="/admin">Back to admin</a></p>`, signedInAs }));

  const GOOGLE_MISSING = 'Google sign-in is not set up yet: this server needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in its environment variables. The home page shows how to finish the setup.';
  const requireGoogle = (req: Request, res: Response, next: NextFunction) => {
    if (d.config.googleConfigured) return next();
    fail(res, 503, GOOGLE_MISSING, req.session?.email);
  };

  const requireOwner = (req: Request, res: Response, next: NextFunction) => {
    if (req.session) return next();
    if (req.method === 'GET') {
      res.redirect(302, `/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
      return;
    }
    fail(res, 403, 'Your session has expired. Sign in again.');
  };

  // ---- Public landing: until Google sign-in is set up, the steps that finish the setup ----
  r.get('/', (req, res) => {
    res.send(
      page({
        title: d.config.serverName,
        body: `${storageBanner()}${d.config.googleConfigured ? sharedKeyNote(d.config) : setupSteps(d.config, d.keyMember?.view())}<p class="muted">Private remote MCP server. MCP endpoint: <code>${esc(d.config.mcpUrl.href)}</code></p><p><a class="btn" href="/admin">Open admin</a></p><p class="muted"><a href="/privacy">Privacy policy</a> · <a href="/terms">Terms of service</a></p>`,
        signedInAs: req.session?.email,
      }),
    );
  });

  // ---- Public legal pages (linked from Google's OAuth consent screen) ----
  r.get('/privacy', (_req, res) => {
    res.send(page({ title: 'Privacy policy', body: privacyPolicy(d.config) }));
  });
  r.get('/terms', (_req, res) => {
    res.send(page({ title: 'Terms of service', body: termsOfService(d.config) }));
  });

  // ---- Owner sign-in (Google, allow-listed emails) ----
  r.get('/admin/login', limiter, (req, res) => {
    if (req.session) return res.redirect(302, safeNext(req.query['next']));
    const next = safeNext(req.query['next']);
    res.send(
      page({
        title: 'Sign in',
        body: `${googleBanner()}<div class="card"><p>Sign in with the <strong>owner's</strong> Google account (listed in <code>OWNER_EMAILS</code>).</p><p class="muted">Other Google accounts are not signed in here: the owner connects them afterwards with <strong>Link an account</strong> on the admin page.</p>
<form method="post" action="/admin/login/start"><input type="hidden" name="next" value="${esc(next)}"><button class="primary" type="submit">Sign in with Google</button></form></div>`,
      }),
    );
  });

  r.post('/admin/login/start', limiter, requireGoogle, form, (req, res) => {
    const next = safeNext(req.body?.next);
    const pkce = pkcePair();
    const state = d.store.createGoogleState('login', { next, pkce: pkce.verifier });
    res.redirect(302, d.googleAuth.buildAuthUrl({ scopes: [...IDENTITY_SCOPES], state, offline: false, codeChallenge: pkce.challenge }));
  });

  r.post('/admin/logout', (req, res) => {
    if (req.session) d.store.revokeSession(req.session.id);
    clearSessionCookie(res, secure);
    res.redirect(302, '/');
  });

  // ---- Google callback: finishes both the owner sign-in and the account-link flows ----
  r.get('/auth/google/callback', limiter, async (req, res) => {
    // A sign-in that came through the key owner's relay carries that server's prefix ("<id>.<state>").
    const stateParam = str(req.query['state']).split('.').pop() ?? '';
    const st = stateParam ? d.store.consumeGoogleState(stateParam) : undefined;
    if (!st) {
      d.log.warn('google callback refused', { reason: 'unknown_or_expired_state' });
      return fail(res, 400, 'This Google sign-in has expired or was already used. Start again.', req.session?.email);
    }
    const error = str(req.query['error']);
    const code = str(req.query['code']);
    if (error || !code) {
      d.log.warn('google callback refused', { purpose: st.purpose, reason: error || 'no_code' });
      return fail(res, 400, error === 'access_denied' ? 'Google sign-in was cancelled.' : `Google returned an error (${error || 'no code'}).`, req.session?.email);
    }
    let tokens;
    try {
      tokens = await d.googleAuth.exchangeCode(code, str(st.payload['pkce']) || undefined);
    } catch (err) {
      d.log.warn('google code exchange failed', { error: errorSummary(err) });
      return fail(res, 502, 'Could not complete the exchange with Google. Check GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and the redirect URI, then try again.', req.session?.email);
    }
    let claims;
    try {
      if (!tokens.id_token) throw new Error('no id_token');
      claims = decodeIdToken(tokens.id_token, d.config.google.clientId);
    } catch (err) {
      d.log.warn('google id token invalid', { error: errorSummary(err) });
      return fail(res, 400, 'Google did not return a valid identity token.', req.session?.email);
    }
    const email = (claims.email ?? '').toLowerCase();
    if (!email || claims.email_verified === false) return fail(res, 400, 'Google did not return a verified email address.', req.session?.email);

    if (st.purpose === 'login') {
      if (!d.config.ownerEmails.includes(email)) {
        d.log.warn('owner sign-in refused: email not allow-listed');
        return fail(
          res,
          403,
          `${email} is not an owner of this server, so it cannot sign in here. To connect another Google account, sign in with the owner's account and use "Link an account" on the admin page.`,
        );
      }
      const id = d.store.createSession(email);
      setSessionCookie(res, id, secure);
      d.log.info('owner signed in');
      return res.redirect(302, safeNext(st.payload['next']));
    }

    // purpose === 'link'
    const linkToken = str(st.payload['linkToken']);
    const link = linkToken ? d.store.getLinkRequest(linkToken) : undefined;
    if (!link || link.usedAt) {
      d.log.warn('account link refused', { reason: 'link_request_expired_or_used' });
      return fail(res, 400, 'This link request has expired or was already used. Create a new one from the admin page.', req.session?.email);
    }
    if (!tokens.refresh_token) {
      d.log.warn('account link refused', { alias: link.alias, reason: 'no_refresh_token' });
      return fail(res, 400, 'Google did not return a refresh token. Remove this app at https://myaccount.google.com/permissions for that Google account, then try the link again.', req.session?.email);
    }
    if (link.expectedEmail && link.expectedEmail !== email) {
      d.log.warn('account link refused', { alias: link.alias, reason: 'unexpected_email' });
      await d.googleAuth.revoke(tokens.refresh_token);
      return fail(res, 400, `You signed in as ${email}, but this link is for ${link.expectedEmail}. Pick the right Google account and try again.`, req.session?.email);
    }
    const grantedScopes = (tokens.scope ?? '').split(' ').filter(Boolean);
    const granted = servicesFromScopes(grantedScopes);
    const missing = link.services.filter((s) => !granted.includes(s));
    d.accounts.upsertLinked({
      alias: link.alias,
      email,
      googleSub: claims.sub,
      label: link.label,
      refreshToken: tokens.refresh_token,
      grantedScopes,
      requestedServices: link.services,
    });
    d.store.markLinkRequestUsed(linkToken);
    d.googleClient.forget(link.alias);
    d.log.info('account linked', { alias: link.alias, services: granted.join(','), missing: missing.join(',') || null });
    const missingNote = missing.length
      ? `<div class="alert warn">Google did not grant: ${missing.map((s) => esc(SERVICE_LABELS[s])).join(', ')}. The consent screen lets you untick permissions; re-link and keep them all ticked if you need them.</div>`
      : '';
    res.send(
      page({
        title: 'Account linked',
        body: `<div class="alert">Linked <strong>${esc(link.alias)}</strong> (${esc(email)}) with: ${granted.map((s) => esc(SERVICE_LABELS[s])).join(', ') || 'no services'}.</div>${missingNote}<p>${
          req.session ? '<a href="/admin">Back to admin</a>' : 'You can close this window.'
        }</p>`,
        signedInAs: req.session?.email,
      }),
    );
  });

  // ---- Admin page ----
  r.get('/admin', requireOwner, (req, res) => {
    const accounts = d.accounts.list();
    const invites = d.store.listPendingLinkRequests().filter((l) => l.mode === 'invite');
    const families = d.store.listTokenFamilies();
    const msg = str(req.query['msg']);
    const hidden = (a: { requestedServices: Service[] }) => a.requestedServices.map((s) => `<input type="hidden" name="services" value="${s}">`).join('');
    const accountCards = accounts
      .map((a) => {
        const status = a.status === 'ok' ? '<span class="badge">ok</span>' : `<span class="badge warn">needs re-link</span>${a.statusDetail ? ` <span class="muted">${esc(a.statusDetail)}</span>` : ''}`;
        return `<div class="item">
<div class="item-head"><strong>${esc(a.alias)}</strong> ${status}</div>
<div class="muted">${esc(a.email)}${a.label ? ` · ${esc(a.label)}` : ''}</div>
<div>Grants: ${a.services.map((s) => esc(SERVICE_LABELS[s])).join(', ') || '<span class="muted">nothing</span>'}</div>
<div class="muted">Last used: ${fmtTime(a.lastUsedAt)}</div>
<div class="row">
<form class="inline" method="post" action="/admin/link"><input type="hidden" name="alias" value="${esc(a.alias)}"><input type="hidden" name="mode" value="now">${hidden(a)}<button type="submit">Re-link (I sign in)</button></form>
<form class="inline" method="post" action="/admin/link"><input type="hidden" name="alias" value="${esc(a.alias)}"><input type="hidden" name="mode" value="invite">${hidden(a)}<button type="submit">Re-link (invite owner)</button></form>
<form class="inline" method="post" action="/admin/unlink"><input type="hidden" name="alias" value="${esc(a.alias)}"><button class="danger" type="submit">Unlink…</button></form>
</div></div>`;
      })
      .join('');
    const inviteCards = invites
      .map(
        (l) => `<div class="item"><div class="item-head"><strong>${esc(l.alias)}</strong> <span class="muted">expires ${fmtTime(l.expiresAt)}</span></div>
<div>${l.services.map((s) => esc(SERVICE_LABELS[s])).join(', ')} · ${l.expectedEmail ? esc(l.expectedEmail) : 'any Google account'}</div>
<form class="inline" method="post" action="/admin/cancel-invite"><input type="hidden" name="alias" value="${esc(l.alias)}"><button type="submit">Cancel invite</button></form></div>`,
      )
      .join('');
    const familyCards = families
      .map(
        (f) => `<div class="item"><div class="item-head"><strong>${esc(f.subjectEmail)}</strong></div><div class="muted">Client: <code>${esc(f.clientId)}</code></div><div class="muted">Since ${fmtTime(f.createdAt)} · refresh valid until ${fmtTime(f.refreshExpiresAt)}</div></div>`,
      )
      .join('');
    res.send(
      page({
        title: `${d.config.serverName} — admin`,
        signedInAs: req.session!.email,
        body: `${storageBanner()}${msg ? `<div class="alert">${esc(msg)}</div>` : ''}
<p class="muted">MCP endpoint for claude.ai: <code>${esc(d.config.mcpUrl.href)}</code></p>
<h2>Linked accounts</h2>
<div class="card">${accounts.length ? accountCards : '<p class="muted">No accounts linked yet.</p>'}
<p class="muted">Re-linking keeps previously granted services (Google incremental authorization). To drop a service, unlink and link again.</p></div>
<h2>Link an account</h2>
<div class="card"><form method="post" action="/admin/link">
<label>Alias (short name Claude will use, e.g. <code>me</code>, <code>work</code>, <code>partner</code>)<br><input type="text" name="alias" required pattern="[a-z0-9][a-z0-9_-]{0,31}" placeholder="me"></label>
<label>Label (optional note)<br><input type="text" name="label" maxlength="80" placeholder="Personal account"></label>
<label>Expected Google email (optional; the link only accepts this account)<br><input type="email" name="expected_email" placeholder="someone@gmail.com"></label>
<p>Services to grant:</p>${servicesCheckboxes(['gmail'])}
<p>Who signs in?</p>
<label><input type="radio" name="mode" value="now" checked> I sign in to that Google account now</label>
<label><input type="radio" name="mode" value="invite"> Create an invite link (valid 7 days) for the account owner to open on their own device</label>
<p><button class="primary" type="submit">Continue</button></p></form></div>
${invites.length ? `<h2>Pending invite links</h2><div class="card">${inviteCards}</div>` : ''}
<h2>Follow-up digest</h2>
${digestCard()}
${approvalsCard()}
${signaturesCard()}
${formsCard()}
<h2>Claude connections</h2>
<div class="card">${families.length ? familyCards : '<p class="muted">No Claude client is connected yet. Add this server as a custom connector in claude.ai.</p>'}
<form method="post" action="/admin/revoke-claude"><p><button class="danger" type="submit">Disconnect all Claude sessions</button> <span class="muted">Claude will have to sign in again. Use this if a device is lost.</span></p></form></div>
${d.keyHub ? `<h2>Shared Google key</h2>${keyHubCard(d.keyHub)}` : ''}
<h2>Server</h2>
${serverCard()}`,
      }),
    );
  });

  // ---- Daily follow-up digest: settings, and "Send now" ----
  /** Linked accounts that grant Gmail (the digest reads and is delivered through Gmail). */
  const gmailAliases = () => d.accounts.list().filter((a) => a.services.includes('gmail')).map((a) => a.alias);

  function digestCard(): string {
    const s = d.digest.settings.get();
    const gmail = gmailAliases();
    const deliverTo = digestInbox(d.accounts, s);
    const relink = !!deliverTo && d.accounts.get(deliverTo)?.status === 'needs_relink';
    const badge = s.enabled ? '<span class="badge">on</span>' : '<span class="badge warn">off</span>';
    const reads = s.accounts.length ? s.accounts.map(esc).join(', ') : 'every linked Gmail account';
    const last = s.last_run_at ? `${fmtTime(Math.floor(s.last_run_at / 1000))}${s.last_status ? ` · ${esc(s.last_status)}` : ''}` : 'never';
    const checkboxes = gmail
      .map((a) => `<label><input type="checkbox" name="accounts" value="${esc(a)}"${s.accounts.includes(a) ? ' checked' : ''}> ${esc(a)}</label>`)
      .join('');
    const options = gmail.map((a) => `<option value="${esc(a)}"${a === deliverTo ? ' selected' : ''}>${esc(a)}</option>`).join('');
    const langs = DIGEST_LANGS.map((l) => `<option value="${l}"${l === s.lang ? ' selected' : ''}>${esc(DIGEST_LANG_LABELS[l])}</option>`).join('');
    const days = WEEKDAYS.map((w) => `<option value="${w}"${w === s.weekday ? ' selected' : ''}>${w[0]!.toUpperCase()}${w.slice(1)}</option>`).join('');
    const often = `<option value="daily"${s.frequency === 'daily' ? ' selected' : ''}>Every day</option><option value="weekly"${s.frequency === 'weekly' ? ' selected' : ''}>Once a week</option>`;
    return `<div class="card">
<div class="item-head">${badge} <span>${esc(scheduleText(s).replace(/ at \d\d:\d\d$/, ''))} at <strong>${esc(s.time)}</strong> (${esc(s.timezone)}), into the inbox of <strong>${esc(deliverTo ?? '—')}</strong></span></div>
<p class="muted">Reads ${reads}. Last run: ${last}.</p>
<p class="muted">A "Follow-ups" email put straight into the inbox (nothing is sent to anyone): items ready to act on, people waiting for a reply, unsent drafts, quote requests and mail still unanswered. No email when there is nothing to report; each new one archives the previous one.</p>
${gmail.length ? '' : '<div class="alert warn">Link an account with Gmail first: the digest is read from and delivered to Gmail.</div>'}${
      s.deliver_to && !gmail.includes(s.deliver_to) ? `<div class="alert warn"><strong>${esc(s.deliver_to)}</strong> is no longer linked with Gmail: choose another inbox below and save.</div>` : ''
    }${relink ? `<div class="alert warn"><strong>${esc(deliverTo)}</strong> needs to be re-linked: no digest is delivered until it is (re-link it above, or choose another inbox below).</div>` : ''}
<form method="post" action="/admin/digest">
<label><input type="checkbox" name="enabled" value="on"${s.enabled ? ' checked' : ''}> Send the digest</label>
<label>How often<br><select name="frequency">${often}</select></label>
<label>Day (once a week)<br><select name="weekday">${days}</select></label>
<label>Time<br><input type="time" name="time" value="${esc(s.time)}" required></label>
<label>Time zone<br><input type="text" name="timezone" value="${esc(s.timezone)}" placeholder="Europe/Paris" maxlength="64"></label>
<label>Language<br><select name="lang">${langs}</select></label>
${gmail.length ? `<p>Accounts to read (none ticked: all of them):</p>${checkboxes}<label>Deliver to<br><select name="deliver_to">${options}</select></label>` : ''}
<p><button class="primary" type="submit">Save digest settings</button></p></form>
<form method="post" action="/admin/digest/send"><p><button type="submit">Send now</button> <span class="muted">Puts a digest in the inbox now, even when all is clear, to see what it looks like; once the time has passed on a digest day, it stands in for that day's one.</span></p></form></div>`;
  }

  r.post('/admin/digest', requireOwner, form, (req, res) => {
    const gmail = new Set(gmailAliases());
    const raw = req.body?.accounts;
    const accounts = (Array.isArray(raw) ? raw : raw ? [raw] : []).map(String);
    const unknown = accounts.find((a) => !gmail.has(a));
    if (unknown !== undefined) return fail(res, 400, `"${unknown.slice(0, 40)}" is not a linked account with Gmail.`, req.session!.email);
    const deliverTo = str(req.body?.deliver_to).trim();
    if (deliverTo && !gmail.has(deliverTo)) return fail(res, 400, `"${deliverTo.slice(0, 40)}" is not a linked account with Gmail.`, req.session!.email);
    let saved;
    try {
      saved = d.digest.settings.update({
        enabled: str(req.body?.enabled) === 'on',
        frequency: str(req.body?.frequency) || undefined,
        weekday: str(req.body?.weekday) || undefined,
        time: str(req.body?.time),
        timezone: str(req.body?.timezone),
        lang: str(req.body?.lang),
        accounts,
        deliver_to: deliverTo || null,
      });
    } catch (err) {
      if (err instanceof DigestSettingsError) return fail(res, 400, err.message, req.session!.email);
      throw err;
    }
    d.log.info('followup digest settings saved', { enabled: saved.enabled, accounts: saved.accounts.length });
    const msg = saved.enabled ? `Digest on: ${scheduleText(saved).toLowerCase()} (${saved.timezone})` : 'Digest off';
    res.redirect(302, '/admin?msg=' + encodeURIComponent(msg));
  });

  r.post('/admin/digest/send', requireOwner, form, async (_req, res) => {
    const outcome = await d.digest.runNow();
    const msg =
      outcome.status === 'delivered'
        ? `Digest put in the ${outcome.alias} inbox (${outcome.items} item${outcome.items === 1 ? '' : 's'})`
        : outcome.status === 'busy'
          ? 'A digest is being prepared right now: try again in a minute.'
          : outcome.status === 'failed'
            ? `Digest not delivered (${outcome.error}). Check the linked accounts, then try again.`
            : 'Nothing to report';
    res.redirect(302, '/admin?msg=' + encodeURIComponent(msg));
  });

  // ---- Start a link (owner signs in now, or create an invite link) ----
  r.post('/admin/link', requireOwner, requireGoogle, form, (req, res) => {
    const alias = str(req.body?.alias).trim().toLowerCase();
    if (!ALIAS_RE.test(alias)) return fail(res, 400, 'Alias must be 1-32 characters: lowercase letters, digits, - or _.', req.session!.email);
    const raw = req.body?.services;
    const services = (Array.isArray(raw) ? raw : raw ? [raw] : []).map(String).filter(isService);
    if (services.length === 0) return fail(res, 400, 'Pick at least one service.', req.session!.email);
    const mode = str(req.body?.mode) === 'invite' ? 'invite' : 'owner';
    const label = str(req.body?.label).trim().slice(0, 80) || null;
    const existing = d.accounts.get(alias);
    const expectedEmail = (str(req.body?.expected_email).trim().toLowerCase() || existing?.email || null)?.slice(0, 200) ?? null;
    const token = d.store.createLinkRequest(
      { alias, services, label, expectedEmail, mode, createdBy: req.session!.email },
      mode === 'invite' ? INVITE_TTL : OWNER_LINK_TTL,
    );
    if (mode === 'owner') return res.redirect(302, startGoogleLink(token, services, expectedEmail));
    const url = `${d.config.baseUrl.origin}/link/${token}`;
    res.send(
      page({
        title: 'Invite link created',
        signedInAs: req.session!.email,
        body: `<div class="card"><p>Send this link to the owner of the Google account. It works once and expires in 7 days.</p><pre>${esc(url)}</pre>
<p class="muted">They will see what is being requested (<strong>${esc(alias)}</strong>: ${services.map((s) => esc(SERVICE_LABELS[s])).join(', ')}) and sign in with Google.${
          expectedEmail ? ` Only <strong>${esc(expectedEmail)}</strong> is accepted.` : ''
        }</p><p><a href="/admin">Back to admin</a></p></div>`,
      }),
    );
  });

  function startGoogleLink(linkToken: string, services: Service[], loginHint: string | null): string {
    const pkce = pkcePair();
    const state = d.store.createGoogleState('link', { linkToken, pkce: pkce.verifier });
    return d.googleAuth.buildAuthUrl({
      codeChallenge: pkce.challenge,
      scopes: [...IDENTITY_SCOPES, ...scopesForServices(services)],
      state,
      offline: true,
      includeGrantedScopes: true,
      loginHint: loginHint ?? undefined,
    });
  }

  // ---- Invite link, opened by the account owner ----
  r.get('/link/:token', limiter, (req, res) => {
    const token = str(req.params['token']);
    const link = d.store.getLinkRequest(token);
    if (!link || link.usedAt) return fail(res, 404, 'This invite link is invalid, expired or already used.');
    res.send(
      page({
        title: 'Connect your Google account',
        body: `<div class="card"><p><strong>${esc(link.createdBy)}</strong> asks to connect your Google account to their Claude assistant under the name <strong>${esc(link.alias)}</strong>, with access to:</p>
<ul>${link.services.map((s) => `<li>${esc(SERVICE_LABELS[s])}</li>`).join('')}</ul>
${link.expectedEmail ? `<p>Sign in as <strong>${esc(link.expectedEmail)}</strong>.</p>` : ''}
<p class="muted">You sign in on Google's own page; this server never sees your password. It stores an encrypted access grant that you can revoke at any time at myaccount.google.com → Security → Third-party access.</p>
<form method="post" action="/link/${esc(token)}/start"><button class="primary" type="submit">Continue with Google</button></form></div>`,
      }),
    );
  });

  r.post('/link/:token/start', limiter, requireGoogle, form, (req, res) => {
    const token = str(req.params['token']);
    const link = d.store.getLinkRequest(token);
    if (!link || link.usedAt) return fail(res, 404, 'This invite link is invalid, expired or already used.');
    res.redirect(302, startGoogleLink(token, link.services, link.expectedEmail));
  });

  r.post('/admin/cancel-invite', requireOwner, form, (req, res) => {
    const alias = str(req.body?.alias);
    d.store.deleteLinkRequestsForAlias(alias);
    res.redirect(302, '/admin?msg=' + encodeURIComponent(`Cancelled pending links for ${alias}`));
  });

  // ---- Unlink (two-step confirmation, revokes the grant at Google) ----
  r.post('/admin/unlink', requireOwner, form, async (req, res) => {
    const alias = str(req.body?.alias);
    const account = d.accounts.get(alias);
    if (!account) return fail(res, 404, 'No such account.', req.session!.email);
    if (str(req.body?.confirm) !== 'yes') {
      return res.send(
        page({
          title: `Unlink ${alias}?`,
          signedInAs: req.session!.email,
          body: `<div class="card"><p>This removes <strong>${esc(alias)}</strong> (${esc(account.email)}) from the connector and revokes its grant at Google. Claude will no longer be able to use it.</p>
<form method="post" action="/admin/unlink"><input type="hidden" name="alias" value="${esc(alias)}"><input type="hidden" name="confirm" value="yes"><button class="danger" type="submit">Yes, unlink</button> <a class="btn" href="/admin">Cancel</a></form></div>`,
        }),
      );
    }
    try {
      await d.googleAuth.revoke(d.accounts.getRefreshToken(alias));
    } catch (err) {
      d.log.warn('could not revoke google token on unlink', { alias, error: errorSummary(err) });
    }
    d.accounts.remove(alias);
    d.googleClient.forget(alias);
    d.store.deleteLinkRequestsForAlias(alias);
    d.log.info('account unlinked', { alias });
    res.redirect(302, '/admin?msg=' + encodeURIComponent(`Unlinked ${alias}`));
  });

  r.post('/admin/revoke-claude', requireOwner, form, (req, res) => {
    const n = d.store.revokeAllTokens();
    d.log.info('all claude tokens revoked', { count: n });
    res.redirect(302, '/admin?msg=' + encodeURIComponent('All Claude sessions disconnected'));
  });

  // ---- Consent screen for the Claude → server OAuth flow ----
  r.get('/consent', limiter, requireOwner, async (req, res) => {
    const id = str(req.query['req']);
    const ar = id ? d.store.getAuthorizationRequest(id) : undefined;
    if (!ar) return fail(res, 400, 'This authorization request has expired. Go back to Claude and connect again.', req.session!.email);
    const client = await d.clients.getClient(ar.clientId);
    const redirect = new URL(ar.redirectUri);
    const loopback = LOOPBACK_HOSTS.has(redirect.hostname);
    res.send(
      page({
        title: 'Authorize Claude',
        signedInAs: req.session!.email,
        body: `<div class="card"><p><strong>${esc(client?.client_name ?? 'An OAuth client')}</strong> wants to use ${esc(d.config.serverName)} as <strong>${esc(req.session!.email)}</strong>.</p>
<p>After approval the browser is sent to <code>${esc(redirect.origin + redirect.pathname)}</code>.</p>
${loopback ? '<div class="alert warn">The redirect goes to a program on this computer (loopback address). Only approve if you just started this from Claude Code or another local MCP client.</div>' : ''}
<p class="muted">Client id: <code>${esc(ar.clientId)}</code></p>
<form method="post" action="/consent"><input type="hidden" name="req" value="${esc(ar.id)}">
<button class="primary" type="submit" name="decision" value="approve">Approve</button> <button type="submit" name="decision" value="deny">Deny</button></form></div>`,
      }),
    );
  });

  r.post('/consent', limiter, requireOwner, form, (req, res) => {
    const id = str(req.body?.req);
    const decision = str(req.body?.decision);
    const url = decision === 'approve' ? d.provider.approve(id, req.session!.email) : d.provider.deny(id);
    if (!url) return fail(res, 400, 'This authorization request has expired. Go back to Claude and connect again.', req.session!.email);
    res.redirect(302, url);
  });

  // ---- A friend asks for the shared Google key (before Google sign-in exists here, so no owner session yet) ----
  r.post('/setup/key-request', limiter, form, async (req, res) => {
    // Only while this server has no key: once it has one, nobody visiting the page can reset the approval.
    if (!d.keyMember || d.config.googleConfigured) return res.redirect(302, '/');
    await d.keyMember.ask(str(req.body?.name));
    res.redirect(302, '/');
  });

  // ---- The key owner approves, declines or removes friends' servers ----
  r.post('/admin/key-share', requireOwner, form, (req, res) => {
    const action = str(req.body?.action);
    if (!d.keyHub || !['approve', 'decline', 'remove'].includes(action)) return fail(res, 400, 'Unknown action.', req.session!.email);
    const s = d.keyHub.decide(str(req.body?.sid), action as 'approve' | 'decline' | 'remove');
    if (!s) return fail(res, 404, 'That request is gone or was already decided.', req.session!.email);
    const msg = action === 'approve' ? `${s.name} (${new URL(s.origin).hostname}) can now use your Google key: their server picks it up within a minute.` : action === 'decline' ? `Declined ${s.name}'s request.` : `${s.name}'s server no longer gets your key or new sign-ins.`;
    res.redirect(302, '/admin?msg=' + encodeURIComponent(msg));
  });

  function keyHubCard(hub: KeyShareHub): string {
    const shares = hub.list();
    const when = (ms: number | null) => fmtTime(ms ? Math.floor(ms / 1000) : null);
    const act = (sid: string, action: string, label: string, cls = '') =>
      `<form class="inline" method="post" action="/admin/key-share"><input type="hidden" name="sid" value="${esc(sid)}"><input type="hidden" name="action" value="${action}"><button${cls ? ` class="${cls}"` : ''} type="submit">${label}</button></form>`;
    const items = shares
      .map((s) =>
        s.status === 'pending'
          ? `<div class="item"><div class="item-head"><strong>${esc(s.name)}</strong> <span class="badge warn">asks</span></div><div class="muted">${esc(s.origin)} · asked ${when(s.createdAt)}</div><div>Code: <strong>${esc(s.checkCode)}</strong> <span class="muted">(approve only if ${esc(s.name)} sent you this same code)</span></div>${act(s.sid, 'approve', 'Approve', 'primary')} ${act(s.sid, 'decline', 'Decline')}</div>`
          : `<div class="item"><div class="item-head"><strong>${esc(s.name)}</strong> <span class="badge">uses your key</span></div><div class="muted">${esc(s.origin)} · since ${when(s.decidedAt)} · last check ${when(s.lastSeenAt)}</div>${act(s.sid, 'remove', 'Remove', 'danger')}</div>`,
      )
      .join('');
    return `<div class="card"><p class="muted">Friends' servers ask for your Google key from their setup page; they send you a code to check. Once, add this redirect URI to your OAuth client in Google Cloud: ${pick(hub.relayUri)} (their sign-ins come back through it, to approved servers only).</p>
${items || '<p class="muted">No requests yet.</p>'}
<p class="muted">Remove stops new sign-ins for that server at once. To also cut off the accounts already linked there, create a new client secret in Google Cloud, put it in this server's variables, wait 6 hours (approved servers pick it up by themselves, removed ones never do), then delete the old secret. Google lets an unverified app have about 100 users in all.</p></div>`;
  }

  function googleBanner(): string {
    return d.config.googleConfigured ? '' : `<div class="alert warn">${esc(GOOGLE_MISSING)}</div>`;
  }

  /** Memory and uptime, for the owner: what the host bills is the container's figure. */
  function serverCard(): string {
    const m = memoryReport();
    const hours = Math.floor(process.uptime() / 3600);
    const up = hours >= 48 ? `${Math.floor(hours / 24)} days` : hours >= 1 ? `${hours} h` : `${Math.max(1, Math.round(process.uptime() / 60))} min`;
    const container = m.containerMb !== undefined ? `<div>Container: <strong>${m.containerMb} MB</strong> <span class="muted">(${m.containerAnonMb} MB process memory, ${m.containerFileMb} MB cached files)</span></div>` : '';
    return `<div class="card">${container}<div>Process: ${m.rssMb} MB resident, of which ${m.heapUsedMb} MB live objects</div><div class="muted">Running for ${up}. One line with these figures goes to the logs every hour.</div></div>`;
  }

  function storageBanner(): string {
    return d.config.storageWarning ? `<div class="alert error">${esc(d.config.storageWarning)}</div>` : '';
  }

  // ---- First contacts waiting for the owner (see security/approvals.ts) ----

  /** The page that shows exactly what would go out, with Send and Refuse. `post` is where the buttons go. */
  function approvalPage(p: PendingApproval, post: string, signedInAs?: string): string {
    const s = p.summary;
    const rows = [['From', s.from] as [string, string], ...s.fields].map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('');
    const files = s.files?.length ? `<p><strong>Attached:</strong> ${s.files.map(esc).join(', ')}</p>` : '';
    // previewHtml is built by the connector from escaped, checked values (signatures/template.ts), never from input as is.
    const body = s.previewHtml ? `<div class="card sig">${s.previewHtml}</div>` : s.body?.trim() ? `<pre class="mail">${esc(s.body)}</pre>` : '';
    const status =
      p.status === 'pending'
        ? `<form method="post" action="${esc(post)}"><p><button class="primary" type="submit" name="decision" value="send">${esc(s.doLabel ?? (s.action === 'Share a Drive file' ? 'Share' : s.action === 'Calendar invitation' ? 'Create the event' : s.action === 'Scheduled send' ? 'Schedule' : 'Send'))}</button> <button class="danger" type="submit" name="decision" value="refuse">Refuse</button></p></form><p class="muted">This link works until ${esc(fmtTime(p.expiresAt))}. Refuse if you did not ask for this, or if anything here is not what you wanted.</p>`
        : `<div class="alert ${p.status === 'done' ? 'ok' : 'error'}">${esc(p.status === 'refused' ? 'Refused: nothing was sent.' : (p.outcome ?? (p.status === 'done' ? 'Done.' : 'It failed.')))}</div>`;
    return page({
      title: `Approve: ${s.action}`,
      body: `<div class="card"><p>${
        s.intro
          ? esc(s.intro)
          : `Claude asked to do this, and it involves ${s.newRecipients.length === 1 ? 'someone' : 'people'} this account has never written to: <strong>${s.newRecipients.map(esc).join(', ')}</strong>. Check that you asked for it and that it is right.`
      }</p>
<table>${rows}</table>${files}${body}${status}</div><p><a href="/admin">Admin</a></p>`,
      signedInAs,
    });
  }

  const decide = async (p: PendingApproval, decision: string): Promise<void> => {
    if (decision === 'refuse') {
      if (d.approvals!.claim(p.id)) d.approvals!.settle(p.id, 'refused', 'Refused: nothing was sent.');
      d.log.info('approval refused', { action: p.summary.action });
      return;
    }
    if (decision !== 'send' || !d.approvals!.claim(p.id)) return;
    try {
      const outcome = await d.runApproval!(p);
      d.approvals!.settle(p.id, 'done', outcome);
      d.log.info('approval done', { action: p.summary.action });
    } catch (err) {
      d.approvals!.settle(p.id, 'failed', err instanceof Error ? err.message : String(err));
      d.log.warn('approval failed', { action: p.summary.action, error: errorSummary(err) });
    }
  };

  const approvalsOn = (req: Request, res: Response, next: NextFunction) => {
    if (d.approvals && d.runApproval) return next();
    fail(res, 404, 'There is nothing to approve on this server.', req.session?.email);
  };

  r.get('/approve/:token', limiter, approvalsOn, requireOwner, (req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    const p = d.approvals!.byToken(String(req.params['token']));
    if (!p) return fail(res, 404, 'This approval link is unknown or has expired: nothing was sent. Ask Claude again if you still want it.', req.session?.email);
    res.send(approvalPage(p, `/approve/${String(req.params['token'])}`, req.session?.email));
  });
  r.post('/approve/:token', limiter, approvalsOn, requireOwner, form, async (req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    const token = String(req.params['token']);
    const p = d.approvals!.byToken(token);
    if (!p) return fail(res, 404, 'This approval link is unknown or has expired: nothing was sent.', req.session?.email);
    await decide(p, str((req.body as Record<string, unknown>)['decision']));
    res.redirect(303, `/approve/${token}`);
  });
  r.get('/admin/approval/:id', approvalsOn, requireOwner, (req, res) => {
    const p = d.approvals!.pending().find((x) => x.id === req.params['id']);
    if (!p) return fail(res, 404, 'This request is no longer waiting.', req.session?.email);
    res.send(approvalPage(p, `/admin/approval/${p.id}`, req.session?.email));
  });
  r.post('/admin/approval/:id', approvalsOn, requireOwner, form, async (req, res) => {
    const p = d.approvals!.pending().find((x) => x.id === req.params['id']);
    if (p) await decide(p, str((req.body as Record<string, unknown>)['decision']));
    res.redirect(303, '/admin');
  });
  // Signature pictures: public (mail clients and Gmail's image proxy fetch them), by a long random id; never change.
  r.get('/sig/:file', (req, res) => {
    const id = /^([A-Za-z0-9_-]{20,40})\.png$/.exec(String(req.params['file']))?.[1];
    const png = id ? d.signatures?.image(id) : undefined;
    if (!png) return res.status(404).type('text/plain').send('Not found');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.type('image/png').send(png);
  });
  r.get('/admin/signature/:id', requireOwner, (req, res) => {
    const v = d.signatures?.byId(String(req.params['id']));
    if (!v) return fail(res, 404, 'This signature version is gone (deleted, or replaced long ago).', req.session?.email);
    res.send(
      page({
        title: `Signature "${v.name}"`,
        body: `<div class="card"><p class="muted">${esc(v.account)} · for ${esc(v.useFor)} · ${esc(fmtTime(v.createdAt))}</p><div class="card sig">${v.html}</div>
<p class="muted">Claude adds it to an email when you ask (signature "${esc(v.name)}"). To use it also when you write in Gmail yourself: select the signature above, copy it, then in Gmail open Settings › See all settings › Signature › Create new and paste it; in a new email the pen icon picks it.</p></div><p><a href="/admin">Admin</a></p>`,
        signedInAs: req.session?.email,
      }),
    );
  });
  r.post('/admin/approvals/clear-risk', approvalsOn, requireOwner, form, (_req, res) => {
    d.recentRisk?.clear();
    d.log.info('recent risk cleared');
    res.redirect(303, '/admin');
  });
  r.post('/admin/peers/remove', approvalsOn, requireOwner, form, (req, res) => {
    const host = typeof req.body?.host === 'string' ? req.body.host : '';
    if (host) d.approvals!.removePeer(host);
    res.redirect(303, '/admin');
  });
  r.post('/admin/approvals/forget', approvalsOn, requireOwner, form, (_req, res) => {
    const n = d.approvals!.forgetApproved();
    d.log.info('approved recipients forgotten', { count: n });
    res.redirect(303, '/admin');
  });

  r.post('/admin/forms/:id', requireOwner, form, (req, res) => {
    const f = d.forms?.byId(String(req.params['id']));
    const to = str((req.body as Record<string, unknown>)['status']);
    if (f && f.status !== 'pending' && (to === 'paused' || to === 'active')) {
      d.forms!.setStatus(f.id, to);
      d.log.info('form status changed', { form: f.id, status: to });
    }
    res.redirect(303, '/admin');
  });

  function formsCard(): string {
    const list = d.forms?.list() ?? [];
    if (!list.length) return '';
    const rows = list
      .map((f) => {
        const c = f.config;
        const state = f.status === 'active' ? '<span class="badge ok">on</span>' : f.status === 'paused' ? '<span class="badge warn">paused</span>' : '<span class="badge">waiting for approval</span>';
        const button =
          f.status === 'pending'
            ? ''
            : `<form method="post" action="/admin/forms/${esc(f.id)}" style="display:inline"><input type="hidden" name="status" value="${f.status === 'active' ? 'paused' : 'active'}"><button type="submit">${f.status === 'active' ? 'Pause' : 'Resume'}</button></form>`;
        return `<div class="item"><div class="item-head"><strong>${esc(c.name)}</strong> ${state}</div><div class="muted">${esc(c.origins.join(', '))} → ${esc(c.spreadsheetTitle)} · ${esc(c.sheet)} · ${f.submissions} entr${f.submissions === 1 ? 'y' : 'ies'}${f.lastAt ? `, last ${esc(fmtTime(f.lastAt))}` : ''}</div>${button}</div>`;
      })
      .join('');
    return `<h2>Website forms</h2><div class="card"><p class="muted">Forms on your sites that add a row to a sheet. Each can only append to its own tab. Paused forms answer that they are closed.</p>${rows}</div>`;
  }

  function signaturesCard(): string {
    const list = d.signatures?.list() ?? [];
    if (!list.length) return '';
    const rows = list.map((v) => `<p><a href="/admin/signature/${esc(v.id)}">${esc(v.name)}</a> <span class="muted">${esc(v.account)} · for ${esc(v.useFor)}</span></p>`).join('');
    return `<h2>Email signatures</h2><div class="card"><p class="muted">Added by Claude to the emails you ask for. Ask Claude to change, restore or delete one.</p>${rows}</div>`;
  }

  function approvalsCard(): string {
    if (!d.approvals || !d.runApproval) return '';
    const waiting = d.approvals.pending();
    const list = waiting.length
      ? waiting
          .map((p) => `<p><a href="/admin/approval/${esc(p.id)}">${esc(p.summary.action)}</a> to ${esc(p.summary.newRecipients.join(', '))} <span class="muted">(asked ${esc(fmtTime(p.createdAt))})</span></p>`)
          .join('')
      : '<p class="muted">Nothing is waiting.</p>';
    const approved = d.approvals.approvedCount();
    const peers = d.approvals.approvedPeers().filter((p) => !d.config.peerUploadHosts.includes(p.host));
    const peerList = peers.length
      ? `<p class="muted">Connectors you allowed to receive files:</p>${peers.map((p) => `<form method="post" action="/admin/peers/remove"><p><code>${esc(p.host)}</code> <input type="hidden" name="host" value="${esc(p.host)}"><button type="submit">Remove</button></p></form>`).join('')}`
      : '';
    const risk = d.recentRisk?.active()
      ? `<form method="post" action="/admin/approvals/clear-risk"><p><strong>Claude recently read a message that tried to steer it or asked for a code.</strong> First contacts wait for your tap for up to 30 minutes after it. <button type="submit">Clear now</button></p></form>`
      : '';
    return `<h2>First contacts</h2><div class="card"><p class="muted">Emails, shares and invitations to new people go out directly. For 30 minutes after Claude reads a message that tries to give it instructions or asks for a code, one to someone an account has never written to waits here until you approve it, so that message cannot make Claude send your mail or files away. Sharing a file with anyone who has the link always waits.${d.config.newRecipientApproval ? '' : ' <strong>Off on this server (NEW_RECIPIENT_APPROVAL=off).</strong>'}</p>${risk}${list}${
      approved ? `<form method="post" action="/admin/approvals/forget"><p><button type="submit">Forget the ${approved} recipient${approved > 1 ? 's' : ''} you approved</button> <span class="muted">Their next message asks again.</span></p></form>` : ''
    }${peerList}</div>`;
  }

  void adminUrl;
  return r;
}
