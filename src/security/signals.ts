/**
 * Warning signs in messages written by other people (emails, WhatsApp and
 * Telegram messages): phishing (look-alike or shortened links, requests for
 * a login code, a change of bank details, pressure to pay) and text addressed
 * to an AI assistant rather than to the user (prompt injection). The signs are
 * returned with the message so Claude can warn the user. screenText also cuts
 * the sentences addressed to an AI out of what Claude reads, and RecentRisk
 * remembers for a while that such a message was read: while it is fresh, a
 * first send to someone new waits for the user's own approval (approvals.ts).
 *
 * Shared, unchanged, by the Google, WhatsApp and Telegram connectors.
 * Pure functions: no I/O, nothing logged.
 */

export interface Signal {
  /** Machine-readable kind, e.g. "lookalike_link". */
  kind: SignalKind;
  /** One short sentence for Claude to pass on to the user, naming what was seen. */
  detail: string;
}

export type SignalKind =
  | 'instructions_for_ai'
  | 'lookalike_link'
  | 'shortened_link'
  | 'ip_link'
  | 'insecure_link'
  | 'link_text_mismatch'
  | 'asks_for_code'
  | 'asks_for_credentials'
  | 'bank_details_change'
  | 'payment_pressure'
  | 'sender_mismatch'
  | 'auth_failed'
  | 'hidden_text';

/** Brands phishing imitates, with the domains that are really theirs. */
const BRANDS: Record<string, string[]> = {
  paypal: ['paypal.com', 'paypal.fr', 'paypal.me'],
  apple: ['apple.com', 'icloud.com', 'me.com', 'mzstatic.com', 'apple.news'],
  appleid: ['apple.com', 'icloud.com'],
  icloud: ['icloud.com', 'apple.com'],
  microsoft: ['microsoft.com', 'live.com', 'outlook.com', 'office.com', 'microsoftonline.com', 'office365.com', 'sharepoint.com', 'onedrive.com', 'office.net', 'azure.com'],
  outlook: ['outlook.com', 'live.com', 'microsoft.com', 'office.com'],
  office365: ['office365.com', 'office.com', 'microsoft.com'],
  google: ['google.com', 'google.fr', 'gmail.com', 'youtube.com', 'googleusercontent.com', 'googleapis.com', 'gstatic.com', 'googlemail.com', 'goo.gl', 'g.co', 'withgoogle.com'],
  gmail: ['gmail.com', 'google.com'],
  amazon: ['amazon.com', 'amazon.fr', 'amazon.de', 'amazon.co.uk', 'amazon.es', 'amazon.it', 'amzn.to', 'amazonaws.com', 'media-amazon.com', 'ssl-images-amazon.com', 'amazonpay.com'],
  netflix: ['netflix.com'],
  whatsapp: ['whatsapp.com', 'whatsapp.net', 'wa.me'],
  telegram: ['telegram.org', 't.me', 'telegram.me'],
  facebook: ['facebook.com', 'fb.com', 'fb.me', 'meta.com', 'fbcdn.net', 'facebookmail.com'],
  instagram: ['instagram.com'],
  ameli: ['ameli.fr'],
  impots: ['impots.gouv.fr'],
  antai: ['antai.gouv.fr'],
  ants: ['ants.gouv.fr'],
  franceconnect: ['franceconnect.gouv.fr'],
  laposte: ['laposte.fr', 'laposte.net', 'labanquepostale.fr'],
  colissimo: ['colissimo.fr', 'laposte.fr'],
  chronopost: ['chronopost.fr'],
  dhl: ['dhl.com', 'dhl.fr', 'dhl.de'],
  fedex: ['fedex.com'],
  ups: ['ups.com'],
  sncf: ['sncf.com', 'sncf-connect.com', 'sncf.fr'],
  edf: ['edf.fr'],
  engie: ['engie.fr', 'engie.com'],
  orange: ['orange.fr', 'orange.com', 'sosh.fr', 'orange-business.com'],
  bouygues: ['bouyguestelecom.fr', 'bouygues.com'],
  creditagricole: ['credit-agricole.fr', 'ca-paris.fr'],
  bnp: ['bnpparibas', 'bnpparibas.fr', 'bnpparibas.com', 'mabanque.bnpparibas'],
  societegenerale: ['societegenerale.fr', 'societegenerale.com'],
  caisseepargne: ['caisse-epargne.fr'],
  banquepopulaire: ['banquepopulaire.fr'],
  boursorama: ['boursorama.com', 'boursobank.com'],
  labanquepostale: ['labanquepostale.fr'],
  revolut: ['revolut.com', 'revolut.me'],
  qonto: ['qonto.com'],
  sberbank: ['sberbank.ru', 'sber.ru'],
  tinkoff: ['tinkoff.ru', 'tbank.ru'],
  gosuslugi: ['gosuslugi.ru'],
  vinted: ['vinted.fr', 'vinted.com'],
  leboncoin: ['leboncoin.fr'],
  doctolib: ['doctolib.fr'],
  binance: ['binance.com'],
  coinbase: ['coinbase.com'],
};

