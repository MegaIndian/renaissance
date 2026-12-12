/**
 * Spotify sign-in import (F59): the Authorization Code flow with PKCE that a browser runs with the
 * person's own Spotify app (their client id, no client secret anywhere), a small Web API reader
 * that follows pages and waits out rate limits, and the mapping from Spotify's items to the
 * import rows the CSV import (F58, `playlist-import.ts`) already matches. Framework-free: the
 * screen hands in `fetch`, a clock and its abort signal. Only the import screen loads this module.
 */
import { z } from 'zod';

import type { Artist } from './models';
import { normalizeIsrc, normalizeText } from './playlist-import';
import type { CsvTrack } from './playlist-import';

export const SPOTIFY_ACCOUNTS_URL = 'https://accounts.spotify.com';
export const SPOTIFY_API_URL = 'https://api.spotify.com/v1';

/** Read-only: the person's playlists (own and collaborative), Liked Songs and followed artists. */
export const SPOTIFY_SCOPES = [
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-library-read',
  'user-follow-read',
] as const;

/** A Spotify client id is 32 hex characters, as the developer dashboard shows it. */
export function isSpotifyClientId(value: string): boolean {
  return /^[0-9a-f]{32}$/i.test(value.trim());
}

/**
 * Spotify accepts an https redirect, or http on a loopback address written as an IP
 * (`127.0.0.1`, `[::1]`); `localhost` and plain http elsewhere are refused at the dashboard.
 */
export function spotifyAcceptsRedirect(redirectUri: string): boolean {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]');
}

// --- PKCE -------------------------------------------------------------------------------------

type RandomBytes = (bytes: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>;

const defaultRandom: RandomBytes = (bytes) => globalThis.crypto.getRandomValues(bytes);

export function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The PKCE code verifier: 64 random bytes, 86 characters of base64url (RFC 7636 allows 43 to 128). */
export function createVerifier(random: RandomBytes = defaultRandom): string {
  return base64url(random(new Uint8Array(64)));
}

/** The `state` that ties the answer to this browser's request: 32 random bytes. */
export function createState(random: RandomBytes = defaultRandom): string {
  return base64url(random(new Uint8Array(32)));
}

/** S256 challenge: base64url(SHA-256(verifier)). */
export async function codeChallenge(verifier: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier),
  );
  return base64url(new Uint8Array(digest));
}

export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  accountsUrl?: string;
}

/** Where the browser goes to sign in: Spotify's consent page for the read-only scopes. */
export function authorizeUrl({
  clientId,
  redirectUri,
  state,
  challenge,
  accountsUrl = SPOTIFY_ACCOUNTS_URL,
}: AuthorizeRequest): string {
  const url = new URL('/authorize', accountsUrl);
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: SPOTIFY_SCOPES.join(' '),
    state,
    code_challenge_method: 'S256',
    code_challenge: challenge,
  }).toString();
  return url.toString();
}

/** What came back on the redirect: a code to exchange, a refusal, or nothing of ours. */
export type SpotifyCallback =
  | { kind: 'code'; code: string; state: string }
  | { kind: 'error'; error: string; state: string }
  | { kind: 'none' };

export function readCallback(search: string): SpotifyCallback {
  const params = new URLSearchParams(search);
  const state = params.get('state');
  if (!state) return { kind: 'none' };
  const code = params.get('code');
  if (code) return { kind: 'code', code, state };
  const error = params.get('error');
  if (error) return { kind: 'error', error, state };
  return { kind: 'none' };
}

/** Constant-time comparison, so a forged `state` learns nothing from timing. */
export function sameState(a: string, b: string): boolean {
  if (a.length !== b.length || !a) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type SpotifyErrorReason =
  'unauthorized' | 'forbidden' | 'rateLimited' | 'network' | 'server' | 'refused' | 'cancelled';

export class SpotifyError extends Error {
  constructor(
    readonly reason: SpotifyErrorReason,
    /** For `rateLimited`: the seconds Spotify asked to wait. */
    readonly retryAfter?: number,
  ) {
    super(`spotify: ${reason}`);
    this.name = 'SpotifyError';
  }
}

export interface SpotifyToken {
  accessToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

const TokenResponse = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.number().positive().optional(),
});

export interface ExchangeRequest {
  clientId: string;
  code: string;
  redirectUri: string;
  verifier: string;
  accountsUrl?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  now?: () => number;
}

