/**
 * Deezer's public search: cover art, 30-second previews, and the typeahead's rows. No key, no
 * account. Deezer allows about 50 requests per 5 seconds per address and answers a quota hit as a
 * `200` with an `error` body and no `data`, so calls are spaced through a limiter of their own (the
 * typist's older prefixes are dropped as they type) and any failure is reported as `undefined`,
 * never as an empty list that would be cached as "nothing found". A refusal by the limiter itself
 * (`busy`, `superseded`) is thrown, so the route can answer 503 and the app keeps its rows.
 */
import { httpJson } from '../http.js';
import type { Fetch } from '../http.js';
import { LimiterBusyError, createRateLimiter } from './rate-limiter.js';
import type { RateLimiter, ScheduleOptions } from './rate-limiter.js';

export const DEEZER_URL = 'https://api.deezer.com';
/** 50 per 5 s: one every 100 ms keeps the house under Deezer's quota. */
export const DEEZER_INTERVAL_MS = 100;

export interface DeezerTrack {
  id: number;
  title: string;
  duration: number;
  /** Deezer's popularity figure, higher is more played; the tiebreak between editions of a song. */
  rank?: number;
  preview?: string;
  artist: { id: number; name: string; picture_medium?: string };
  album: { id: number; title: string; cover_medium?: string; cover_big?: string };
}

export interface DeezerAlbum {
  id: number;
  title: string;
  cover_medium?: string;
  cover_big?: string;
  artist: { id: number; name: string; picture_medium?: string };
  record_type?: string;
  release_date?: string;
}

export interface DeezerArtist {
  id: number;
  name: string;
  picture_medium?: string;
}

/** The `code` in a Deezer error body, when it has one. */
export function deezerErrorCode(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : undefined;
}

