/**
 * Lyrics from LrcLib (F41) for songs the server has none for. The hub makes the calls rather than
 * each app: one cache per song for the whole house (a song Mom played this morning answers at once
 * for Sahil tonight), a User-Agent that names the app as LrcLib asks (a browser cannot set one),
 * no listener's address sent to LrcLib, and no CORS to depend on. The song's title, artist, album
 * and length come from Jellyfin with the caller's own token, never from the app, so the shared
 * cache cannot be filled with another song's lyrics and nobody looks up a song they cannot see.
 */
import {
  LrclibRecord,
  LrclibSearch,
  lrclibGetParams,
  lrclibSearchParams,
  rankLrclib,
} from '@renaissance/core/lrclib';
import type { LrclibSong, LyricsMatch } from '@renaissance/core/lrclib';

import type { CacheStore } from '../db/cache.js';
import { HttpError, httpJson } from '../http.js';
import type { Fetch } from '../http.js';
import type { JellyfinLibrary } from '../jellyfin/library.js';
import type { Logger } from '../log.js';

/** A song with matches keeps them a month; a song without any is asked again after three days. */
export const LYRICS_HIT_TTL_MS = 30 * 24 * 60 * 60_000;
export const LYRICS_MISS_TTL_MS = 3 * 24 * 60 * 60_000;

export interface LrclibClient {
  /** `/api/get`: LrcLib's exact match, or null when it has none. */
  get(params: Record<string, string>): Promise<LrclibRecord | null>;
  /** `/api/search`: every record LrcLib finds. */
  search(params: Record<string, string>): Promise<LrclibRecord[]>;
}

export function lrclibClient(options: {
  url: string;
  version: string;
  fetch?: Fetch;
}): LrclibClient {
  const doFetch = options.fetch ?? fetch;
  const headers = {
    'user-agent': `Renaissance/${options.version} (https://github.com/MegaIndian/renaissance)`,
  };
  const call = async (path: string, params: Record<string, string>) => {
    const url = new URL(`${options.url}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return httpJson<unknown>(
      'lrclib',
      url.toString(),
      { headers, okStatuses: [404], timeoutMs: 10_000 },
      doFetch,
    );
  };
  return {
    async get(params) {
      const res = await call('/api/get', params);
      if (res.status === 404) return null;
      const parsed = LrclibRecord.safeParse(res.body);
      if (!parsed.success) throw new HttpError('lrclib', 502, 'lrclib answered an unknown shape');
      return parsed.data;
    },
    async search(params) {
      const res = await call('/api/search', params);
      if (res.status === 404) return [];
      const parsed = LrclibSearch.safeParse(res.body);
      if (!parsed.success) throw new HttpError('lrclib', 502, 'lrclib answered an unknown shape');
      return parsed.data;
    },
  };
}

export interface LyricsService {
  /** The matches for a song, best first; `not_found` when the caller cannot see a song by that id. */
  matches(token: string, trackId: string): Promise<LyricsMatch[] | 'not_found'>;
}

export function lyricsService(deps: {
  lrclib: LrclibClient;
  library: Pick<JellyfinLibrary, 'song'>;
  cache: CacheStore;
  log: Logger;
}): LyricsService {
  /** One LrcLib lookup per song at a time, however many in the house open its lyrics together. */
  const inFlight = new Map<string, Promise<{ matches: LyricsMatch[]; complete: boolean }>>();

  /**
   * `complete`: every call made answered. A lookup with one call failed keeps what the other found
   * for this answer but is not cached, so a passing LrcLib hiccup is not remembered for days.
   */
  async function lookUp(song: LrclibSong): Promise<{ matches: LyricsMatch[]; complete: boolean }> {
    const getParams = lrclibGetParams(song);
    const searchParams = lrclibSearchParams(song);
    // Both at once: the search's records are the next matches "Wrong lyrics?" offers.
    const [exact, found] = await Promise.allSettled([
      getParams ? deps.lrclib.get(getParams) : Promise.resolve(null),
      searchParams ? deps.lrclib.search(searchParams) : Promise.resolve([]),
    ]);
    const failed = [exact, found].find((r) => r.status === 'rejected');
    const matches = rankLrclib(
      song,
      exact.status === 'fulfilled' ? exact.value : null,
      found.status === 'fulfilled' ? found.value : [],
    );
    if (failed && !matches.length) throw failed.reason;
    return { matches, complete: !failed };
  }

  return {
    async matches(token, trackId) {
      const song = await deps.library.song(token, trackId);
      if (!song) return 'not_found';
      const key = `lrclib:${trackId}`;
      const cached = deps.cache.get<LyricsMatch[]>(key);
      if (cached) return cached;
      let pending = inFlight.get(trackId);
      if (!pending) {
        pending = lookUp(song)
          .then((answer) => {
            const { matches, complete } = answer;
            if (complete)
              deps.cache.set(key, matches, matches.length ? LYRICS_HIT_TTL_MS : LYRICS_MISS_TTL_MS);
            return answer;
          })
          .finally(() => inFlight.delete(trackId));
        inFlight.set(trackId, pending);
      }
      try {
        return (await pending).matches;
      } catch (error) {
        deps.log.warn(
          {
            kind: 'lyrics',
            status: error instanceof HttpError ? error.status : undefined,
          },
          'LrcLib did not answer',
        );
        throw error;
      }
    },
  };
}