/**
 * Trade the code for an access token, proving the verifier. The refresh token Spotify also sends
 * is dropped: a sign-in lasts as long as its access token (an hour), and nothing long-lived is kept.
 */
export async function exchangeCode({
  clientId,
  code,
  redirectUri,
  verifier,
  accountsUrl = SPOTIFY_ACCOUNTS_URL,
  fetch: fetchFn = globalThis.fetch,
  signal,
  now = Date.now,
}: ExchangeRequest): Promise<SpotifyToken> {
  let response: Response;
  try {
    response = await fetchFn(new URL('/api/token', accountsUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
      credentials: 'omit',
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw new SpotifyError(signal?.aborted ? 'cancelled' : 'network');
  }
  if (!response.ok) throw new SpotifyError(response.status >= 500 ? 'server' : 'refused');
  const parsed = TokenResponse.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new SpotifyError('server');
  return {
    accessToken: parsed.data.access_token,
    expiresAt: now() + (parsed.data.expires_in ?? 3600) * 1000,
  };
}

// --- Web API reader ---------------------------------------------------------------------------

export interface SpotifyClientOptions {
  token: SpotifyToken;
  apiUrl?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Waits `ms`, rejecting when the signal aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Longest single wait a 429 may ask for before the read gives up and says so. */
  maxWaitSeconds?: number;
  /** Told each time Spotify asks to wait, so the screen can say why it paused. */
  onWait?: (seconds: number) => void;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SpotifyError('cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    const stop = (): void => {
      clearTimeout(timer);
      reject(new SpotifyError('cancelled'));
    };
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** Seconds from a Retry-After header (seconds or an HTTP date); 5 s when it is missing or odd. */
export function retryAfterSeconds(header: string | null, now = Date.now()): number {
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - now) / 1000));
  }
  return 5;
}

const SERVER_RETRIES = 3;
/** 429s in a row on one request before the read stops and says so. */
const RATE_LIMIT_RETRIES = 10;

export interface SpotifyClient {
  /** One GET of an API path (`/me/playlists?limit=50`) or a `next` URL Spotify handed back. */
  get(pathOrUrl: string): Promise<unknown>;
}

export function createSpotifyClient({
  token,
  apiUrl = SPOTIFY_API_URL,
  fetch: fetchFn = globalThis.fetch,
  signal,
  sleep = abortableSleep,
  maxWaitSeconds = 120,
  onWait,
}: SpotifyClientOptions): SpotifyClient {
  const base = apiUrl.replace(/\/+$/, '');
  const origin = new URL(base).origin;
  const prefix = new URL(base).pathname.replace(/\/+$/, '');
  const resolve = (pathOrUrl: string): string => {
    const url = pathOrUrl.startsWith('/') ? `${base}${pathOrUrl}` : pathOrUrl;
    // The token goes to the Web API and nowhere else, whatever a `next` link says.
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new SpotifyError('server');
    }
    // `/v1` or below it: `/v1evil` on the same host is not the Web API.
    const inside = parsed.pathname === prefix || parsed.pathname.startsWith(`${prefix}/`);
    if (parsed.origin !== origin || !inside) {
      throw new SpotifyError('server');
    }
    return parsed.toString();
  };
  return {
    async get(pathOrUrl) {
      const url = resolve(pathOrUrl);
      let serverFailures = 0;
      let rateLimits = 0;
      for (;;) {
        if (signal?.aborted) throw new SpotifyError('cancelled');
        let response: Response;
        try {
          response = await fetchFn(url, {
            headers: { authorization: `Bearer ${token.accessToken}` },
            credentials: 'omit',
            ...(signal ? { signal } : {}),
          });
        } catch {
          throw new SpotifyError(signal?.aborted ? 'cancelled' : 'network');
        }
        if (response.status === 429) {
          // At least a second, so a `Retry-After: 0` never turns into a tight loop.
          const wait = Math.max(1, retryAfterSeconds(response.headers.get('retry-after')));
          rateLimits += 1;
          if (wait > maxWaitSeconds || rateLimits > RATE_LIMIT_RETRIES) {
            throw new SpotifyError('rateLimited', wait);
          }
          onWait?.(wait);
          await sleep(wait * 1000, signal);
          continue;
        }
        if (response.status >= 500) {
          serverFailures += 1;
          if (serverFailures > SERVER_RETRIES) throw new SpotifyError('server');
          await sleep(1000 * 2 ** (serverFailures - 1), signal);
          continue;
        }
        if (response.status === 401) throw new SpotifyError('unauthorized');
        if (response.status === 403 || response.status === 404) {
          throw new SpotifyError('forbidden');
        }
        if (!response.ok) throw new SpotifyError('server');
        try {
          return (await response.json()) as unknown;
        } catch {
          throw new SpotifyError(signal?.aborted ? 'cancelled' : 'server');
        }
      }
    },
  };
}

