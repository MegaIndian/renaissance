/**
 * `GET /catalogue/search?q=`: typeahead for the one search box (F61). Answers at once: the cache
 * when the words were looked up before, else Deezer rows (`partial: true`); MusicBrainz is asked
 * with `&full=1` (the search page behind Enter) and when a song is added, never per keystroke.
 * Deezer calls are spaced through their own limiter, so the typist's older prefix is dropped
 * (`503 superseded`) and a full queue answers `503 busy`; the app keeps the rows it has and asks
 * again. A Jellyfin failure costs the rows their library marks, never the rows.
 */
import type { LibraryHit } from '@renaissance/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import { LimiterBusyError } from '../catalogue/rate-limiter.js';
import { isSongTyped } from '../catalogue/relevance.js';
import type { CatalogueService } from '../catalogue/service.js';
import type { JellyfinLibrary } from '../jellyfin/library.js';

const Query = z.object({
  q: z.string().trim().min(2).max(200),
  /** `1`: wait for MusicBrainz (the full search); anything else is the typeahead. */
  full: z.enum(['0', '1']).optional(),
  /** `0`: the caller marks library rows itself (it holds the library); no Jellyfin lookups. */
  marks: z.enum(['0', '1']).optional(),
});

/**
 * A typist's next letters name the same artists: their library songs are kept for half a minute
 * per token (speed pass, 2026-12-05), so each keystroke does not ask Jellyfin again.
 */
const BY_ARTIST_TTL_MS = 30_000;
const byArtistCache = new Map<string, { at: number; hits: Promise<LibraryHit[]> }>();

function cachedByArtists(
  library: JellyfinLibrary,
  token: string,
  artists: string[],
): Promise<LibraryHit[]> {
  const key = `${token}|${artists.join('|').toLowerCase()}`;
  const now = Date.now();
  const hit = byArtistCache.get(key);
  if (hit && now - hit.at < BY_ARTIST_TTL_MS) return hit.hits;
  if (byArtistCache.size > 200) byArtistCache.clear();
  const hits = library.tracksByArtists(token, artists);
  byArtistCache.set(key, { at: now, hits });
  hits.catch(() => byArtistCache.delete(key));
  return hits;
}

export async function catalogueRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; catalogue: CatalogueService; library: JellyfinLibrary },
): Promise<void> {
  /**
   * The full search (Enter): MusicBrainz waited for. When it fails past its retries or its queue
   * is full, the typeahead rows answer instead, marked `busy` with no exact row when none of
   * them is the song typed, so the app offers no primary Add on a radio edit (functionality Y).
   */
  async function fullOrTypeahead(q: string, who: { owner: string }) {
    // The typeahead rows and the full search start together. When the rows already hold the song
    // typed, they answer at once and the full search finishes in the background (it fills the
    // cache for the next keystroke and the add path); otherwise the full search is waited for,
    // since only MusicBrainz can find an original Deezer lacks (speed pass, 2026-12-05).
    const fullCall = deps.catalogue.search(q, who);
    fullCall.catch(() => undefined);
    const fast = await deps.catalogue.search(q, { ...who, fast: true }).catch(() => undefined);
    if (fast && !fast.busy && isSongTyped(q, fast)) {
      const { pending: _pending, ...rows } = fast;
      return { ...rows, exact: true };
    }
    try {
      const answer = await fullCall;
      return { ...answer, exact: !answer.busy && isSongTyped(q, answer) };
    } catch (error) {
      if (!(error instanceof LimiterBusyError)) {
        app.log.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'catalogue lookup failed; answering from the typeahead rows',
        );
      }
      const rowsNow = fast ?? (await deps.catalogue.search(q, { ...who, fast: true }));
      if (isSongTyped(q, rowsNow)) return { ...rowsNow, exact: true };
      const { pending: _pending, ...rows } = rowsNow;
      return { ...rows, busy: true, exact: false };
    }
  }

  app.get(
    '/catalogue/search',
    { preHandler: requireProfile(deps.authenticator) },
    async (request, reply) => {
      const parsed = Query.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
      }
      const who = { owner: request.profile!.id };
      const full = parsed.data.full === '1';
      // The library lookup for the words does not depend on the catalogue: start it now.
      const wantMarks = parsed.data.marks !== '0';
      const libraryHits =
        wantMarks && deps.library.configured && request.callerToken
          ? deps.library.search(request.callerToken, parsed.data.q, 10)
          : undefined;
      libraryHits?.catch(() => undefined);
      let result;
      try {
        result = full
          ? await fullOrTypeahead(parsed.data.q, who)
          : await deps.catalogue.search(parsed.data.q, { ...who, fast: true });
      } catch (error) {
        // Too many people typing, or this prefix was replaced by the caller's next letters: the
        // app retries (or has already asked for the newer words).
        if (error instanceof LimiterBusyError) {
          return reply
            .code(503)
            .header('retry-after', '1')
            .send({ error: error.code, message: error.message });
        }
        throw error;
      }
      // Library hits first (F61): songs already on the server carry their Jellyfin id. The words
      // are searched as a name, and the rows' artists are looked up too, so an artist query
      // ("kevin macleod") still marks the songs the server has.
      if (wantMarks && deps.library.configured && request.callerToken) {
        const token = request.callerToken;
        const artists = [...new Set(result.songs.map((s) => s.artist))].slice(0, 4);
        // Jellyfin down, restarting or refusing the token must not take the catalogue rows with
        // it: the typeahead is the whole add path with the model off. Its hits are marked when it
        // answers and left out, with a warning, when it does not (production AI).
        const orNothing = <T>(call: Promise<T>, empty: T): Promise<T> =>
          call.catch((error: unknown) => {
            request.log.warn(
              { error: error instanceof Error ? error.message : String(error) },
              'library lookup failed; typeahead answered from the catalogue alone',
            );
            return empty;
          });
        const [instant, byArtist] = await Promise.all([
          orNothing(libraryHits ?? deps.library.search(token, parsed.data.q, 10), {
            tracks: [],
            albums: [],
            artists: [],
          }),
          orNothing(cachedByArtists(deps.library, token, artists), []),
        ]);
        const sameSong = (
          t: { title: string; artist?: string | undefined },
          song: { title: string; artist: string },
        ) =>
          t.title.toLowerCase() === song.title.toLowerCase() &&
          !!t.artist &&
          song.artist.toLowerCase().includes(t.artist.toLowerCase().split(' ')[0] ?? '');
        for (const song of result.songs) {
          const hit =
            instant.tracks.find((t) => sameSong(t, song)) ??
            byArtist.find((t) => sameSong(t, song));
          if (hit) song.libraryId = hit.id;
        }
        for (const album of result.albums) {
          const hit = instant.albums.find(
            (a) => a.title.toLowerCase() === album.title.toLowerCase(),
          );
          if (hit) album.libraryId = hit.id;
        }
        result.songs.sort((a, b) => Number(!!b.libraryId) - Number(!!a.libraryId));
      }
      return result;
    },
  );
}
