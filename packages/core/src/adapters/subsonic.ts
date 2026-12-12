/**
 * SubsonicAdapter (F6, ADR 0029): Navidrome, Gonic, LMS and any other server speaking the Subsonic
 * API (1.16.1) or OpenSubsonic, behind the same `ServerAdapter` as Jellyfin, so no screen knows which
 * kind it is talking to. Loaded on demand (`@renaissance/core/subsonic`): a Jellyfin household never
 * downloads it.
 *
 * Auth: Subsonic signs every request. The session keeps `md5(password + salt)` with its salt (token
 * auth, 1.13.0), never the password. A server that refuses token auth (LDAP users, LMS) is asked with
 * the OpenSubsonic API key when it advertises `apiKeyAuthentication` (the key goes in the password
 * field), and otherwise with the legacy hex-encoded password. Every answer is HTTP 200 with
 * `status: "failed"` and an error code on failure; the codes map to the HTTP status a screen already
 * understands (`toStatus`).
 *
 * What Subsonic has no equivalent for, and what this adapter does instead: Quick Connect is off;
 * Instant Mix is `getSimilarSongs` (empty when the server has no similarity source); there is no push
 * channel, so `subscribe` is a no-op and the cache's delta refresh finds changes on its own; years
 * are not listed; a playlist move rewrites the playlist in its new order.
 */
import { z } from 'zod';

import type { Album, Artist, Lyrics, Playlist, PlaylistEntry, Server, Track } from '../models';
import {
  Album as AlbumSchema,
  Artist as ArtistSchema,
  Genre as GenreSchema,
  Playlist as PlaylistSchema,
  PlaylistEntry as PlaylistEntrySchema,
  Track as TrackSchema,
} from '../models';
import type {
  Credentials,
  Favorites,
  Library,
  MoveResult,
  Page,
  PageRequest,
  PlaybackReport,
  Playlists,
  QuickConnect,
  RequestOptions,
  SearchResult,
  ServerAdapter,
  ServerEvents,
  Session,
  StreamQuality,
} from '../server-adapter';
import { CancelledError, ServerError, UnreachableError } from '../server-adapter';
import { SUBSONIC_API_VERSION, anySignal } from '../server-detect';
import { trimTrailingSlashes } from '../url';
import { md5 } from './md5';
import {
  SsAlbumList,
  SsAlbumOne,
  SsArtistInfo,
  SsArtistOne,
  SsArtists,
  SsEnvelope,
  SsExtensions,
  SsGenres,
  SsLyrics,
  SsLyricsList,
  SsPlaylistMaybe,
  SsPlaylistOne,
  SsPlaylists,
  SsScanStatus,
  SsSearch,
  SsSongOne,
  SsSongs,
  SsStarred,
  SsTokenInfo,
} from './subsonic-schemas';
import type { SsAlbum, SsArtist, SsChild, SsPlaylist } from './subsonic-schemas';

const CLIENT = 'Renaissance';

/** The most items one Subsonic list call returns (`getAlbumList2`, `search3`, `getSongsByGenre`). */
const MAX_PAGE = 500;

/** Requests in flight at once when items are fetched one by one (`getSong`, `getAlbum`). */
const PARALLEL = 6;

/** A failed Subsonic answer: `code` is the Subsonic error code, `status` the nearest HTTP status. */
export class SubsonicError extends ServerError {
  constructor(
    readonly code: number,
    path: string,
    readonly detail: string,
  ) {
    super(toStatus(code), path);
    this.name = 'SubsonicError';
  }
}

/**
 * Subsonic error codes to the HTTP status screens already explain: wrong credentials and refused
 * auth mechanisms are 401 (the "user name or password is wrong" sentence), "not authorized" is 403,
 * "not found" 404, a missing parameter or an old server 400, anything else 500.
 */
export function toStatus(code: number): number {
  switch (code) {
    case 40: // wrong user name or password
    case 41: // token auth not supported for this user (LDAP)
    case 42: // auth mechanism not supported
    case 44: // invalid API key
      return 401;
    case 50: // not authorized for the operation
    case 60: // trial over
      return 403;
    case 70:
      return 404;
    case 10: // required parameter missing
    case 20: // client must upgrade
    case 30: // server must upgrade
    case 43: // conflicting auth mechanisms
      return 400;
    default:
      return 500;
  }
}

export interface SubsonicTimeouts {
  /** Sign-in and ping: the user is waiting on a button. */
  auth: number;
  /** Everything else. */
  request: number;
}

export interface SubsonicAdapterOptions {
  fetch?: typeof fetch;
  timeouts?: Partial<SubsonicTimeouts>;
  /**
   * A request signed with a session's credentials was refused as unauthorized (codes 40, 41, 42,
   * 44): the password changed or the key was revoked. Subsonic answers HTTP 200 for this, so the
   * platform's own 401 watch never sees it; the adapter calls this instead.
   */
  onUnauthorized?: () => void;
  /** The salt for token auth; tests fix it. Default: 12 random hex characters. */
  salt?: () => string;
}

export interface SubsonicServerInfo {
  /** `navidrome`, `gonic`, `lms`… when the server says (OpenSubsonic `type`); null otherwise. */
  type: string | null;
  serverVersion: string | null;
  apiVersion: string | null;
  openSubsonic: boolean;
  extensions: string[];
}