export function deezerClient(
  options: { fetch?: Fetch; baseUrl?: string; limiter?: RateLimiter } = {},
) {
  const doFetch = options.fetch ?? fetch;
  const base = options.baseUrl ?? DEEZER_URL;
  const limiter = options.limiter ?? createRateLimiter(DEEZER_INTERVAL_MS, { maxQueue: 48 });

  /** The `data` list, or undefined when Deezer failed, refused (quota) or answered no list. */
  async function list<T>(
    path: string,
    q: string,
    limit: number,
    who: Omit<ScheduleOptions, 'key'>,
  ): Promise<T[] | undefined> {
    return listAt<T>(path, { q, limit: String(limit) }, who);
  }

  async function listAt<T>(
    path: string,
    params: Record<string, string>,
    who: Omit<ScheduleOptions, 'key'>,
  ): Promise<T[] | undefined> {
    const url = new URL(`${base}/${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    try {
      const res = await limiter.schedule(
        () =>
          httpJson<{ data?: T[]; error?: { code?: number; message?: string } }>(
            'deezer',
            url.toString(),
            { timeoutMs: 6_000 },
            doFetch,
          ),
        { ...who, key: url.toString() },
      );
      if (res.body?.error || !Array.isArray(res.body?.data)) return undefined;
      return res.body.data;
    } catch (error) {
      if (error instanceof LimiterBusyError) throw error;
      // Art and previews are decoration and the typeahead has other sources: a Deezer outage must
      // not break search. The caller sees "no answer", not "no songs".
      return undefined;
    }
  }

  /** Deezer's advanced syntax: a quote inside a name would end the field, so it is dropped. */
  const field = (name: string, value: string): string =>
    `${name}:"${value.replace(/"/g, '').trim()}"`;

  /**
   * One track; `null` when Deezer answered that it does not know it, undefined when the call failed
   * (timeout, 5xx), so a caller caches only a real "no such song".
   */
  async function track(id: number): Promise<DeezerTrack | null | undefined> {
    const url = `${base}/track/${id}`;
    try {
      const res = await limiter.schedule(
        () =>
          httpJson<DeezerTrack & { error?: unknown }>('deezer', url, { timeoutMs: 6_000 }, doFetch),
        { key: url },
      );
      if (!res.body) return undefined;
      // Only Deezer's "no data" (code 800) means it does not know the song; any other error body
      // (a quota hit answers 200 with code 4) is a failed call, never remembered as a miss.
      if (res.body.error) return deezerErrorCode(res.body.error) === 800 ? null : undefined;
      if (typeof res.body.id !== 'number') return null;
      return res.body;
    } catch (error) {
      if (error instanceof LimiterBusyError) throw error;
      return undefined;
    }
  }

  return {
    /** One track by its Deezer id: a fresh preview link (Deezer's expire 15 minutes after issue). */
    track,
    search: (q: string, limit = 15, who: Omit<ScheduleOptions, 'key'> = {}) =>
      list<DeezerTrack>('search', q, limit, who),
    /** `artist:"adele" track:"rolling in the deep"`: the song by that artist, when the plain search listed others. */
    searchTrack: (
      artist: string,
      title: string,
      limit = 5,
      who: Omit<ScheduleOptions, 'key'> = {},
    ) =>
      list<DeezerTrack>(
        'search',
        `${field('artist', artist)} ${field('track', title)}`,
        limit,
        who,
      ),
    searchAlbums: (q: string, limit = 4, who: Omit<ScheduleOptions, 'key'> = {}) =>
      list<DeezerAlbum>('search/album', q, limit, who),
    searchArtists: (q: string, limit = 3, who: Omit<ScheduleOptions, 'key'> = {}) =>
      list<DeezerArtist>('search/artist', q, limit, who),
    /** Artists Deezer's listeners pair with this one (Discover, F88). */
    related: (artistId: number, limit = 20, who: Omit<ScheduleOptions, 'key'> = {}) =>
      listAt<DeezerArtist>(`artist/${artistId}/related`, { limit: String(limit) }, who),
    /** Deezer's song mix for an artist: songs its listeners play alongside (Discover, F88). */
    radio: (artistId: number, limit = 40, who: Omit<ScheduleOptions, 'key'> = {}) =>
      listAt<DeezerTrack>(`artist/${artistId}/radio`, { limit: String(limit) }, who),
    /** The artist's most played songs. */
    top: (artistId: number, limit = 3, who: Omit<ScheduleOptions, 'key'> = {}) =>
      listAt<DeezerTrack>(`artist/${artistId}/top`, { limit: String(limit) }, who),
    /** The artist's releases, newest first as Deezer lists them. */
    albums: (artistId: number, limit = 10, who: Omit<ScheduleOptions, 'key'> = {}) =>
      listAt<DeezerAlbum>(`artist/${artistId}/albums`, { limit: String(limit) }, who),
    /** A release's songs; they carry no album, so the caller adds it. */
    albumTracks: (albumId: number, limit = 50, who: Omit<ScheduleOptions, 'key'> = {}) =>
      listAt<Omit<DeezerTrack, 'album'>>(`album/${albumId}/tracks`, { limit: String(limit) }, who),
    /**
     * One song's tempo and loudness (mood tags, F77). Deezer gives a bpm of 0 for most songs; gain
     * is the loudness in dB (about -12 quiet to -5 loud). Undefined when Deezer did not answer.
     */
    async trackSound(
      trackId: number,
      who: Omit<ScheduleOptions, 'key'> = {},
    ): Promise<{ bpm: number; gain: number | null } | undefined> {
      const url = `${base}/track/${trackId}`;
      try {
        const res = await limiter.schedule(
          () =>
            httpJson<{ bpm?: number; gain?: number; error?: unknown }>(
              'deezer',
              url,
              { timeoutMs: 6_000 },
              doFetch,
            ),
          { ...who, key: url },
        );
        if (!res.body || res.body.error) return undefined;
        return {
          bpm: typeof res.body.bpm === 'number' ? res.body.bpm : 0,
          gain: typeof res.body.gain === 'number' ? res.body.gain : null,
        };
      } catch (error) {
        if (error instanceof LimiterBusyError) throw error;
        return undefined;
      }
    },
    /** A Deezer genre station's songs (Discover vibes): hand-picked, so they stay on genre. */
    station: (radioId: number, limit = 100, who: Omit<ScheduleOptions, 'key'> = {}) =>
      listAt<DeezerTrack>(`radio/${radioId}/tracks`, { limit: String(limit) }, who),
    /** The most played songs on Deezer right now. */
    chart: (limit = 20, who: Omit<ScheduleOptions, 'key'> = {}) =>
      listAt<DeezerTrack>('chart/0/tracks', { limit: String(limit) }, who),
  };
}
export type DeezerClient = ReturnType<typeof deezerClient>;
