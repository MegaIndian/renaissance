/**
 * Finding a Jellyfin server from a browser (F4, ADR 0016). A web page cannot send Jellyfin's UDP
 * broadcast, so this module does what it can without one:
 *
 * - `parseAddress` turns whatever a person pastes into the address field into the addresses to try,
 *   in order: a bare name or IP is tried on `http://…:8096` first (Jellyfin's own port on the home
 *   network), then on https; a Tailscale `*.ts.net` name or a public domain on https first.
 * - `discoveryCandidates` lists the addresses worth guessing: the saved accounts, the hub's Jellyfin,
 *   the page's own host on 8096 and 443, `jellyfin.local`.
 * - `probeServer` asks one address for `GET /System/Info/Public` (public, CORS-enabled) and says why
 *   it failed when it did: a plain-http address blocked on an https page, an untrusted certificate,
 *   a timeout, nothing there, or something there that is not Jellyfin.
 * - `findServers` probes the list in parallel under one deadline.
 *
 * Framework-free: the fetch is passed in; the mobile app reuses it beside its UDP broadcast.
 */
import { z } from 'zod';

import type { Server } from './models';
import { trimTrailingSlashes } from './url';

/** Jellyfin's plain-http port, and the one a bare name or IP is tried on first. */
export const JELLYFIN_HTTP_PORT = 8096;
/** Jellyfin's own https port when it terminates TLS itself. */
export const JELLYFIN_HTTPS_PORT = 8920;
/** How long "Find my server" waits for all its answers together. */
export const DISCOVERY_TIMEOUT_MS = 3_000;
/** How long one typed address may take to answer before the sign-in screen gives up on it. */
export const ADDRESS_TIMEOUT_MS = 8_000;

export type ParsedAddress =
  | { kind: 'empty' }
  | { kind: 'invalid' }
  /** Six digits: a Quick Connect code typed into the address field by mistake. */
  | { kind: 'quickConnectCode'; code: string }
  /**
   * The addresses to try, best first. `explicit`: the person typed the scheme, so there is exactly
   * one candidate and nothing is rewritten.
   */
  | { kind: 'address'; explicit: boolean; candidates: Server[] };

/** Jellyfin's web client pages, pasted from the address bar: the server is what comes before. */
const WEB_CLIENT_PATH = /\/web(?:\/(?:index\.html)?)?$/i;

/** A Server for an absolute http(s) URL, path kept, query and fragment dropped. */
export function serverFromUrl(url: string): Server | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  let path = trimTrailingSlashes(parsed.pathname);
  path = trimTrailingSlashes(path.replace(WEB_CLIENT_PATH, ''));
  path = trimTrailingSlashes(path.replace(/\/index\.html$/i, ''));
  return {
    id: parsed.host,
    kind: 'jellyfin',
    name: parsed.hostname,
    url: `${parsed.origin}${path}`,
  };
}

/** True when signing in to this server would send the password and token in clear text. */
export function isPlainHttp(server: Server): boolean {
  if (!/^http:/i.test(server.url)) return false;
  return !isLoopback(hostOf(server));
}