/** How a session signs its requests, encoded into `Session.token` (ADR 0029). */
export type SubsonicAuth =
  | { kind: 'token'; token: string; salt: string }
  | { kind: 'apiKey'; key: string }
  | { kind: 'password'; hex: string };

export function encodeAuth(auth: SubsonicAuth): string {
  if (auth.kind === 'token') return `token:${auth.salt}:${auth.token}`;
  if (auth.kind === 'apiKey') return `apikey:${auth.key}`;
  return `password:${auth.hex}`;
}

export function decodeAuth(value: string): SubsonicAuth {
  const [kind, ...rest] = value.split(':');
  if (kind === 'token' && rest.length === 2) {
    return { kind: 'token', salt: rest[0] as string, token: rest[1] as string };
  }
  if (kind === 'apikey') return { kind: 'apiKey', key: rest.join(':') };
  if (kind === 'password') return { kind: 'password', hex: rest.join(':') };
  throw new Error('Not a Subsonic session token');
}

function randomSalt(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexOf(text: string): string {
  return Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, '0')).join(
    '',
  );
}

type Value = string | number | boolean | readonly string[] | undefined;
type Params = Record<string, Value>;

function optional<T>(value: T | null | undefined): T | undefined {
  return value ?? undefined;
}

function lower(value: string | null | undefined): string | undefined {
  return value ? value.toLowerCase() : undefined;
}

