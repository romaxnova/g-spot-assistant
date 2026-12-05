/**
 * The HTML and plain text of a professional email signature, built from its
 * fields: a table with inline styles, the only layout every mail client
 * (Gmail, Outlook, Apple Mail, phones) shows the same. Every value is escaped
 * and every link checked here, so what Claude passes can only ever be text,
 * web links, a phone number or an address.
 */

export interface SignatureImage {
  /** Id of the picture this server serves at /sig/<id>.png. */
  id: string;
  /** Size of the stored picture; it is shown at half that (sharp on high-density screens). */
  width: number;
  height: number;
}

export interface SignatureFields {
  name: string;
  title?: string;
  company?: string;
  tagline?: string;
  phone?: string;
  email?: string;
  website?: string;
  address?: string;
  links?: { label?: string; url: string }[];
  photo?: SignatureImage;
  logo?: SignatureImage;
  /** "side": photo left of the text (default); "stacked": photo above it. */
  layout?: 'side' | 'stacked';
  /** Colour of the title, links and the divider, as #rgb or #rrggbb. */
  accent?: string;
}

export class SignatureInputError extends Error {}

const DEFAULT_ACCENT = '#2f5d8a';

const PLATFORMS: [RegExp, string][] = [
  [/(^|\.)instagram\.com$/, 'Instagram'],
  [/(^|\.)linkedin\.com$/, 'LinkedIn'],
  [/(^|\.)facebook\.com$|(^|\.)fb\.com$/, 'Facebook'],
  [/(^|\.)tiktok\.com$/, 'TikTok'],
  [/(^|\.)youtube\.com$|(^|\.)youtu\.be$/, 'YouTube'],
  [/(^|\.)behance\.net$/, 'Behance'],
  [/(^|\.)dribbble\.com$/, 'Dribbble'],
  [/(^|\.)pinterest\.[a-z.]+$/, 'Pinterest'],
  [/(^|\.)(x|twitter)\.com$/, 'X'],
  [/(^|\.)github\.com$/, 'GitHub'],
  [/(^|\.)t\.me$/, 'Telegram'],
  [/(^|\.)wa\.me$/, 'WhatsApp'],
  [/(^|\.)vimeo\.com$/, 'Vimeo'],
  [/(^|\.)threads\.net$/, 'Threads'],
];

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** A short single-line value: trimmed, inner whitespace collapsed, at most `max` characters. */
function line(value: string | undefined, what: string, max = 120): string | undefined {
  const v = value?.replace(/\s+/g, ' ').trim();
  if (!v) return undefined;
  if (v.length > max) throw new SignatureInputError(`${what} is too long (at most ${max} characters).`);
  return v;
}

/** A web address as an absolute https or http URL ("monsite.fr" becomes "https://monsite.fr"). */
export function webUrl(value: string, what: string): URL {
  const v = value.trim();
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `https://${v}`);
  } catch {
    throw new SignatureInputError(`${what} is not a web address: "${v}".`);
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname.includes('.') || u.username || u.password) {
    throw new SignatureInputError(`${what} must be a web address (https://…): "${v}".`);
  }
  return u;
}

/** How a web address reads in the signature: host and path, without "https://" and "www.". */
function shownUrl(u: URL): string {
  const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
  return `${u.hostname.replace(/^www\./, '')}${path}${u.search}`;
}

function platformOf(u: URL): string | undefined {
  const host = u.hostname.toLowerCase();
  return PLATFORMS.find(([re]) => re.test(host))?.[1];
}

function phoneHref(phone: string): string {
  const digits = phone.replace(/[^\d+]/g, '');
  if (digits.replace(/\D/g, '').length < 6) throw new SignatureInputError(`The phone number "${phone}" has too few digits.`);
  return `tel:${digits}`;
}

