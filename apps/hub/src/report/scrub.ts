/**
 * What a crash report may carry once it leaves the house (F71, ADR 0025). The hub's own error log
 * keeps the full row; an event forwarded to Sentry or GlitchTip goes through here first. Nothing
 * that signs in (Jellyfin tokens, API keys, passwords, cookies), nobody's name, no server address
 * and no song, album or artist unless the device ticked "include what was playing".
 */

export interface ScrubOptions {
  /** Keep song, album and artist names (the device's "include what was playing"). */
  playing: boolean;
  /**
   * Strings to blank wherever they appear, ignoring case: profile names, the configured services'
   * host names and secrets, a song title when not playing.
   */
  redact?: readonly string[];
}

/** Longest string the patterns ever see: a 60 kB value must not stall the hub. */
const MAX_IN = 2000;
/** Longest string an event carries. */
const MAX_OUT = 1000;

/** Keys whose value is never sent, whatever it holds. */
const SECRET_KEY = /token|key|pass(word)?|secret|auth|cookie|session|dsn|signature|credential/i;
/** Keys that name a person. */
const PERSON_KEY = /who|user|profile|email|member|display_?name|owner/i;
/** Keys that name what was playing, or a file whose path names it. */
const PLAYING_KEY =
  /song|title|track|album|artist|name|query|^q$|search|term|lyric|playing|path|file|folder|^dir|directory|^id$/i;
/** Keys that hold a server's address; a `url` keeps its path through `scrubText` instead. */
const SERVER_KEY = /^(server|host|hostname|base_?url|address|origin|remote)$|server_?url/i;
/** Headers a forwarded event may keep; every other header is dropped. */
const SAFE_HEADERS = new Set(['user-agent', 'accept-language', 'content-type']);

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#"'<>]+([^\s?#"'<>]*)(?:[?#][^\s"'<>]*)?/gi;
/** `api_key=…`, `"token": "…"`, `password: …`: the name, then `=` or `:`, then the value. */
const PARAM_RE =
  /\b(api[_-]?key|access[_-]?token|token|x-emby-token|x-mediabrowser-token|x-emby-authorization|authorization|auth|key|password|passwd|pass|pwd|secret|sig|signature|hmac|hdnea|deviceid|device[_-]?id)(["']?\s*[:=]\s*["']?)([^\s&"',;}]+)/gi;
/** Host names a house uses for its own machines, with or without a port. */
const LOCAL_HOST_RE =
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:lan|local|localdomain|home|home\.arpa|internal|intranet|corp|private)(?::\d{1,5})?\b/gi;
/** Any `name:port` or `name.tld:port`. */
const HOST_PORT_RE = /(?<!:)\b[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*:\d{2,5}\b/gi;
/** Node's DNS and socket errors name the host they tried. */
const DNS_RE = /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|getaddrinfo \w+)\s+\S+/g;
const IPV6_RE =
  /\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b|(?<![\w:])(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4})?\b/gi;
const JWT_RE = /\beyJ[\w-]+\.[\w-]+\.[\w-]*/g;
const DEEZER_RE = /\bdz:(track|album|artist):\d+/g;

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** One string as it may leave the house. */
export function scrubText(text: string, options: ScrubOptions = { playing: false }): string {
  let out = text.slice(0, MAX_IN);
  // `api_key%3D…` and `https%3A%2F%2F…` read the same as their plain forms below.
  if (/%[0-9a-f]{2}/i.test(out)) {
    try {
      out = decodeURIComponent(out);
    } catch {
      /* a broken escape stays as it is */
    }
  }
  out = out
    // A URL keeps its path only: no scheme, host, port, user, query or fragment.
    .replace(URL_RE, (_m, path: string) => `<server>${path}`)
    .replace(JWT_RE, '<redacted>')
    .replace(PARAM_RE, '$1$2<redacted>')
    // Jellyfin's own header (`MediaBrowser Client="…", Token="…"`) and bearer tokens.
    .replace(/\b(Token|DeviceId|Device|UserId)="[^"]*"/gi, '$1="<redacted>"')
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer <redacted>')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, 'Basic <redacted>')
    // Server addresses written without a scheme.
    .replace(DNS_RE, '$1 <address>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, '<address>')
    .replace(/\[[0-9a-f:]+\](?::\d{1,5})?/gi, '<address>')
    .replace(IPV6_RE, '<address>')
    .replace(LOCAL_HOST_RE, '<address>')
    .replace(/\blocalhost(?::\d{1,5})?\b/gi, '<address>')
    .replace(HOST_PORT_RE, '<address>')
    // An e-mail address.
    .replace(/[^\s@"'<>()]{1,64}@[^\s@"'<>()]{1,255}\.[a-z]{2,}/gi, '<email>')
    // Long hex or base64url runs: Jellyfin, Lidarr and slskd keys are 32 hex characters.
    .replace(/\b[a-f0-9]{24,}\b/gi, '<redacted>')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '<redacted>');
  if (!options.playing) out = out.replace(DEEZER_RE, 'dz:$1:<id>');
  for (const word of options.redact ?? []) {
    const w = word.trim();
    if (w.length < 2) continue;
    // Whole words, any case: "Al" never blanks "Album".
    out = out.replace(
      new RegExp(`(?<![\\p{L}\\p{N}])${escape(w)}(?![\\p{L}\\p{N}])`, 'giu'),
      '<redacted>',
    );
  }
  return out.slice(0, MAX_OUT);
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
    if (SECRET_KEY.test(key) || PERSON_KEY.test(key) || SERVER_KEY.test(key)) continue;
    if (!options.playing && PLAYING_KEY.test(key)) continue;
    if (/url|href/i.test(key) && typeof value !== 'string') continue;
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

/** The song, album and artist strings a detail names, and their parts, to blank in free text. */
export function namedInDetail(detail: Record<string, unknown> | undefined): string[] {
  if (!detail) return [];
  return Object.entries(detail)
    .filter(([key, v]) => typeof v === 'string' && /song|title|track|album|artist/i.test(key))
    .flatMap(([, v]) => [v as string, ...(v as string).split(/\s+[—–-]\s+/)]);
}

/** A breadcrumb (an earlier problem in the same report) with its text and data scrubbed. */
export interface Breadcrumb {
  timestamp?: string;
  category: string;
  message: string;
  level?: 'warning' | 'error';
  data?: Record<string, unknown>;
}

/** Breadcrumbs never keep a song: each one's own detail is blanked from its message too. */
export function scrubBreadcrumbs(
  crumbs: readonly Breadcrumb[],
  options: ScrubOptions,
): Breadcrumb[] {
  return crumbs.slice(-20).map((c) => {
    const own = { playing: false, redact: [...(options.redact ?? []), ...namedInDetail(c.data)] };
    const data = c.data ? scrubRecord(c.data, own) : undefined;
    return {
      ...(c.timestamp ? { timestamp: c.timestamp } : {}),
      category: scrubText(c.category, own).slice(0, 40),
      message: scrubText(c.message, own),
      ...(c.level ? { level: c.level } : {}),
      ...(data && Object.keys(data).length ? { data } : {}),
    };
  });
}