function hostOf(server: Server): string {
  try {
    return new URL(server.url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

function isIp(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
}

/** A Tailscale MagicDNS name: certificates come from Tailscale, so https answers there. */
export function isTailnetName(host: string): boolean {
  return /\.ts\.net$/i.test(host);
}

/**
 * A name only the home network knows (one label, `.local`, `.lan`, `.home.arpa`, `.internal`) or an
 * IP address: no public certificate can name it, so plain http on Jellyfin's port is the likely door.
 */
export function isPrivateName(host: string): boolean {
  const h = host.toLowerCase();
  return (
    isIp(h) ||
    isLoopback(h) ||
    !h.includes('.') ||
    /\.(local|lan|home|internal|home\.arpa|localdomain)$/.test(h)
  );
}

/**
 * What a person typed or pasted, read generously. Whitespace around the punctuation of an address
 * is dropped ("192.168.1.5 : 8096"), as are a trailing slash, the Jellyfin web client's own path
 * (`/web/index.html#!/home.html`), a query and user details. Words separated by spaces are not an
 * address.
 */
export function parseAddress(input: string): ParsedAddress {
  let text = input
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .trim()
    .replace(/^[<"'(]+|[>"')]+$/g, '');
  if (!text) return { kind: 'empty' };
  const digits = text.replace(/[\s-]/g, '');
  if (/^\d{6}$/.test(digits)) return { kind: 'quickConnectCode', code: digits };
  text = text.replace(/\s*([.:/])\s*/g, '$1');
  if (/\s/.test(text)) return { kind: 'invalid' };
  if (text.startsWith('//')) text = text.slice(2);
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text)?.[1]?.toLowerCase();
  if (scheme && scheme !== 'http' && scheme !== 'https') return { kind: 'invalid' };
  const authority = (scheme ? text.slice(scheme.length + 3) : text).split(/[/?#]/)[0] ?? '';
  const hostAndPort = authority.replace(/^.*@/, '');
  const hostPart = hostAndPort.replace(/:\d*$/, '');
  // Read from the text: the URL parser drops a port that is its scheme's default (http on 80).
  const port = /:(\d+)$/.exec(hostAndPort)?.[1] ?? '';
  // All digits is not a host ("12345" would otherwise become the IP 0.0.48.57).
  if (!hostPart || /^\d+$/.test(hostPart)) return { kind: 'invalid' };
  let url: URL;
  try {
    url = new URL(scheme ? text : `http://${text}`);
  } catch {
    return { kind: 'invalid' };
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  const host = url.hostname;
  if (!host || !/^[a-z0-9.[\]:-]+$/i.test(host)) return { kind: 'invalid' };
  if (scheme) {
    const server = serverFromUrl(url.href);
    return server ? { kind: 'address', explicit: true, candidates: [server] } : { kind: 'invalid' };
  }
  const path = url.pathname;
  const at = (protocol: 'http' | 'https', withPort: string): Server | null =>
    serverFromUrl(`${protocol}://${host}${withPort ? `:${withPort}` : ''}${path}`);
  let order: Array<['http' | 'https', string]>;
  if (port === '443' || port === String(JELLYFIN_HTTPS_PORT)) order = [['https', port]];
  else if (port === '80') order = [['http', port]];
  else if (port)
    order = isTailnetName(host)
      ? [
          ['https', port],
          ['http', port],
        ]
      : [
          ['http', port],
          ['https', port],
        ];
  else if (isTailnetName(host))
    order = [
      ['https', ''],
      ['http', String(JELLYFIN_HTTP_PORT)],
    ];
  else if (isPrivateName(host))
    order = [
      ['http', String(JELLYFIN_HTTP_PORT)],
      ['https', ''],
    ];
  else
    order = [
      ['https', ''],
      ['http', String(JELLYFIN_HTTP_PORT)],
      ['http', ''],
    ];
  const candidates = uniqueServers(order.map(([p, n]) => at(p, n)));
  return candidates.length ? { kind: 'address', explicit: false, candidates } : { kind: 'invalid' };
}

function uniqueServers(list: Array<Server | null>): Server[] {
  const seen = new Set<string>();
  const out: Server[] = [];
  for (const server of list) {
    if (!server || seen.has(server.url)) continue;
    seen.add(server.url);
    out.push(server);
  }
  return out;
}

/** Where a guessed address came from; failures are worth showing only for the known ones. */
export type CandidateSource = 'saved' | 'hub' | 'page' | 'guess';

export interface Candidate {
  server: Server;
  source: CandidateSource;
}

const SOURCE_RANK: Record<CandidateSource, number> = { saved: 0, hub: 1, page: 2, guess: 3 };

/**
 * The addresses "Find my server" tries without a broadcast, best first and each once: every saved
 * account's server, the hub's Jellyfin, the page's own origin and its host on 8096 (http) and 443
 * (https) for an app served from the same box as Jellyfin, then `http://jellyfin.local:8096`.
 */
export function discoveryCandidates(input: {
  pageUrl?: string | null;
  saved?: readonly string[];
  hub?: string | null;
}): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const add = (url: string | null | undefined, source: CandidateSource): void => {
    const server = url ? serverFromUrl(url) : null;
    if (!server || seen.has(server.url)) return;
    seen.add(server.url);
    out.push({ server, source });
  };
  for (const url of input.saved ?? []) add(url, 'saved');
  add(input.hub, 'hub');
  const page = input.pageUrl ? serverFromUrl(input.pageUrl) : null;
  if (page) {
    const origin = new URL(page.url);
    add(origin.origin, 'page');
    // `hostname` keeps an IPv6 address in its brackets, so it pastes back into a URL as it is.
    add(`http://${origin.hostname}:${JELLYFIN_HTTP_PORT}`, 'page');
    add(`https://${origin.hostname}`, 'page');
  }
  add(`http://jellyfin.local:${JELLYFIN_HTTP_PORT}`, 'guess');
  return out;
}

/** What `GET /System/Info/Public` answers on any Jellyfin, signed in or not. */
const PublicInfo = z.object({
  Id: z.string().min(1),
  ServerName: z.string().nullish(),
  Version: z.string().nullish(),
  ProductName: z.string().nullish(),
});

export interface FoundServer {
  server: Server;
  /** The server's own name (Dashboard > General), or the host when it has none. */
  name: string;
  version: string | null;
  /** Jellyfin's id for the server: the same box reached at two addresses has one id. */
  serverId: string;
}

/**
 * Why an address did not answer as Jellyfin.
 * - `needsHttps`: the page is on https and the address is plain http, which the browser blocks.
 * - `certificate`: https answered with a certificate this device does not trust.
 * - `timeout`: no answer in time. `unreachable`: nothing answered.
 * - `notJellyfin`: something answered, but not Jellyfin's public info.
 * - `serverError`: it answered with a server error (5xx), as Jellyfin starting up or a proxy in
 *   front of a stopped Jellyfin does; `status` says which.
 */
export type ProbeFailure =
  'needsHttps' | 'certificate' | 'timeout' | 'unreachable' | 'notJellyfin' | 'serverError';

/** Why one address failed; `status` only for `serverError`. */
export interface ProbeFailureDetail {
  server: Server;
  failure: ProbeFailure;
  status?: number;
}

export type ProbeResult = { ok: true; found: FoundServer } | ({ ok: false } & ProbeFailureDetail);

export interface ProbeOptions {
  fetch: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** The page's protocol (`location.protocol`): an https page cannot reach a plain-http address. */
  pageProtocol?: string;
  /**
   * The address is known to serve Jellyfin over https (typed with `https://`, or saved). A browser
   * says nothing about why a request failed; for such an address on a private name, a refusal that
   * is not a timeout is read as an untrusted certificate, the usual cause there.
   */
  expected?: boolean;
}

/** The TLS error codes Node and React Native put on a failed request's cause. */
const TLS_CODE = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|TLS|SSL/i;

function errorCode(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const code = cause?.code ?? (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

/** Ask one address for Jellyfin's public info, with a timeout, and say why it failed if it did. */
export async function probeServer(server: Server, options: ProbeOptions): Promise<ProbeResult> {
  const https = /^https:/i.test(server.url);
  if (options.pageProtocol === 'https:' && !https && !isLoopback(hostOf(server))) {
    return { ok: false, server, failure: 'needsHttps' };
  }
  if (options.signal?.aborted) return { ok: false, server, failure: 'timeout' };
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? ADDRESS_TIMEOUT_MS);
  const onAbort = (): void => controller.abort();
  options.signal?.addEventListener('abort', onAbort);
  try {
    let response: Response;
    try {
      response = await options.fetch(`${server.url}/System/Info/Public`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut || controller.signal.aborted) return { ok: false, server, failure: 'timeout' };
      if (https && TLS_CODE.test(errorCode(error))) {
        return { ok: false, server, failure: 'certificate' };
      }
      if (https && options.expected && isPrivateName(hostOf(server))) {
        return { ok: false, server, failure: 'certificate' };
      }
      return { ok: false, server, failure: 'unreachable' };
    }
    if (response.status >= 500) {
      return { ok: false, server, failure: 'serverError', status: response.status };
    }
    if (!response.ok) return { ok: false, server, failure: 'notJellyfin' };
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      const late = timedOut || controller.signal.aborted;
      return { ok: false, server, failure: late ? 'timeout' : 'notJellyfin' };
    }
    const info = PublicInfo.safeParse(body);
    if (!info.success) return { ok: false, server, failure: 'notJellyfin' };
    if (info.data.ProductName && !/jellyfin/i.test(info.data.ProductName)) {
      return { ok: false, server, failure: 'notJellyfin' };
    }
    return {
      ok: true,
      found: {
        server,
        name: info.data.ServerName?.trim() || server.name,
        version: info.data.Version ?? null,
        serverId: info.data.Id,
      },
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/** The failure worth telling the person about: one they can fix first, then one that just failed. */
const FAILURE_RANK: Record<ProbeFailure, number> = {
  certificate: 0,
  needsHttps: 1,
  notJellyfin: 2,
  serverError: 3,
  timeout: 4,
  unreachable: 5,
};

export function worstFailure<T extends { failure: ProbeFailure }>(
  failures: readonly T[],
): T | null {
  let best: T | null = null;
  for (const f of failures)
    if (!best || FAILURE_RANK[f.failure] < FAILURE_RANK[best.failure]) best = f;
  return best;
}

/**
 * The typed address's candidates, probed together; the first in order that answers wins, so a
 * slower preferred address still beats a quicker later one. Otherwise every failure, for the
 * screen to pick what to say (`worstFailure`). A plain-http fallback blocked on an https page
 * after an https candidate was tried is left out: https was the address meant, and its own
 * failure is the one to tell.
 */
export async function resolveAddress(
  candidates: readonly Server[],
  probe: (server: Server) => Promise<ProbeResult>,
): Promise<{ ok: true; found: FoundServer } | { ok: false; failures: ProbeFailureDetail[] }> {
  const pending = candidates.map((server) =>
    probe(server).catch((): ProbeResult => ({ ok: false, server, failure: 'unreachable' })),
  );
  const failures: ProbeFailureDetail[] = [];
  let httpsTried = false;
  for (const [i, result] of pending.entries()) {
    const r = await result;
    if (r.ok) return { ok: true, found: r.found };
    if (!(r.failure === 'needsHttps' && httpsTried)) {
      const { ok: _ok, ...detail } = r;
      failures.push(detail);
    }
    if (/^https:/i.test(candidates[i]?.url ?? '')) httpsTried = true;
  }
  return { ok: false, failures };
}

/** The hub's answer to `GET /server-info`: the Jellyfin address it was set up with. */
const HubServerInfo = z.object({ jellyfin: z.object({ url: z.string().nullable() }) });

/** The Jellyfin address the hub knows, or null when there is no hub there or it has none. */
export async function hubJellyfinAddress(
  hubUrl: string,
  options: { fetch: typeof fetch; signal?: AbortSignal },
): Promise<string | null> {
  try {
    const response = await options.fetch(`${trimTrailingSlashes(hubUrl)}/server-info`, {
      headers: { Accept: 'application/json' },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok) return null;
    const info = HubServerInfo.safeParse(await response.json());
    return info.success ? info.data.jellyfin.url : null;
  } catch {
    return null;
  }
}

export interface FindResult {
  /** One card per address that answered as Jellyfin, saved addresses first, then the hub's. */
  found: Array<FoundServer & { source: CandidateSource }>;
  /** Why each other address failed. */
  failures: Array<{ server: Server; source: CandidateSource; failure: ProbeFailure }>;
}

/**
 * "Find my server": every candidate at once, plus the hub's Jellyfin as soon as the hub names it,
 * all within one deadline (3 s), so the button never leaves the person waiting longer than that.
 */
export async function findServers(options: {
  candidates: readonly Candidate[];
  /** Asks the hub for its Jellyfin address; it shares the deadline. */
  hub?: (signal: AbortSignal) => Promise<string | null>;
  fetch: typeof fetch;
  pageProtocol?: string;
  timeoutMs?: number;
}): Promise<FindResult> {
  const timeoutMs = options.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const seen = new Set(options.candidates.map((c) => c.server.url));
  const probe = (candidate: Candidate): Promise<ProbeResult & { source: CandidateSource }> =>
    probeServer(candidate.server, {
      fetch: options.fetch,
      timeoutMs,
      signal: deadline.signal,
      ...(options.pageProtocol ? { pageProtocol: options.pageProtocol } : {}),
      expected: candidate.source === 'saved' || candidate.source === 'hub',
    }).then((r) => ({ ...r, source: candidate.source }));
  const fromHub = options.hub
    ? options
        .hub(deadline.signal)
        .catch(() => null)
        .then(async (url) => {
          const server = url ? serverFromUrl(url) : null;
          if (!server || seen.has(server.url)) return [];
          seen.add(server.url);
          return [await probe({ server, source: 'hub' })];
        })
    : Promise.resolve([]);
  try {
    const results = [...(await Promise.all(options.candidates.map(probe))), ...(await fromHub)];
    const found: FindResult['found'] = [];
    const failures: FindResult['failures'] = [];
    for (const r of results) {
      if (r.ok) found.push({ ...r.found, source: r.source });
      else failures.push({ server: r.server, source: r.source, failure: r.failure });
    }
    found.sort((a, b) => SOURCE_RANK[a.source] - SOURCE_RANK[b.source]);
    return { found, failures };
  } finally {
    clearTimeout(timer);
  }
}