function emailAddress(value: string): string {
  const v = value.trim();
  if (!/^[^\s@<>"'()]+@[^\s@<>"'()]+\.[a-z]{2,}$/i.test(v)) throw new SignatureInputError(`"${v}" is not an email address.`);
  return v;
}

function accent(value: string | undefined): string {
  const v = value?.trim();
  if (!v) return DEFAULT_ACCENT;
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(v)) throw new SignatureInputError(`The colour must be written like #2f5d8a, not "${v}".`);
  return v.toLowerCase();
}

/** The fields checked and tidied (throws SignatureInputError with a message for the user). */
export function checkFields(f: SignatureFields): SignatureFields {
  const name = line(f.name, 'The name', 80);
  if (!name) throw new SignatureInputError('A signature needs at least a name.');
  const links = (f.links ?? []).map((l, i) => {
    const u = webUrl(l.url, `Link ${i + 1}`);
    return { label: line(l.label, `The label of link ${i + 1}`, 40) ?? platformOf(u) ?? shownUrl(u), url: u.toString() };
  });
  if (links.length > 8) throw new SignatureInputError('At most 8 links: a signature with more reads like an advert.');
  const phone = line(f.phone, 'The phone number', 40);
  if (phone) phoneHref(phone);
  return {
    name,
    title: line(f.title, 'The title'),
    company: line(f.company, 'The company'),
    tagline: line(f.tagline, 'The tagline', 160),
    phone,
    email: f.email?.trim() ? emailAddress(f.email) : undefined,
    website: f.website?.trim() ? webUrl(f.website, 'The website').toString() : undefined,
    address: line(f.address, 'The address', 160),
    links: links.length ? links : undefined,
    photo: f.photo,
    logo: f.logo,
    layout: f.layout === 'stacked' ? 'stacked' : 'side',
    accent: accent(f.accent),
  };
}

/** The signature as HTML (images served from `origin`) and as plain text. Fields must have been checked. */
export function renderSignature(f: SignatureFields, origin: string): { html: string; text: string } {
  const color = f.accent ?? DEFAULT_ACCENT;
  const a = (href: string, label: string) => `<a href="${esc(href)}" style="color:${color};text-decoration:none">${esc(label)}</a>`;
  const img = (i: SignatureImage, alt: string, style: string) =>
    `<img src="${esc(`${origin}/sig/${i.id}.png`)}" width="${Math.round(i.width / 2)}" height="${Math.round(i.height / 2)}" alt="${esc(alt)}" style="display:block;border:0;${style}">`;
  const role = [f.title, f.company].filter(Boolean).join(' · ');
  const rows: string[] = [`<div style="font-size:15px;font-weight:bold;color:#111111">${esc(f.name)}</div>`];
  if (role) rows.push(`<div style="color:${color}">${esc(role)}</div>`);
  if (f.tagline) rows.push(`<div style="color:#777777;font-style:italic">${esc(f.tagline)}</div>`);
  const contact: string[] = [];
  if (f.phone) contact.push(a(phoneHref(f.phone), f.phone));
  if (f.email) contact.push(a(`mailto:${f.email}`, f.email));
  if (f.website) contact.push(a(f.website, shownUrl(new URL(f.website))));
  if (contact.length) rows.push(`<div style="padding-top:6px">${contact.join('&nbsp;&nbsp;|&nbsp;&nbsp;')}</div>`);
  if (f.address) rows.push(`<div style="color:#777777">${esc(f.address)}</div>`);
  if (f.links?.length) rows.push(`<div style="padding-top:4px">${f.links.map((l) => a(l.url, l.label ?? l.url)).join('&nbsp;&nbsp;·&nbsp;&nbsp;')}</div>`);
  if (f.logo) rows.push(`<div style="padding-top:8px">${img(f.logo, f.company ?? f.name, '')}</div>`);
  const table = 'border-collapse:collapse;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.45;color:#333333';
  let html: string;
  if (f.photo && f.layout === 'stacked') {
    html = `<table cellpadding="0" cellspacing="0" border="0" style="${table}"><tr><td style="padding:0 0 8px 0">${img(f.photo, f.name, '')}</td></tr><tr><td style="border-top:2px solid ${color};padding:8px 0 0 0">${rows.join('')}</td></tr></table>`;
  } else if (f.photo) {
    html = `<table cellpadding="0" cellspacing="0" border="0" style="${table}"><tr><td style="padding:0 14px 0 0;vertical-align:top">${img(f.photo, f.name, '')}</td><td style="border-left:2px solid ${color};padding:0 0 0 14px;vertical-align:top">${rows.join('')}</td></tr></table>`;
  } else {
    html = `<table cellpadding="0" cellspacing="0" border="0" style="${table}"><tr><td style="border-left:2px solid ${color};padding:0 0 0 12px;vertical-align:top">${rows.join('')}</td></tr></table>`;
  }
  const text = [
    f.name,
    role || undefined,
    f.tagline,
    f.phone,
    f.email,
    f.website ? shownUrl(new URL(f.website)) : undefined,
    f.address,
    f.links?.length ? f.links.map((l) => `${l.label}: ${l.url}`).join('\n') : undefined,
  ]
    .filter((x): x is string => !!x)
    .join('\n');
  return { html, text };
}