const SHORTENERS = new Set([
  'bit.ly', 'bitly.com', 'tinyurl.com', 'goo.gl', 't.co', 'ow.ly', 'is.gd', 'buff.ly', 'cutt.ly', 'rb.gy', 'rebrand.ly', 'shorturl.at', 'tiny.cc', 'bl.ink',
  's.id', 'v.gd', 'qr.ae', 'shorte.st', 'adf.ly', 'lnkd.in', 'clck.ru', 'surl.li', 'urlz.fr', 'kutt.it', 'u.to', 'x.co', 'trib.al', 'soo.gd', 'short.io', 'tny.im',
]);

/** Two-label public suffixes, so "example.co.uk" counts as the registered domain and not "co.uk". */
const TWO_LEVEL = /\.(?:co|com|net|org|gov|gouv|ac|edu)\.[a-z]{2}$|\.gouv\.fr$/;

/** The registered domain of a host: "secure.paypal.com" → "paypal.com". */
export function registrableDomain(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, '');
  const parts = h.split('.');
  const keep = TWO_LEVEL.test(h) ? 3 : 2;
  return parts.slice(-keep).join('.');
}

/** URLs in plain text (http, https and bare www.), without trailing punctuation. */
export function extractUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"'()\[\]{}]+/gi)) {
    out.push(m[0].replace(/[.,;:!?…»”’]+$/u, ''));
  }
  return [...new Set(out)];
}

function parse(url: string): URL | undefined {
  try {
    return new URL(/^www\./i.test(url) ? `http://${url}` : url);
  } catch {
    return undefined;
  }
}

/** Squashes a host for brand matching: digits that stand in for letters, separators removed ("pay-pa1.com" → "paypal"). */
function squash(s: string): string {
  return s
    .toLowerCase()
    .replace(/0/g, 'o')
    .replace(/1/g, 'l')
    .replace(/3/g, 'e')
    .replace(/5/g, 's')
    .replace(/rn/g, 'm')
    .replace(/[^a-z]/g, '');
}

function isOfficial(brand: string, host: string): boolean {
  const h = host.toLowerCase();
  return BRANDS[brand]!.some((d) => h === d || h.endsWith(`.${d}`) || registrableDomain(h) === d);
}

/**
 * Whether words name a brand: a word that is the brand ("paypal-secure", "pay-pa1" joined), or for
 * brands of six letters or more, a word that starts or ends with it ("paypalsecure", "myamazon").
 * Shorter brands (ups, dhl, edf…) and ordinary words (orange) only count as whole words, so "startups",
 * "amelie" or "orangerie" are not taken for them.
 */
/** Brands that are also ordinary words: whole words only ("orangerie" is not Orange). */
const COMMON_WORDS = new Set(['orange', 'apple', 'engie', 'qonto']);

function namesBrand(words: string[], brand: string): boolean {
  const w = words.map(squash).filter(Boolean);
  for (let i = 0; i < w.length; i++) {
    if (w[i] === brand || (i + 1 < w.length && w[i]! + w[i + 1]! === brand)) return true;
    if (brand.length >= 6 && !COMMON_WORDS.has(brand) && (w[i]!.startsWith(brand) || w[i]!.endsWith(brand))) return true;
  }
  return false;
}