const Paging = z.object({
  items: z.array(z.unknown()),
  next: z.string().nullable().optional(),
  total: z.number().optional(),
});

/** How a page is found in a response: most are the page itself, followed artists sit under `artists`. */
type PagePick = (body: unknown) => unknown;

const ownPage: PagePick = (body) => body;

export interface PageProgress {
  /** Items read so far. */
  read: number;
  /** The total Spotify reported, when it did. */
  total?: number | undefined;
}

/**
 * Every item behind a paged endpoint, following `next` until it ends. Fails after `maxPages` (a
 * guard against a `next` that loops) rather than hand back a list cut short.
 */
export async function readAll(
  client: SpotifyClient,
  firstPath: string,
  {
    pick = ownPage,
    onPage,
    maxPages = 2000,
  }: { pick?: PagePick; onPage?: (progress: PageProgress) => void; maxPages?: number } = {},
): Promise<unknown[]> {
  const items: unknown[] = [];
  let next: string | null | undefined = firstPath;
  for (let pages = 0; next && pages < maxPages; pages++) {
    const parsed = Paging.safeParse(pick(await client.get(next)));
    if (!parsed.success) throw new SpotifyError('server');
    items.push(...parsed.data.items);
    onPage?.({ read: items.length, total: parsed.data.total });
    next = parsed.data.next;
  }
  if (next) throw new SpotifyError('server');
  return items;
}

// --- What the person has ----------------------------------------------------------------------

const Named = z.object({ name: z.string().nullable().optional() });

const RawTrack = z.object({
  type: z.string().optional(),
  id: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  uri: z.string().nullable().optional(),
  duration_ms: z.number().nullable().optional(),
  is_local: z.boolean().optional(),
  artists: z.array(Named).nullable().optional(),
  album: Named.nullable().optional(),
  external_ids: z.object({ isrc: z.string().nullable().optional() }).nullable().optional(),
});

/** A playlist entry, a saved track: the song is `item` (since February 2026) or `track` (before). */
const RawEntry = z.object({
  item: z.unknown().optional(),
  track: z.unknown().optional(),
});

const RawPlaylist = z.object({
  id: z.string(),
  name: z.string().nullable().optional(),
  collaborative: z.boolean().optional(),
  owner: z.object({ id: z.string().optional() }).nullable().optional(),
  // `items` since February 2026, `tracks` before; both are `{ href, total }` here.
  items: z.object({ total: z.number().optional() }).nullable().optional(),
  tracks: z.object({ total: z.number().optional() }).nullable().optional(),
});

const RawArtist = z.object({ id: z.string(), name: z.string().nullable().optional() });

const Me = z.object({ id: z.string() });

export interface SpotifyPlaylist {
  id: string;
  name: string;
  /** Songs Spotify says it holds; 0 when it did not say. */
  total: number;
  /** Spotify shares the songs only of playlists the person owns or collaborates on. */
  readable: boolean;
}

export interface SpotifyArtist {
  id: string;
  name: string;
}

export interface SpotifySources {
  playlists: SpotifyPlaylist[];
  likedTotal: number;
  artists: SpotifyArtist[];
}

/** One song of a playlist or of Liked Songs as an import row; null for an episode or an empty slot. */
export function spotifyTrackToRow(raw: unknown, index: number): CsvTrack | null {
  const entry = RawEntry.safeParse(raw);
  const inner = entry.success ? (entry.data.item ?? entry.data.track) : undefined;
  const parsed = RawTrack.safeParse(inner ?? raw);
  if (!parsed.success) return null;
  const track = parsed.data;
  if (track.type && track.type !== 'track') return null;
  const title = track.name?.trim();
  if (!title) return null;
  const row: CsvTrack = {
    index,
    title,
    artists: (track.artists ?? []).flatMap((a) => (a.name?.trim() ? [a.name.trim()] : [])),
    album: track.album?.name?.trim() ?? '',
  };
  if (track.duration_ms && track.duration_ms > 0) row.durationMs = track.duration_ms;
  const isrc = normalizeIsrc(track.external_ids?.isrc);
  if (isrc) row.isrc = isrc;
  if (track.uri) row.uri = track.uri;
  return row;
}