/** Navidrome writes nanoseconds; `Date` and Zod want at most milliseconds. */
function isoDate(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const time = Date.parse(value.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

function int(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined;
}

function genresOf(item: {
  genre?: string | null | undefined;
  genres?: { name: string }[] | null | undefined;
}): string[] {
  if (item.genres?.length) return item.genres.map((g) => g.name).filter(Boolean);
  return item.genre ? [item.genre] : [];
}

function creditsOf(item: {
  artist?: string | null | undefined;
  artistId?: string | null | undefined;
  artists?: { id: string; name?: string | null | undefined }[] | null | undefined;
}) {
  if (item.artists?.length) return item.artists.map((a) => ({ id: a.id, name: a.name ?? '' }));
  return item.artistId ? [{ id: item.artistId, name: item.artist ?? '' }] : [];
}

export function toTrack(song: SsChild): Track {
  const credits = creditsOf(song);
  return TrackSchema.parse({
    id: song.id,
    title: song.title?.trim() ?? '',
    albumId: optional(song.albumId),
    albumTitle: optional(song.album),
    artistIds: credits.map((a) => a.id),
    artistName: song.artist ?? credits.map((a) => a.name).join(', '),
    artistCredits: credits,
    albumArtistName: optional(song.displayAlbumArtist),
    duration: Math.max(0, song.duration ?? 0),
    trackNumber: int(song.track),
    discNumber: int(song.discNumber),
    codec: lower(song.suffix),
    container: lower(song.suffix),
    bitrate: song.bitRate ? int(song.bitRate * 1000) : undefined,
    sampleRate: int(song.samplingRate),
    year: int(song.year),
    genres: genresOf(song),
    imageId: optional(song.coverArt),
    dateAdded: isoDate(song.created),
    isFavorite: !!song.starred,
    playCount: Math.max(0, int(song.playCount) ?? 0),
    lastPlayed: isoDate(song.played),
  });
}

/** `index:trackId`: Subsonic removes playlist entries by position, so the entry id carries it. */
export function toPlaylistEntry(song: SsChild, index: number): PlaylistEntry {
  return PlaylistEntrySchema.parse({ ...toTrack(song), entryId: `${index}:${song.id}` });
}

export function toAlbum(album: SsAlbum): Album {
  const credits = creditsOf(album);
  return AlbumSchema.parse({
    id: album.id,
    title: (album.name ?? album.title)?.trim() ?? '',
    artistIds: credits.map((a) => a.id),
    artistCredits: credits,
    artistName: album.artist ?? credits.map((a) => a.name).join(', '),
    year: int(album.year),
    genres: genresOf(album),
    trackCount: int(album.songCount),
    duration: optional(album.duration),
    imageId: optional(album.coverArt),
    dateAdded: isoDate(album.created),
    isFavorite: !!album.starred,
    playCount: Math.max(0, int(album.playCount) ?? 0),
    lastPlayed: isoDate(album.played),
  });
}

export function toArtist(artist: SsArtist): Artist {
  return ArtistSchema.parse({
    id: artist.id,
    name: artist.name?.trim() ?? '',
    imageId: optional(artist.coverArt),
    albumCount: int(artist.albumCount),
    isFavorite: !!artist.starred,
  });
}

export function toPlaylist(playlist: SsPlaylist): Playlist {
  return PlaylistSchema.parse({
    id: playlist.id,
    name: playlist.name?.trim() ?? '',
    trackCount: Math.max(0, int(playlist.songCount) ?? playlist.entry?.length ?? 0),
    duration: optional(playlist.duration),
    imageId: optional(playlist.coverArt),
    dateAdded: isoDate(playlist.created),
  });
}

function slice<T>(all: readonly T[], page: PageRequest = {}): Page<T> {
  const start = page.start ?? 0;
  const end = page.limit === undefined ? undefined : start + page.limit;
  return { items: all.slice(start, end), total: all.length };
}

/**
 * The total for a list Subsonic does not count: one more than what was seen while the page came
 * back full, so the cache's pager asks again, and exact once a short page ends it.
 */
function openTotal(start: number, got: number, asked: number): number {
  return start + got + (got >= asked ? 1 : 0);
}

async function mapLimit<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
  return out;
}

function notFound(error: unknown): boolean {
  return error instanceof ServerError && error.status === 404;
}

const albumListType: Record<string, string> = {
  name: 'alphabeticalByName',
  dateAdded: 'newest',
  lastSaved: 'newest',
  playCount: 'frequent',
  lastPlayed: 'recent',
  random: 'random',
};

export class SubsonicAdapter implements ServerAdapter {
  readonly server: Server;
  private readonly fetchImpl: typeof fetch;
  private readonly timeouts: SubsonicTimeouts;
  private readonly options: SubsonicAdapterOptions;
  private infoPromise: Promise<SubsonicServerInfo> | undefined;
  /** Song durations seen by `streamUrl`, so a stop can tell whether the play counts as a scrobble. */
  private readonly durations = new Map<string, number>();
  /** When each song started, so its scrobble is dated by the listen, not by the stop. */
  private readonly startedAt = new Map<string, number>();

  constructor(server: Server, options: SubsonicAdapterOptions = {}) {
    if (server.kind !== 'subsonic') {
      throw new Error(`SubsonicAdapter needs a subsonic server, got ${server.kind}`);
    }
    this.server = { ...server, url: trimTrailingSlashes(server.url) };
    this.options = options;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeouts = { auth: 8_000, request: 15_000, ...options.timeouts };
  }

  /** The query parameters that sign a request as this session (or, with `auth` given, as that). */
  authParams(session: Pick<Session, 'userName' | 'token'>): Params {
    const auth = decodeAuth(session.token);
    if (auth.kind === 'apiKey') return { apiKey: auth.key };
    if (auth.kind === 'password') return { u: session.userName, p: `enc:${auth.hex}` };
    return { u: session.userName, t: auth.token, s: auth.salt };
  }

  private url(endpoint: string, params: Params = {}): URL {
    const url = new URL(`${this.server.url}/rest/${endpoint}.view`);
    const all: Params = { v: SUBSONIC_API_VERSION, c: CLIENT, f: 'json', ...params };
    for (const [key, value] of Object.entries(all)) {
      if (value === undefined || value === '') continue;
      if (Array.isArray(value)) for (const v of value as string[]) url.searchParams.append(key, v);
      else url.searchParams.set(key, String(value));
    }
    return url;
  }

  /**
   * One call. A timeout or network failure is `UnreachableError`, the caller's signal
   * `CancelledError`, a failed envelope `SubsonicError`. `session` signs it; a refused signature
   * on a session request calls `onUnauthorized`. With `post`, the parameters travel as a form body
   * (OpenSubsonic `formPost`), for playlist edits with many songs.
   */
  private async call<T>(
    endpoint: string,
    schema: z.ZodType<T>,
    {
      session,
      auth,
      params = {},
      timeout = 'request',
      signal,
      post = false,
    }: {
      session?: Pick<Session, 'userName' | 'token'> | undefined;
      auth?: Params;
      params?: Params;
      timeout?: keyof SubsonicTimeouts;
      signal?: AbortSignal | undefined;
      post?: boolean;
    } = {},
  ): Promise<T> {
    if (signal?.aborted) throw new CancelledError(endpoint);
    const signed = { ...(session ? this.authParams(session) : {}), ...auth, ...params };
    const timer =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(this.timeouts[timeout])
        : undefined;
    const chosen = anySignal(signal, timer);
    const init: RequestInit = {
      method: post ? 'POST' : 'GET',
      headers: { Accept: 'application/json' },
    };
    if (chosen) init.signal = chosen;
    let target = this.url(endpoint, signed);
    if (post) {
      init.body = target.searchParams.toString();
      init.headers = { ...init.headers, 'Content-Type': 'application/x-www-form-urlencoded' };
      target = new URL(`${this.server.url}/rest/${endpoint}.view`);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(target, init);
    } catch (error) {
      if (signal?.aborted) throw new CancelledError(endpoint);
      const timedOut =
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new UnreachableError(endpoint, timedOut ? 'timeout' : 'network', { cause: error });
    }
    if (!response.ok) {
      if (response.status === 401 && session) this.options.onUnauthorized?.();
      throw new ServerError(response.status, endpoint);
    }
    let json: unknown;
    try {
      json = JSON.parse(await response.text());
    } catch {
      throw new ServerError(502, endpoint);
    }
    const envelope = SsEnvelope.safeParse(json);
    if (!envelope.success) throw new ServerError(502, endpoint);
    const body = envelope.data['subsonic-response'];
    if (body.status !== 'ok') {
      const code = body.error?.code ?? 0;
      const error = new SubsonicError(code, endpoint, body.error?.message ?? '');
      if (session && error.status === 401) this.options.onUnauthorized?.();
      throw error;
    }
    return schema.parse(body);
  }

  /** Server type, version and OpenSubsonic extensions; asked once per adapter, no sign-in needed. */
  serverInfo(): Promise<SubsonicServerInfo> {
    this.infoPromise ??= (async () => {
      // An unsigned ping fails (code 10 or 40) on most servers, but the envelope still names it.
      const head = await this.unsignedEnvelope('ping');
      const openSubsonic = !!head.openSubsonic;
      let extensions: string[] = [];
      if (openSubsonic) {
        try {
          const ext = await this.call('getOpenSubsonicExtensions', SsExtensions, {
            timeout: 'auth',
          });
          extensions = (ext.openSubsonicExtensions ?? []).map((e) => e.name);
        } catch {
          extensions = [];
        }
      }
      return {
        type: head.type ?? null,
        serverVersion: head.serverVersion ?? null,
        apiVersion: head.version ?? null,
        openSubsonic,
        extensions,
      };
    })();
    this.infoPromise.catch(() => {
      this.infoPromise = undefined;
    });
    return this.infoPromise;
  }

  private async unsignedEnvelope(endpoint: string) {
    const init: RequestInit = { headers: { Accept: 'application/json' } };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(this.timeouts.auth);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(endpoint), init);
    } catch (error) {
      const timedOut =
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new UnreachableError(endpoint, timedOut ? 'timeout' : 'network', { cause: error });
    }
    let json: unknown;
    try {
      json = JSON.parse(await response.text());
    } catch {
      throw new ServerError(response.ok ? 502 : response.status, endpoint);
    }
    const parsed = SsEnvelope.safeParse(json);
    if (!parsed.success) throw new ServerError(response.ok ? 502 : response.status, endpoint);
    return parsed.data['subsonic-response'];
  }

  private async has(extension: string): Promise<boolean> {
    try {
      return (await this.serverInfo()).extensions.includes(extension);
    } catch {
      return false;
    }
  }

  async ping(): Promise<{ version: string | null }> {
    const info = await this.serverInfo();
    return { version: info.serverVersion ?? info.apiVersion };
  }

  private session(userName: string, auth: SubsonicAuth): Session {
    return { server: this.server, userId: userName, userName, token: encodeAuth(auth) };
  }

  /**
   * Token auth first. A server that refuses it (41, 42) is asked with the API key when it offers
   * `apiKeyAuthentication`, else with the hex password; a wrong password (40) on a server with API
   * keys is tried once as a key, since that is where a key is typed.
   */
  async signIn(credentials: Credentials): Promise<Session> {
    const userName = credentials.userName.trim();
    const salt = (this.options.salt ?? randomSalt)();
    const tokenAuth: SubsonicAuth = {
      kind: 'token',
      salt,
      token: md5(credentials.password + salt),
    };
    try {
      await this.call('ping', z.unknown(), {
        auth: this.authParams({ userName, token: encodeAuth(tokenAuth) }),
        timeout: 'auth',
      });
      return this.session(userName, tokenAuth);
    } catch (error) {
      if (!(error instanceof SubsonicError) || error.status !== 401) throw error;
      const apiKeys = await this.has('apiKeyAuthentication');
      if (apiKeys && credentials.password) {
        try {
          return await this.signInWithKey(credentials.password);
        } catch (keyError) {
          if (!(keyError instanceof SubsonicError) || keyError.status !== 401) throw keyError;
          // Not a key: a refused password stays refused; a refused mechanism tries the next one.
          if (error.code !== 41 && error.code !== 42) throw error;
        }
      }
      if (error.code !== 41 && error.code !== 42) throw error;
      const passwordAuth: SubsonicAuth = { kind: 'password', hex: hexOf(credentials.password) };
      await this.call('ping', z.unknown(), {
        auth: this.authParams({ userName, token: encodeAuth(passwordAuth) }),
        timeout: 'auth',
      });
      return this.session(userName, passwordAuth);
    }
  }

  /** OpenSubsonic API-key sign-in: the key names its user (`tokenInfo`). */
  async signInWithKey(key: string): Promise<Session> {
    const auth: SubsonicAuth = { kind: 'apiKey', key };
    const info = await this.call('tokenInfo', SsTokenInfo, {
      auth: this.authParams({ userName: '', token: encodeAuth(auth) }),
      timeout: 'auth',
    });
    const userName = info.tokenInfo?.username ?? 'user';
    return this.session(userName, auth);
  }

  /** Subsonic tokens are not sessions: there is nothing to revoke on the server. */
  async signOut(): Promise<void> {
    return Promise.resolve();
  }

  async me(session: Session): Promise<{ userId: string; userName: string }> {
    if (decodeAuth(session.token).kind === 'apiKey') {
      const info = await this.call('tokenInfo', SsTokenInfo, { session });
      const name = info.tokenInfo?.username ?? session.userName;
      return { userId: name, userName: name };
    }
    await this.call('ping', z.unknown(), { session });
    return { userId: session.userId, userName: session.userName };
  }

  /** Quick Connect is Jellyfin's; on Subsonic it is always off and the screen says so. */
  readonly quickConnect: QuickConnect = {
    enabled: () => Promise.resolve(false),
    initiate: () => Promise.reject(new ServerError(404, 'QuickConnect')),
    state: () => Promise.resolve(false),
    authenticate: () => Promise.reject(new ServerError(404, 'QuickConnect')),
  };

  library(session: Session): Library {
    const get = <T>(
      endpoint: string,
      schema: z.ZodType<T>,
      params: Params = {},
      signal?: AbortSignal,
    ) => this.call(endpoint, schema, { session, params, signal });

    let scanCount: Promise<number> | undefined;
    const songCount = () =>
      (scanCount ??= get('getScanStatus', SsScanStatus)
        .then((r) => r.scanStatus?.count ?? 0)
        .catch(() => 0));

    /** Up to `limit` items from a list endpoint capped at 500 per call. */
    const filled = async <T>(
      start: number,
      limit: number,
      chunk: (offset: number, size: number) => Promise<T[]>,
    ): Promise<T[]> => {
      const out: T[] = [];
      while (out.length < limit) {
        const size = Math.min(MAX_PAGE, limit - out.length);
        const got = await chunk(start + out.length, size);
        out.push(...got);
        if (got.length < size) break;
      }
      return out;
    };

    const album = async (id: string, signal?: AbortSignal) =>
      (await get('getAlbum', SsAlbumOne, { id }, signal)).album;
    const starred = () => get('getStarred2', SsStarred).then((r) => r.starred2);
    const allArtists = async (signal?: AbortSignal) =>
      (await get('getArtists', SsArtists, {}, signal)).artists?.index?.flatMap(
        (i) => i.artist ?? [],
      ) ?? [];
    const allPlaylists = async (signal?: AbortSignal) =>
      (await get('getPlaylists', SsPlaylists, {}, signal)).playlists?.playlist ?? [];

    const albumPage = (
      type: string,
      offset: number,
      size: number,
      extra: Params = {},
      signal?: AbortSignal,
    ) =>
      get('getAlbumList2', SsAlbumList, { type, size, offset, ...extra }, signal).then(
        (r) => r.albumList2?.album ?? [],
      );

    /**
     * Every song, by `search3` with an empty query (Navidrome, and the OpenSubsonic convention for
     * a sync); a server that answers that with nothing is walked album by album instead.
     */
    let walkByAlbums: Promise<SsChild[]> | undefined;
    let searchFindsAll = true;
    const songsByAlbums = (signal?: AbortSignal) =>
      (walkByAlbums ??= (async () => {
        const albums = await filled(0, Number.MAX_SAFE_INTEGER, (offset, size) =>
          albumPage('alphabeticalByName', offset, size, {}, signal),
        );
        const full = await mapLimit(albums, (a) => album(a.id, signal));
        return full.flatMap((a) => a.song ?? []);
      })().catch((error: unknown) => {
        // A cancelled or failed walk is asked again next time, not kept.
        walkByAlbums = undefined;
        throw error;
      }));
    const songPage = async (
      start: number,
      limit: number,
      signal?: AbortSignal,
    ): Promise<SsChild[]> => {
      if (!searchFindsAll) return (await songsByAlbums(signal)).slice(start, start + limit);
      const songs = await filled(
        start,
        limit,
        async (offset, size) =>
          (
            await get(
              'search3',
              SsSearch,
              { query: '', songCount: size, songOffset: offset, artistCount: 0, albumCount: 0 },
              signal,
            )
          ).searchResult3?.song ?? [],
      );
      if (start === 0 && songs.length === 0) {
        const anyAlbum = await albumPage('alphabeticalByName', 0, 1, {}, signal);
        if (anyAlbum.length) {
          searchFindsAll = false;
          return (await songsByAlbums(signal)).slice(start, start + limit);
        }
      }
      return songs;
    };

    const songsOfAlbums = async (albums: SsAlbum[]) =>
      (await mapLimit(albums, (a) => album(a.id))).flatMap((a) => a.song ?? []);

    const library: Library = {
      artists: async (page = {}, query = {}) => {
        if (query.favorites) return slice(((await starred())?.artist ?? []).map(toArtist), page);
        const artists = (await allArtists(page.signal)).map(toArtist);
        if (query.sort === 'random') artists.sort(() => Math.random() - 0.5);
        if (query.order === 'desc') artists.reverse();
        return slice(artists, page);
      },
      albumArtists: (page = {}, query = {}) => library.artists(page, query),
      artist: async (id) => {
        const { artist } = await get('getArtist', SsArtistOne, { id });
        const mapped = toArtist(artist);
        try {
          const info = await get('getArtistInfo2', SsArtistInfo, { id, count: 0 });
          const bio = info.artistInfo2?.biography?.trim();
          return bio ? { ...mapped, bio } : mapped;
        } catch {
          return mapped;
        }
      },
      albums: async (page = {}, query = {}) => {
        const start = page.start ?? 0;
        const limit = page.limit ?? MAX_PAGE;
        if (query.favorites) return slice(((await starred())?.album ?? []).map(toAlbum), page);
        const artistId = query.albumArtistId ?? query.artistId;
        if (artistId) {
          const { artist } = await get('getArtist', SsArtistOne, { id: artistId }, page.signal);
          return slice((artist.album ?? []).map(toAlbum), page);
        }
        let type = albumListType[query.sort ?? 'name'] ?? 'alphabeticalByName';
        let extra: Params = {};
        if (query.genre) {
          type = 'byGenre';
          extra = { genre: query.genre };
        } else if (query.year !== undefined) {
          type = 'byYear';
          extra = { fromYear: query.year, toYear: query.year };
        } else if (query.sort === 'year') {
          type = 'byYear';
          extra =
            query.order === 'asc' ? { fromYear: 0, toYear: 9999 } : { fromYear: 9999, toYear: 0 };
        }
        const albums = await filled(start, limit, (offset, size) =>
          albumPage(type, offset, size, extra, page.signal),
        );
        return { items: albums.map(toAlbum), total: openTotal(start, albums.length, limit) };
      },
      album: async (id) => toAlbum(await album(id)),
      albumTracks: async (albumId) => ((await album(albumId)).song ?? []).map(toTrack),
      tracks: async (page = {}, query = {}) => {
        const start = page.start ?? 0;
        const limit = page.limit ?? MAX_PAGE;
        if (query.albumId)
          return slice(((await album(query.albumId, page.signal)).song ?? []).map(toTrack), page);
        if (query.favorites) return slice(((await starred())?.song ?? []).map(toTrack), page);
        const artistId = query.albumArtistId ?? query.artistId;
        if (artistId) {
          const { artist } = await get('getArtist', SsArtistOne, { id: artistId }, page.signal);
          return slice((await songsOfAlbums(artist.album ?? [])).map(toTrack), page);
        }
        if (query.genre) {
          const songs = await filled(
            start,
            limit,
            async (offset, size) =>
              (
                await get(
                  'getSongsByGenre',
                  SsSongs,
                  { genre: query.genre, count: size, offset },
                  page.signal,
                )
              ).songsByGenre?.song ?? [],
          );
          return { items: songs.map(toTrack), total: openTotal(start, songs.length, limit) };
        }
        if (query.sort === 'random') {
          const songs =
            (await get('getRandomSongs', SsSongs, { size: Math.min(limit, MAX_PAGE) }, page.signal))
              .randomSongs?.song ?? [];
          return { items: songs.map(toTrack), total: songs.length };
        }
        const [songs, counted] = await Promise.all([
          songPage(start, limit, page.signal),
          songCount(),
        ]);
        const tracks = songs.map(toTrack);
        // Subsonic does not sort songs: a page is ordered within itself, newest first for the
        // delta's date sorts (the cache's reconcile finds whatever an unsorted server hides).
        if (query.sort === 'dateAdded' || query.sort === 'lastSaved') {
          tracks.sort((a, b) => (b.dateAdded ?? '').localeCompare(a.dateAdded ?? ''));
        }
        return { items: tracks, total: Math.max(counted, openTotal(start, tracks.length, limit)) };
      },
      track: async (id) => toTrack((await get('getSong', SsSongOne, { id })).song),
      genres: async () => {
        const result = await get('getGenres', SsGenres);
        return (result.genres?.genre ?? [])
          .filter((g) => g.value)
          .map((g) => GenreSchema.parse({ id: g.value, name: g.value }))
          .sort((a, b) => a.name.localeCompare(b.name));
      },
      // Subsonic has no year list; the screens offer none.
      years: () => Promise.resolve([]),
      playlists: async (page = {}, query = {}) => {
        const playlists = (await allPlaylists(page.signal)).map(toPlaylist);
        if (query.sort === 'dateAdded') {
          playlists.sort((a, b) => (b.dateAdded ?? '').localeCompare(a.dateAdded ?? ''));
        } else playlists.sort((a, b) => a.name.localeCompare(b.name));
        return slice(playlists, page);
      },
      playlist: async (id) =>
        toPlaylist((await get('getPlaylist', SsPlaylistOne, { id })).playlist),
      playlistTracks: async (playlistId) =>
        ((await get('getPlaylist', SsPlaylistOne, { id: playlistId })).playlist.entry ?? []).map(
          toPlaylistEntry,
        ),
      search: async (term, limit = 20) => {
        const [found, playlists] = await Promise.all([
          get('search3', SsSearch, {
            query: term,
            artistCount: limit,
            albumCount: limit,
            songCount: limit,
          }),
          allPlaylists().catch(() => []),
        ]);
        const needle = term.trim().toLowerCase();
        return {
          artists: (found.searchResult3?.artist ?? []).map(toArtist),
          albums: (found.searchResult3?.album ?? []).map(toAlbum),
          tracks: (found.searchResult3?.song ?? []).map(toTrack),
          playlists: playlists
            .filter((p) => (p.name ?? '').toLowerCase().includes(needle))
            .slice(0, limit)
            .map(toPlaylist),
        } satisfies SearchResult;
      },
      latest: async (limit = 12) => ({
        albums: (await albumPage('newest', 0, limit)).map(toAlbum),
        tracks: [],
      }),
      recentlyPlayed: async (limit = 12) => {
        const songs = await songsOfAlbums(await albumPage('recent', 0, Math.min(limit, 6)));
        return songs
          .filter((s) => s.played)
          .sort((a, b) => (b.played ?? '').localeCompare(a.played ?? ''))
          .slice(0, limit)
          .map(toTrack);
      },
      mostPlayed: async (limit = 12) => {
        const songs = await songsOfAlbums(await albumPage('frequent', 0, Math.min(limit, 6)));
        return songs
          .filter((s) => (s.playCount ?? 0) > 0)
          .sort((a, b) => (b.playCount ?? 0) - (a.playCount ?? 0))
          .slice(0, limit)
          .map(toTrack);
      },
      favorites: async (page = {}) => {
        const songs = ((await starred())?.song ?? []).map(toTrack);
        songs.sort((a, b) => a.title.localeCompare(b.title));
        return slice(songs, page);
      },
      similarArtists: async (artistId, limit = 12) => {
        try {
          const info = await get('getArtistInfo2', SsArtistInfo, { id: artistId, count: limit });
          return (info.artistInfo2?.similarArtist ?? []).map(toArtist);
        } catch {
          return [];
        }
      },
      instantMix: async (itemId, limit = 50) => {
        try {
          const result = await get('getSimilarSongs', SsSongs, { id: itemId, count: limit });
          return (result.similarSongs?.song ?? []).map(toTrack);
        } catch (error) {
          if (error instanceof SubsonicError) return [];
          throw error;
        }
      },
      // No dated user data on Subsonic: the starred songs stand in, so a heart from another device
      // reaches the cache on the next refresh.
      userDataChangedSince: async (_since, page = {}) =>
        slice(((await starred())?.song ?? []).map(toTrack), page),
      ids: async (kind, options = {}) => {
        const signal = options.signal;
        if (kind === 'artist') return (await allArtists(signal)).map((a) => a.id);
        if (kind === 'playlist') return (await allPlaylists(signal)).map((p) => p.id);
        if (kind === 'album') {
          const albums = await filled(0, Number.MAX_SAFE_INTEGER, (offset, size) =>
            albumPage('alphabeticalByName', offset, size, {}, signal),
          );
          return albums.map((a) => a.id);
        }
        const out: string[] = [];
        for (let start = 0; ; start += MAX_PAGE) {
          if (signal?.aborted) throw new CancelledError('ids');
          const songs = await songPage(start, MAX_PAGE, signal);
          out.push(...songs.map((s) => s.id));
          if (songs.length < MAX_PAGE) break;
        }
        return out;
      },
      byIds: (async (
        kind: 'track' | 'album',
        wanted: readonly string[],
        options: RequestOptions = {},
      ) => {
        const found = await mapLimit(wanted, async (id) => {
          try {
            return kind === 'track'
              ? toTrack((await get('getSong', SsSongOne, { id }, options.signal)).song)
              : toAlbum(await album(id, options.signal));
          } catch (error) {
            if (notFound(error)) return null;
            throw error;
          }
        });
        return found.filter((item) => item !== null);
      }) as Library['byIds'],
      musicByIds: async (wanted) => {
        const tracks: Track[] = [];
        const albums: Album[] = [];
        await mapLimit(wanted, async (id) => {
          try {
            tracks.push(toTrack((await get('getSong', SsSongOne, { id })).song));
            return;
          } catch (error) {
            // Servers answer an album id given to getSong with 70, 10 or 0: try it as an album.
            if (!(error instanceof SubsonicError) || error.status === 401) throw error;
          }
          try {
            albums.push(toAlbum(await album(id)));
          } catch (error) {
            if (!notFound(error)) throw error;
          }
        });
        return { tracks, albums };
      },
    };
    return library;
  }

  /**
   * `id` names a song (Navidrome takes any id there); a server that keeps `id` for files and
   * refuses it is asked again with the id as an album, then as an artist.
   */
  readonly favorites: Favorites = {
    set: async (session, itemId, favorite) => {
      const endpoint = favorite ? 'star' : 'unstar';
      for (const key of ['id', 'albumId', 'artistId']) {
        try {
          await this.call(endpoint, z.unknown(), { session, params: { [key]: itemId } });
          return;
        } catch (error) {
          const retry = error instanceof SubsonicError && (error.code === 70 || error.code === 10);
          if (!retry || key === 'artistId') throw error;
        }
      }
    },
  };

  /** Many songs go as a form body when the server takes one, so a long playlist fits. */
  private async edit(session: Session, endpoint: string, params: Params): Promise<unknown> {
    const post = await this.has('formPost');
    return this.call(endpoint, SsPlaylistMaybe, { session, params, post });
  }

  /**
   * `createPlaylist` with songs: a new playlist (`name`) or one whose songs are replaced
   * (`playlistId`). Without `formPost` the songs travel in the URL, so past 100 they go in chunks:
   * the first with the create, the rest as adds, keeping every URL short of proxy limits.
   */
  private async writePlaylist(
    session: Session,
    target: { name: string } | { playlistId: string },
    songIds: readonly string[],
  ): Promise<z.infer<typeof SsPlaylistMaybe>> {
    const whole = (await this.has('formPost')) || songIds.length <= 100;
    const first = whole ? songIds : songIds.slice(0, 100);
    const created = SsPlaylistMaybe.parse(
      await this.edit(session, 'createPlaylist', { ...target, songId: first }),
    );
    if (whole) return created;
    const playlistId =
      'playlistId' in target ? target.playlistId : (created.playlist?.id ?? undefined);
    if (!playlistId) throw new ServerError(502, 'createPlaylist');
    await this.playlists.addTracks(session, playlistId, songIds.slice(100));
    return created;
  }

  readonly playlists: Playlists = {
    create: async (session, name, trackIds) => {
      const parsed = await this.writePlaylist(session, { name }, trackIds);
      if (parsed.playlist) return this.library(session).playlist(parsed.playlist.id);
      // Before 1.14 the answer is empty: the newest playlist with this name is the one just made.
      const all = (await this.library(session).playlists()).items.filter((p) => p.name === name);
      const newest = all.sort((a, b) => (b.dateAdded ?? '').localeCompare(a.dateAdded ?? ''))[0];
      if (!newest) throw new ServerError(404, 'createPlaylist');
      return newest;
    },
    rename: async (session, playlistId, name) => {
      await this.edit(session, 'updatePlaylist', { playlistId, name });
    },
    addTracks: async (session, playlistId, trackIds) => {
      for (let i = 0; i < trackIds.length; i += 100) {
        await this.edit(session, 'updatePlaylist', {
          playlistId,
          songIdToAdd: trackIds.slice(i, i + 100),
        });
      }
    },
    removeEntries: async (session, playlistId, entryIds) => {
      const indexes = entryIds
        .map((entry) => Number(entry.split(':')[0]))
        .filter((n) => Number.isInteger(n) && n >= 0)
        .map(String);
      if (!indexes.length) return;
      await this.edit(session, 'updatePlaylist', { playlistId, songIndexToRemove: indexes });
    },
    move: (session, playlistId, entryId, toIndex) =>
      this.movePlaylistEntry(session, playlistId, entryId, toIndex),
    remove: async (session, playlistId) => {
      await this.call('deletePlaylist', z.unknown(), { session, params: { id: playlistId } });
    },
  };

  /**
   * Subsonic has no move: the playlist is written again in the new order (`createPlaylist` with the
   * playlist's id replaces its songs) and read back.
   */
  private async movePlaylistEntry(
    session: Session,
    playlistId: string,
    entryId: string,
    toIndex: number,
  ): Promise<MoveResult> {
    const library = this.library(session);
    const entries = await library.playlistTracks(playlistId);
    const from = entries.findIndex((e) => e.entryId === entryId);
    const to = Math.max(0, Math.min(Math.floor(toIndex), entries.length - 1));
    if (from < 0 || from === to) return { entries, ok: from >= 0, calls: 1 };
    const wanted = entries.map((e) => e.id);
    const [moved] = wanted.splice(from, 1);
    wanted.splice(to, 0, moved as string);
    await this.writePlaylist(session, { playlistId }, wanted);
    const after = await library.playlistTracks(playlistId);
    const ok = after.length === wanted.length && after.every((e, i) => e.id === wanted[i]);
    return { entries: after, ok, calls: 3 };
  }

  streamUrl(
    session: Session,
    track: Track,
    quality: StreamQuality,
    _playSessionId?: string,
    direct = false,
  ): string {
    this.durations.set(track.id, track.duration);
    const auth = this.authParams(session);
    if (direct && quality === 'original') {
      return this.url('stream', { ...auth, id: track.id, format: 'raw' }).toString();
    }
    return this.url('stream', {
      ...auth,
      id: track.id,
      format: 'mp3',
      maxBitRate: quality === 'original' ? undefined : Math.round(quality.maxBitrate / 1000),
      estimateContentLength: true,
    }).toString();
  }

  downloadUrl(session: Session, track: Track): string {
    return this.url('download', { ...this.authParams(session), id: track.id }).toString();
  }

  /** Cover art needs a signed URL on Subsonic (ADR 0011 already allows a key in media URLs). */
  imageUrl(session: Session, imageId: string, width = 300): string {
    return this.url('getCoverArt', {
      ...this.authParams(session),
      id: imageId,
      size: width,
    }).toString();
  }

  /**
   * OpenSubsonic `getLyricsBySongId` (the `songLyrics` extension) when the server has it, synced
   * lines first; otherwise the classic `getLyrics` by artist and title, unsynced.
   */
  async lyrics(session: Session, trackId: string): Promise<Lyrics | null> {
    try {
      if (await this.has('songLyrics')) {
        const result = await this.call('getLyricsBySongId', SsLyricsList, {
          session,
          params: { id: trackId },
        });
        const all = result.lyricsList?.structuredLyrics ?? [];
        const best = all.find((l) => l.synced && l.line?.length) ?? all.find((l) => l.line?.length);
        if (!best?.line?.length) return null;
        // OpenSubsonic: a positive offset shows every line that much sooner.
        const offset = best.offset ?? 0;
        return {
          trackId,
          synced: best.synced,
          lines: best.line.map((l) => ({
            text: l.value,
            ...(best.synced && typeof l.start === 'number'
              ? { start: Math.max(0, l.start - offset) }
              : {}),
          })),
        };
      }
      const { song } = await this.call('getSong', SsSongOne, { session, params: { id: trackId } });
      const result = await this.call('getLyrics', SsLyrics, {
        session,
        params: { artist: song.artist ?? undefined, title: song.title ?? undefined },
      });
      const text = result.lyrics?.value?.trim();
      if (!text) return null;
      return {
        trackId,
        synced: false,
        lines: text.split(/\r?\n/).map((line) => ({ text: line })),
      };
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  }

  /**
   * `started` is a now-playing scrobble; `stopped` submits the play once it counts (half the song
   * or four minutes, the Last.fm rule the servers pass on); progress is not reported.
   */
  async reportPlayback(session: Session, report: PlaybackReport): Promise<void> {
    if (report.state === 'progress') return;
    if (report.state === 'started') {
      this.startedAt.set(report.trackId, Date.now() - report.position * 1000);
      await this.call('scrobble', z.unknown(), {
        session,
        params: { id: report.trackId, submission: false },
      });
      return;
    }
    const duration = this.durations.get(report.trackId);
    const needed = duration ? Math.min(240, duration / 2) : 30;
    if (report.position < needed) return;
    await this.call('scrobble', z.unknown(), {
      session,
      params: {
        id: report.trackId,
        submission: true,
        time: this.startedAt.get(report.trackId) ?? Date.now() - report.position * 1000,
      },
    });
  }

  /** Subsonic has no push channel: the delta refresh finds changes on its own. */
  subscribe(_session: Session, _events: ServerEvents): () => void {
    return () => undefined;
  }
}
