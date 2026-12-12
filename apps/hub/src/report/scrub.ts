/**
 * What a crash report may carry once it leaves the house (F71, ADR 0025). The hub's own error log
 * keeps the full row; an event forwarded to Sentry or GlitchTip goes through here first. Nothing
 * that signs in (Jellyfin tokens, API keys, passwords, cookies), nobody's name, no server address
 * and no song, album or artist unless the device ticked "include what was playing".
 */

export interface ScrubOptions {
  /** Keep song, album and artist names (the device's "include what was playing"). */
  playing: boolean;
  /** Exact strings to blank wherever they appear: profile names, a song title when not playing. */
  redact?: readonly string[];
}

/** Keys whose value is never sent, whatever it holds. */
const SECRET_KEY = /token|key|pass(word)?|secret|auth|cookie|session|dsn|signature|credential/i;
/** Keys that name a person. */
const PERSON_KEY = /^(who|user|users|user_?name|user_?id|profile|profiles|email|name_?of_?user)$/i;
/** Keys that name what was playing, or a file whose path names it. */
const PLAYING_KEY =
  /^(song|songs|title|track|tracks|album|albums|artist|artists|name|query|q|lyrics|playing|path|file|filename|folder|dir|directory)$/i;
/** Headers a forwarded event may keep; every other header is dropped. */
const SAFE_HEADERS = new Set(['user-agent', 'accept-language', 'content-type']);

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#"'<>]+([^\s?#"'<>]*)(?:[?#][^\s"'<>]*)?/gi;
const PARAM_RE =
  /\b(api_?key|access_?token|token|x-emby-token|x-mediabrowser-token|auth|key|password|pass|sig|signature|hmac|hdnea|exp|deviceid|device_?id)=([^\s&"',;]+)/gi;

/** One string as it may leave the house. */
export function scrubText(text: string, options: ScrubOptions = { playing: false }): string {
  let out = text
    // A URL keeps its path only: no scheme, host, port, user, query or fragment.
    .replace(URL_RE, (_m, path: string) => `<server>${path}`)
    // `api_key=…`, `token=…` and the like, wherever they are.
    .replace(PARAM_RE, '$1=<redacted>')
    // Jellyfin's own header (`MediaBrowser Client="…", Token="…"`) and bearer tokens.
    .replace(/\b(Token|DeviceId|Device)="[^"]*"/g, '$1="<redacted>"')
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer <redacted>')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, 'Basic <redacted>')
    // A server address written without a scheme.
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, '<address>')
    .replace(/\[[0-9a-f:]+\](?::\d{1,5})?/gi, '<address>')
    .replace(/\blocalhost(?::\d{1,5})?\b/gi, '<address>')
    // An e-mail address.
    .replace(/[^\s@"'<>()]+@[^\s@"'<>()]+\.[a-z]{2,}/gi, '<email>')
    // Long hex or base64url runs: Jellyfin tokens are 32 hex characters.
    .replace(/\b[a-f0-9]{24,}\b/gi, '<redacted>')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '<redacted>');
  for (const word of options.redact ?? []) {
    if (word.trim().length < 2) continue;
    out = out.split(word).join('<redacted>');
  }
  return out.slice(0, 1000);
}

/** Every string the value holds, scrubbed; keys that are never sent are left out. */
export function scrubValue(value: unknown, options: ScrubOptions, depth = 0): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return scrubText(value, options);
  if (value instanceof Error) return scrubText(`${value.name}: ${value.message}`, options);
  if (depth >= 4) return undefined;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => scrubValue(v, options, depth + 1));
  if (typeof value === 'object')
    return scrubRecord(value as Record<string, unknown>, options, depth);
  return undefined;
}

/** An object's fields as a forwarded event may carry them. */
export function scrubRecord(
  record: Record<string, unknown>,
  options: ScrubOptions,
  depth = 0,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record).slice(0, 40)) {
    if (SECRET_KEY.test(key) || PERSON_KEY.test(key)) continue;
    if (!options.playing && PLAYING_KEY.test(key)) continue;
    if (/^(url|href|server|host|base_?url|address|origin)$/i.test(key) && typeof value !== 'string')
      continue;
    const clean = scrubValue(value, options, depth + 1);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

/** Headers by allow-list: the browser's name and language stay, everything else goes. */
export function scrubHeaders(
  headers: Record<string, string | string[] | undefined>,
  options: ScrubOptions = { playing: false },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!SAFE_HEADERS.has(name.toLowerCase()) || value === undefined) continue;
    out[name] = scrubText(Array.isArray(value) ? value.join(', ') : value, options).slice(0, 300);
  }
  return out;
}

/** A breadcrumb (an earlier problem in the same report) with its text and data scrubbed. */
export interface Breadcrumb {
  timestamp?: string;
  category: string;
  message: string;
  level?: 'warning' | 'error';
  data?: Record<string, unknown>;
}

export function scrubBreadcrumbs(
  crumbs: readonly Breadcrumb[],
  options: ScrubOptions,
): Breadcrumb[] {
  return crumbs.slice(-20).map((c) => ({
    ...(c.timestamp ? { timestamp: c.timestamp } : {}),
    category: scrubText(c.category, options).slice(0, 40),
    message: scrubText(c.message, options),
    ...(c.level ? { level: c.level } : {}),
    ...(c.data ? { data: scrubRecord(c.data, options) } : {}),
  }));
}