/** All rows of a list of entries, numbered in order; the count of entries that held no song. */
export function spotifyRows(entries: readonly unknown[]): { tracks: CsvTrack[]; skipped: number } {
  const tracks: CsvTrack[] = [];
  let skipped = 0;
  for (const entry of entries) {
    const row = spotifyTrackToRow(entry, tracks.length);
    if (row) tracks.push(row);
    else skipped += 1;
  }
  return { tracks, skipped };
}

/** The person's playlists, Liked Songs count and followed artists, every page of each. */
export async function readSources(
  client: SpotifyClient,
  onPage?: (progress: PageProgress) => void,
): Promise<SpotifySources> {
  const me = Me.safeParse(await client.get('/me'));
  if (!me.success) throw new SpotifyError('server');
  const playlists = (await readAll(client, '/me/playlists?limit=50', onPage ? { onPage } : {}))
    .flatMap((raw) => {
      const p = RawPlaylist.safeParse(raw);
      if (!p.success) return [];
      const { id, name, collaborative, owner, items, tracks } = p.data;
      return [
        {
          id,
          name: name?.trim() || id,
          total: items?.total ?? tracks?.total ?? 0,
          readable: owner?.id === me.data.id || collaborative === true,
        },
      ];
    })
    .sort((a, b) => Number(b.readable) - Number(a.readable));
  // Only a count: a refusal here leaves Liked Songs at 0 instead of losing the playlists too.
  const liked = Paging.safeParse(
    await client.get('/me/tracks?limit=1').catch((error: unknown) => {
      if (error instanceof SpotifyError && error.reason === 'forbidden') return null;
      throw error;
    }),
  );
  // Likewise a refused followed-artists read leaves that list empty.
  const artists = (
    await readAll(client, '/me/following?type=artist&limit=50', {
      pick: (body) => (body as { artists?: unknown } | null)?.artists,
    }).catch((error: unknown) => {
      if (error instanceof SpotifyError && error.reason === 'forbidden') return [];
      throw error;
    })
  ).flatMap((raw) => {
    const a = RawArtist.safeParse(raw);
    return a.success && a.data.name?.trim() ? [{ id: a.data.id, name: a.data.name.trim() }] : [];
  });
  return { playlists, likedTotal: liked.success ? (liked.data.total ?? 0) : 0, artists };
}

export function playlistItemsPath(playlistId: string): string {
  return `/playlists/${encodeURIComponent(playlistId)}/items?limit=100`;
}

export const LIKED_SONGS_PATH = '/me/tracks?limit=50';

// --- Followed artists -------------------------------------------------------------------------

export interface ArtistMatch {
  spotify: SpotifyArtist;
  artist: Artist;
}

export interface FollowedArtists {
  /** In the library: the ones to favourite (and those that already are). */
  inLibrary: ArtistMatch[];
  /** Not in the library, in Spotify's order. */
  missing: SpotifyArtist[];
}

/** Followed artists against the library's artists, by name as the matcher normalizes it. */
export function matchFollowedArtists(
  followed: readonly SpotifyArtist[],
  library: readonly Artist[],
): FollowedArtists {
  const byName = new Map<string, Artist>();
  for (const artist of library) {
    const key = normalizeText(artist.name);
    if (!key) continue;
    const seen = byName.get(key);
    // Two artists with one name: the favourite one, then the one played more.
    if (
      !seen ||
      (artist.isFavorite && !seen.isFavorite) ||
      (artist.isFavorite === seen.isFavorite && artist.playCount > seen.playCount)
    ) {
      byName.set(key, artist);
    }
  }
  const inLibrary: ArtistMatch[] = [];
  const missing: SpotifyArtist[] = [];
  const done = new Set<string>();
  const matched = new Set<string>();
  for (const spotify of followed) {
    if (done.has(spotify.id)) continue;
    done.add(spotify.id);
    const artist = byName.get(normalizeText(spotify.name));
    if (!artist) missing.push(spotify);
    // Two Spotify artists of one name (two bands called Nirvana) are one library artist: once.
    else if (!matched.has(artist.id)) {
      matched.add(artist.id);
      inLibrary.push({ spotify, artist });
    }
  }
  return { inLibrary, missing };
}