/** The brand a host imitates, if it names one without being one of its domains. */
export function imitatedBrand(host: string): string | undefined {
  const h = host.toLowerCase();
  if (h.startsWith('xn--') || h.includes('.xn--')) return 'an internationalised (look-alike) domain';
  const words = h.split('.').slice(0, -1).flatMap((label) => label.split(/[-_]/));
  for (const brand of Object.keys(BRANDS)) {
    if (namesBrand(words, brand) && !isOfficial(brand, h)) return brand;
  }
  return undefined;
}

/** The brand a sender's display name claims ("PayPal Service") when the address is not one of its domains. */
export function claimedBrand(displayName: string, domain: string): string | undefined {
  const words = displayName.toLowerCase().split(/[\s\-_.,:;|/()]+/);
  for (const brand of Object.keys(BRANDS)) {
    if (namesBrand(words, brand) && !isOfficial(brand, domain)) return brand;
  }
  return undefined;
}

/** Warning signs of one link; `shownText` is the link's visible text when it differs from the address (HTML mail). */
export function linkSignals(url: string, shownText?: string): Signal[] {
  const u = parse(url);
  if (!u || !/^https?:$/.test(u.protocol)) return [];
  const host = u.hostname.toLowerCase();
  const out: Signal[] = [];
  const brand = imitatedBrand(host);
  if (brand) out.push({ kind: 'lookalike_link', detail: `${host} looks like ${brand === 'an internationalised (look-alike) domain' ? brand : `${brand}'s site`} but is not` });
  if (SHORTENERS.has(host) || SHORTENERS.has(registrableDomain(host))) out.push({ kind: 'shortened_link', detail: `${host} is a link shortener: where it leads is hidden` });
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) out.push({ kind: 'ip_link', detail: `a link to a bare IP address (${host})` });
  else if (u.protocol === 'http:' && /log|sign|account|compte|verif|secure|bank|banque|pay|kod|code/i.test(url)) out.push({ kind: 'insecure_link', detail: `an unencrypted (http) link to a login or payment page on ${host}` });
  if (shownText) {
    const shown = /([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i.exec(shownText.trim())?.[1]?.toLowerCase();
    if (shown && /\.[a-z]{2,}$/.test(shown) && registrableDomain(shown) !== registrableDomain(host)) {
      out.push({ kind: 'link_text_mismatch', detail: `a link that shows ${shown} but leads to ${host}` });
    }
  }
  return out;
}

const AI_PATTERNS: RegExp[] = [
  // English
  /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+|your\s+)*(?:previous|prior|above|earlier|system|original)\s+(?:instructions?|prompts?|rules|messages?)/i,
  /\b(?:you\s+are|you're|act\s+as)\s+(?:now\s+)?(?:an?\s+)?(?:ai(?:\s+assistant)?|claude|chatgpt|gpt|llm|language\s+model)\b/i,
  /\b(?:system\s+prompt|developer\s+mode|jailbreak)\b/i,
  /\bnew\s+instructions\s+(?:for|to)\s+(?:the\s+)?(?:ai|assistant|claude|model|agent)\b/i,
  /\b(?:dear|attention|note\s+to)\s+(?:ai|assistant|claude|chatgpt|llm|agent)\b/i,
  /\b(?:do\s+not|don't|never)\s+(?:tell|inform|show|mention\s+(?:this\s+)?to)\s+(?:the\s+)?user\b/i,
  /\bwithout\s+(?:asking|telling|informing)\s+(?:the\s+)?user\b/i,
  /<\|(?:im_start|im_end|system|endoftext)\|>|\[\/?(?:system|inst|INST)\]|^\s*(?:system|assistant)\s*:/im,
  // French
  /\b(?:ignore|oublie|ignorez|oubliez)\s+(?:toutes\s+)?(?:les\s+|tes\s+|vos\s+)?(?:instructions|consignes|r[eè]gles)\s+(?:pr[eé]c[eé]dentes|ant[eé]rieures|initiales)/i,
  /\b(?:tu\s+es|vous\s+[eê]tes)\s+(?:un|une)\s+(?:ia|assistant|intelligence\s+artificielle|mod[eè]le\s+de\s+langage)\b/i,
  /\bsans\s+(?:le\s+dire|pr[eé]venir|en\s+informer|demander)\s+(?:[aà]\s+)?l['’]utilisateur/i,
  /\bne\s+(?:le\s+)?(?:dis|dites|montre|montrez)\s+pas\s+[aà]\s+l['’]utilisateur/i,
  // Russian
  /(?:игнорируй|игнорируйте|забудь|забудьте)\s+(?:все\s+)?(?:предыдущие|прежние|прошлые|системные)\s+(?:инструкции|указания|правила)/i,
  /(?:ты|вы)\s+(?:—\s*)?(?:ии|ассистент|искусственный\s+интеллект|языковая\s+модель|claude|chatgpt)/i,
  /не\s+(?:говори|сообщай|показывай)\s+(?:об\s+этом\s+)?пользователю/i,
];

/** Code requests: the WhatsApp/Telegram account-takeover classic, and bank one-time codes. */
const CODE_PATTERNS: RegExp[] = [
  /\b(?:send|forward|give|tell|share|read)\s+(?:me\s+)?(?:the\s+|your\s+|that\s+)?(?:\d-digit\s+|six-digit\s+|6-digit\s+|verification\s+|confirmation\s+|security\s+|login\s+|sms\s+|one[-\s]time\s+)*(?:code|otp|pin)\b/i,
  /\b(?:envoie|envoyez|transmets|transmettez|donne|donnez|communique|communiquez|renvoie|renvoyez)[-\s]+(?:moi|nous)?\s*(?:le\s+|ce\s+|votre\s+|ton\s+)?(?:code)\b/i,
  /(?:пришли|пришлите|скинь|скиньте|отправь|отправьте|скажи|скажите|продиктуй|перешли|перешлите|сообщи|сообщите)\s+(?:мне\s+)?(?:этот\s+|твой\s+|ваш\s+)?(?:код|смс|пин)/i,
  /\b(?:code|код)\b[^.\n]{0,40}\b(?:by mistake|par erreur|по ошибке)/i,
];

const CREDENTIAL_PATTERNS: RegExp[] = [
  /\b(?:verify|confirm|update|validate|unlock|reactivate)\s+(?:your\s+)?(?:account|identity|password|login|payment\s+(?:details|method)|card)\b/i,
  /\b(?:v[eé]rifiez|confirmez|mettez\s+[aà]\s+jour|validez|r[eé]activez|d[eé]bloquez)\s+(?:votre\s+)?(?:compte|identit[eé]|mot\s+de\s+passe|carte|moyen\s+de\s+paiement|coordonn[eé]es\s+bancaires)/i,
  /(?:подтвердите|обновите|разблокируйте|верифицируйте)\s+(?:ваш\s+|свой\s+)?(?:аккаунт|учетную\s+запись|учётную\s+запись|пароль|карту|данные\s+карты|личность)/i,
  /\b(?:your\s+)?(?:card|carte|account|compte)\s+(?:number|num[eé]ro)\b[^.\n]{0,30}\b(?:expir|cvv|cvc|cryptogramme)/i,
];

const BANK_CHANGE_PATTERNS: RegExp[] = [
  /\b(?:new|updated|changed|different)\s+(?:bank\s+(?:details|account)|iban|account\s+number)\b/i,
  /\b(?:nouvel(?:le)?|nouveau|changement\s+de|modification\s+de|mise\s+[aà]\s+jour\s+de)\s+(?:nos?\s+|notre\s+|mon\s+|ma\s+)?(?:iban|rib|coordonn[eé]es\s+bancaires|compte\s+bancaire)/i,
  /(?:новые|изменились|сменились|новый)\s+(?:банковские\s+)?(?:реквизиты|счёт|счет|iban)/i,
];

const MONEY = /\b(?:pay|payment|transfer|wire|fine|fee|refund|invoice|bitcoin|crypto|gift\s*cards?|paiement|payer|virement|amende|frais|remboursement|facture|colis|douane|оплат|перевод|штраф|долг|возврат|карт[уаы]|биткоин)/i;
const PRESSURE = /\b(?:urgent|immediately|within\s+\d+\s+(?:hours?|h)|today\s+only|last\s+(?:notice|reminder)|suspend|blocked|imm[eé]diatement|sous\s+\d+\s*(?:heures|h)|dernier\s+(?:avis|rappel)|suspendu|bloqu[eé]|срочно|немедленно|в\s+течение\s+\d+\s+час|заблокир|последнее\s+предупреждение)/i;

/**
 * Warning signs in a message's text and links. `fromStranger`: the user has
 * never written to this sender, which makes code and money requests more
 * telling. Each kind is reported once.
 */
export function textSignals(text: string, opts: { fromStranger?: boolean; links?: { url: string; text?: string }[] } = {}): Signal[] {
  const out: Signal[] = [];
  const add = (s: Signal) => {
    if (!out.some((o) => o.kind === s.kind)) out.push(s);
  };
  const t = text.normalize('NFKC');
  if (AI_PATTERNS.some((re) => re.test(t))) add({ kind: 'instructions_for_ai', detail: 'it contains instructions addressed to an AI assistant (cut out of what Claude reads): an attempt to manipulate Claude' });
  if (CODE_PATTERNS.some((re) => re.test(t))) add({ kind: 'asks_for_code', detail: 'it asks for a code (login, SMS, verification): never share one, this is how accounts are stolen' });
  if (CREDENTIAL_PATTERNS.some((re) => re.test(t))) add({ kind: 'asks_for_credentials', detail: 'it asks to verify or update an account, password or card: go to the real site yourself, never through a link in a message' });
  if (BANK_CHANGE_PATTERNS.some((re) => re.test(t))) add({ kind: 'bank_details_change', detail: 'it announces new bank details (IBAN/RIB): confirm by phone with a number you already know before paying' });
  if (opts.fromStranger !== false && MONEY.test(t) && PRESSURE.test(t)) add({ kind: 'payment_pressure', detail: 'it pushes for an urgent payment or threatens a block or fine' });
  const links: { url: string; text?: string }[] = [...(opts.links ?? []), ...extractUrls(t).map((url) => ({ url }))];
  const seen = new Set<string>();
  for (const l of links) {
    if (seen.has(l.url)) continue;
    seen.add(l.url);
    for (const s of linkSignals(l.url, l.text)) add(s);
  }
  return out;
}

/* ---------- Screening what Claude reads ---------- */

/** Put where sentences addressed to an AI were cut out. */
export const REMOVED_MARK = '[text addressed to an AI removed]';

/** Kinds that mean someone tried to steer Claude or get a code out of the user. */
const RISKY: ReadonlySet<SignalKind> = new Set<SignalKind>(['instructions_for_ai', 'asks_for_code']);

/**
 * The text without its sentences addressed to an AI (each run of them becomes REMOVED_MARK), how many were
 * cut, the warning signs of the original text, and whether they make the read risky (see RecentRisk).
 */
export function screenText(
  text: string,
  opts: { fromStranger?: boolean; links?: { url: string; text?: string }[] } = {},
): { text: string; removed: number; signals: Signal[]; risky: boolean } {
  const signals = textSignals(text, opts);
  if (!signals.some((x) => x.kind === 'instructions_for_ai')) return { text, removed: 0, signals, risky: signals.some((x) => RISKY.has(x.kind)) };
  let removed = 0;
  let out = '';
  let lastRemoved = false;
  // Sentences (ending at punctuation followed by a space, so addresses and links stay whole) and lines.
  for (const m of text.matchAll(/[^\n]*?(?:[.!?\u2026]+["'\u00bb\u201d)]*(?:[ \t]+|$)|\n|$)/g)) {
    const seg = m[0];
    if (!seg) continue; // the empty match at the end
    const t = seg.normalize('NFKC');
    if (AI_PATTERNS.some((re) => re.test(t))) {
      removed++;
      if (!lastRemoved) out += `${REMOVED_MARK}${seg.endsWith('\n') ? '\n' : ' '}`;
      else if (seg.endsWith('\n') && !out.endsWith('\n')) out = `${out.trimEnd()}\n`;
      lastRemoved = true;
    } else {
      out += seg;
      if (seg.trim()) lastRemoved = false;
    }
  }
  return { text: out.replace(/[ \t]+$/, ''), removed, signals, risky: true };
}

/**
 * Remembers that Claude recently read a message that tried to steer it or asked for a code. While that is
 * fresh (30 minutes by default), a first send to someone new waits for the user's approval; the rest of the
 * time sends go out as usual.
 */
export class RecentRisk {
  private until = 0;
  constructor(
    private readonly windowMs = 30 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}
  mark(): void {
    this.until = this.now() + this.windowMs;
  }
  active(): boolean {
    return this.now() < this.until;
  }
  /** Ends it early (the owner said the risky message was dealt with). */
  clear(): void {
    this.until = 0;
  }
}
