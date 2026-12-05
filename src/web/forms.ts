/**
 * Public addresses of website forms: POST /forms/<key> appends one row to the
 * form's sheet (forms/submit.ts). Taken as a plain HTML form post (urlencoded
 * or multipart, without files), or from fetch() as JSON, text or form data.
 *
 * Only the form's own sites may send it (their Origin, which browsers always
 * set on a cross-site POST), robots that fill the hidden _gotcha field are
 * thanked and ignored, and each form and each visitor address has a rate
 * limit. Logs carry the form id and the outcome, never what was typed.
 */
import express, { type Request, type Response, type Router } from 'express';
import type { Logger } from '../log.js';
import type { FormEndpoint, FormStore } from '../forms/store.js';
import { checkAnswers, FormInputError, HONEYPOT } from '../forms/submit.js';

const MAX_BODY = '32kb';

/** Simple sliding counters: at most `limit` events per `windowMs` per key. */
class Counter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}
  take(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
    return true;
  }
}

const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function french(req: Request): boolean {
  return /^fr\b/i.test(String(req.headers['accept-language'] ?? ''));
}

/** A small page for a plain HTML form (no thank-you address, or an error). */
function smallPage(res: Response, status: number, title: string, text: string, back: string | undefined, fr: boolean): void {
  const link = back ? `<p><a href="${esc(back)}">${fr ? '← Retour au site' : '← Back to the site'}</a></p>` : '';
  res
    .status(status)
    .type('html')
    .send(
      `<!doctype html><html lang="${fr ? 'fr' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;line-height:1.5;color:#222"><h1 style="font-size:1.4rem">${esc(title)}</h1><p>${esc(text)}</p>${link}</body></html>`,
    );
}

/** Whether the caller is a page navigating (a plain HTML form) rather than a script waiting for JSON. */
function isNavigation(req: Request): boolean {
  const mode = req.headers['sec-fetch-mode'];
  if (mode) return mode === 'navigate';
  return /text\/html/.test(String(req.headers['accept'] ?? '')) && !/json/.test(String(req.headers['content-type'] ?? ''));
}

/** The answers as name → value(s), whatever way they were sent. */
async function readBody(req: Request): Promise<Record<string, unknown> | undefined> {
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (type.startsWith('multipart/form-data')) {
    if (!Buffer.isBuffer(req.body)) return undefined;
    const data = await new globalThis.Response(req.body, { headers: { 'content-type': type } }).formData();
    const out: Record<string, string[]> = {};
    for (const [k, v] of data) if (typeof v === 'string') (out[k] ??= []).push(v);
    return out;
  }
  if (type.startsWith('text/plain')) {
    try {
      const parsed: unknown = JSON.parse(String(req.body ?? ''));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? (req.body as Record<string, unknown>) : undefined;
}

export function formsRouter(d: { forms?: FormStore; submit?: (form: FormEndpoint, answers: Record<string, string>) => Promise<void>; log: Logger }): Router {
  const r = express.Router();
  const perForm = new Counter(20, 60_000);
  const perFormDay = new Counter(500, 24 * 60 * 60_000);
  const perVisitor = new Counter(6, 60_000);

  const allowed = (form: FormEndpoint, req: Request): string | undefined => {
    const origin = String(req.headers['origin'] ?? '');
    return form.config.origins.includes(origin) ? origin : undefined;
  };
  const cors = (res: Response, origin: string) => {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  };

  r.options('/forms/:key', (req, res) => {
    const form = d.forms?.byKey(String(req.params['key']));
    const origin = form ? allowed(form, req) : undefined;
    if (!origin) return res.status(403).end();
    cors(res, origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
    res.status(204).end();
  });

  r.post(
    '/forms/:key',
    express.urlencoded({ extended: false, limit: MAX_BODY }),
    express.json({ limit: MAX_BODY }),
    express.text({ type: 'text/plain', limit: MAX_BODY }),
    express.raw({ type: 'multipart/form-data', limit: MAX_BODY }),
    async (req, res) => {
      const fr = french(req);
      const nav = isNavigation(req);
      const form = d.forms?.byKey(String(req.params['key']));
      const reply = (status: number, ok: boolean, text: string, back?: string) => {
        if (nav) return smallPage(res, status, ok ? (fr ? 'Merci !' : 'Thank you!') : fr ? 'Pas envoyé' : 'Not sent', text, back, fr);
        res.status(status).json(ok ? { ok: true } : { ok: false, error: text });
      };
      if (!form || !d.submit) return reply(404, false, fr ? 'Ce formulaire n’existe pas.' : 'This form does not exist.');
      const origin = allowed(form, req);
      if (!origin) {
        d.log.info('form refused', { form: form.id, reason: 'origin' });
        return reply(403, false, fr ? 'Ce formulaire ne peut être envoyé que depuis son site.' : 'This form can only be sent from its own site.');
      }
      cors(res, origin);
      if (form.status !== 'active') return reply(503, false, fr ? 'Ce formulaire est fermé pour le moment.' : 'This form is closed for now.', origin);
      if (!perVisitor.take(`${form.id} ${req.ip}`) || !perForm.take(form.id) || !perFormDay.take(form.id)) {
        d.log.info('form refused', { form: form.id, reason: 'rate' });
        res.setHeader('Retry-After', '60');
        return reply(429, false, fr ? 'Trop d’envois : réessayez dans une minute.' : 'Too many submissions: try again in a minute.', origin);
      }
      const body = await readBody(req).catch(() => undefined);
      if (!body) return reply(400, false, fr ? 'Formulaire illisible.' : 'The form could not be read.', origin);
      const thanks = form.config.thankYouUrl;
      const done = () => (nav && thanks ? res.redirect(303, thanks) : reply(200, true, fr ? 'Votre message a bien été envoyé.' : 'Your message was sent.', origin));
      const trap = body[HONEYPOT];
      if (trap !== undefined && String(trap).trim()) {
        d.log.info('form spam dropped', { form: form.id });
        return done();
      }
      let answers: Record<string, string>;
      try {
        answers = checkAnswers(form.config.fields, body);
      } catch (err) {
        if (!(err instanceof FormInputError)) throw err;
        if (nav) return reply(400, false, `${fr ? 'À corriger' : 'Please check'}: ${err.message}`, origin);
        return res.status(400).json({ ok: false, error: err.message, fields: err.fields });
      }
      try {
        await d.submit(form, answers);
      } catch (err) {
        d.log.warn('form not saved', { form: form.id, error: err instanceof Error ? err.name : 'error' });
        return reply(502, false, fr ? 'Le message n’a pas pu être enregistré. Réessayez plus tard.' : 'The message could not be saved. Please try again later.', origin);
      }
      d.forms!.recordSubmission(form.id);
      d.log.info('form entry added', { form: form.id });
      done();
    },
  );

  // A parser's error (too large, broken JSON) answers like any other refusal, in JSON.
  r.use('/forms', (err: unknown, _req: Request, res: Response, next: express.NextFunction) => {
    const type = (err as { type?: string })?.type;
    if (type === 'entity.too.large') return res.status(413).json({ ok: false, error: 'Too long.' });
    if (type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: 'The form could not be read.' });
    next(err);
  });
  return r;
}
