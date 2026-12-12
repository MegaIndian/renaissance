/**
 * "From ListenBrainz" (F49) on the hub: a profile's ListenBrainz recommendations and its Weekly Jams
 * and Weekly Exploration, matched to the songs that profile can see on the server, by MusicBrainz
 * recording id first and then by title and artist. What ListenBrainz said is kept a week (it makes
 * new lists weekly); the match against the library is redone daily, so a song that arrives after a
 * request moves over without waiting for next week. Each profile's mix is its own.
 */
import {
  LB_RECOMMENDATION_COUNT,
  mergeMixSongs,
  metadataSongs,
  pickWeeklyPlaylists,
  playlistSongs,
  recommendationIds,
} from '@renaissance/core/listenbrainz-mix';
import type {
  LbMix,
  LbMixAnswer,
  LbMixPlaylist,
  LbMixSong,
} from '@renaissance/core/listenbrainz-mix';

import type { CacheStore } from '../db/cache.js';
import { cleanTitle } from '../fetch/clean.js';
import { matchesTrack } from '../jellyfin/library.js';
import type { JellyfinItem } from '../jellyfin/library.js';
import type { Logger } from '../log.js';
import { normalize } from '../text.js';
import { ListenBrainzReadError } from './reader.js';
import type { ListenBrainzReader } from './reader.js';

/** ListenBrainz makes new recommendations and playlists weekly. */
export const LB_FETCH_TTL_MS = 7 * 24 * 60 * 60_000;
/** An account with nothing yet (new, or few listens) is asked again sooner. */
export const LB_EMPTY_TTL_MS = 24 * 60 * 60_000;
/** The match against the library is redone this often, so requested songs move over. */
export const LB_MATCH_TTL_MS = 24 * 60 * 60_000;

/** What ListenBrainz said, before any matching: kept a week per profile and account. */
interface Fetched {
  fetchedAt: string;
  /** A playlist or the recording names could not be read: kept a day, not a week. */
  partial?: boolean;
  playlists: LbMixPlaylist[];
  songs: LbMixSong[];
}

/** ListenBrainz's MusicBrainz recording id on a Jellyfin song, whichever key the server used. */
function recordingIdsOf(item: JellyfinItem): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(item.ProviderIds ?? {})) {
    const k = key.toLowerCase();
    if ((k === 'musicbrainztrack' || k === 'musicbrainzrecording') && value)
      out.push(value.toLowerCase());
  }
  return out;
}

/**
 * The mix's songs split into the ones on the server (with `libraryId`) and the rest, in mix order.
 * A server song is used once, for the first mix song that matches it.
 */
export function matchMix(
  songs: readonly LbMixSong[],
  library: readonly JellyfinItem[],
): { inLibrary: LbMixSong[]; missing: LbMixSong[] } {
  const byId = new Map<string, JellyfinItem>();
  const byTitle = new Map<string, JellyfinItem[]>();
  const addTitle = (key: string, item: JellyfinItem) => {
    if (!key) return;
    const list = byTitle.get(key);
    if (list) {
      if (!list.includes(item)) list.push(item);
    } else byTitle.set(key, [item]);
  };
  for (const item of library) {
    for (const id of recordingIdsOf(item)) if (!byId.has(id)) byId.set(id, item);
    addTitle(normalize(item.Name), item);
    addTitle(cleanTitle(item.Name), item);
  }
  const used = new Set<string>();
  const inLibrary: LbMixSong[] = [];
  const missing: LbMixSong[] = [];
  for (const song of songs) {
    let hit = song.recordingId ? byId.get(song.recordingId) : undefined;
    if (!hit || used.has(hit.Id)) {
      const candidates = [
        ...(byTitle.get(normalize(song.title)) ?? []),
        ...(byTitle.get(cleanTitle(song.title)) ?? []),
      ];
      hit = candidates.find((i) => !used.has(i.Id) && matchesTrack(i, song.title, song.artist));
    }
    if (hit && !used.has(hit.Id)) {
      used.add(hit.Id);
      inLibrary.push({ ...song, libraryId: hit.Id });
    } else missing.push(song);
  }
  return { inLibrary, missing };
}

export interface LbMixDeps {
  reader: ListenBrainzReader;
  /** The profile's ListenBrainz account (the scrobbling connection, F60). */
  account(profile: string): { user: string; token: string } | 'reconnect' | null;
  /** ListenBrainz refused this token on a read; the account is marked only if it still holds it. */
  refused(profile: string, token: string): void;
  /** The songs the caller may see, by the caller's own Jellyfin token. */
  librarySongs(token: string): Promise<JellyfinItem[]>;
  cache: CacheStore;
  log: Logger;
  now?: () => number;
}

export function listenBrainzMixService(deps: LbMixDeps) {
  const { reader, cache, log } = deps;
  const now = deps.now ?? (() => Date.now());
  const fetchedKey = (profile: string, user: string) => `lbmix:fetched:${profile}:${user}`;
  const mixKey = (profile: string, user: string) => `lbmix:matched:${profile}:${user}`;
  const running = new Map<string, Promise<LbMixAnswer>>();

  async function fetchFromListenBrainz(user: string, token: string): Promise<Fetched> {
    const [recs, createdFor] = await Promise.all([
      reader.recommendations(user, token, LB_RECOMMENDATION_COUNT),
      reader.createdFor(user, token),
    ]);
    const ids = recommendationIds(recs);
    const refs = pickWeeklyPlaylists(createdFor, now());
    // One playlist or the names failing loses that part of the mix, not the rest; a refused
    // token still ends the build.
    const [metadataResult, ...listResults] = await Promise.allSettled([
      ids.length ? reader.recordings(ids, token) : Promise.resolve({}),
      ...refs.map((ref) => reader.playlist(ref.id, token)),
    ]);
    const settled = [metadataResult!, ...listResults];
    for (const r of settled)
      if (
        r.status === 'rejected' &&
        r.reason instanceof ListenBrainzReadError &&
        r.reason.code === 'reconnect'
      )
        throw r.reason;
    const partial = settled.some((r) => r.status === 'rejected');
    const value = (r: PromiseSettledResult<unknown> | undefined) =>
      r?.status === 'fulfilled' ? r.value : null;
    const metadata = value(metadataResult);
    const bySource = new Map(
      refs.map((ref, i) => [ref.source, playlistSongs(value(listResults[i]), ref.source)]),
    );
    const songs = mergeMixSongs([
      bySource.get('weekly-jams') ?? [],
      metadataSongs(metadata, ids),
      bySource.get('weekly-exploration') ?? [],
    ]);
    return {
      fetchedAt: new Date(now()).toISOString(),
      ...(partial ? { partial: true } : {}),
      playlists: refs.map((r) => ({ source: r.source, title: r.title, url: r.url })),
      songs,
    };
  }

  async function build(
    profile: string,
    user: string,
    token: string,
    callerToken: string,
  ): Promise<LbMixAnswer> {
    let fetched = cache.get<Fetched>(fetchedKey(profile, user), now());
    if (!fetched) {
      try {
        fetched = await fetchFromListenBrainz(user, token);
      } catch (error) {
        if (error instanceof ListenBrainzReadError && error.code === 'reconnect') {
          deps.refused(profile, token);
          return { status: 'reconnect' };
        }
        throw error;
      }
      cache.set(
        fetchedKey(profile, user),
        fetched,
        fetched.songs.length && !fetched.partial ? LB_FETCH_TTL_MS : LB_EMPTY_TTL_MS,
        now(),
      );
      log.info(
        { kind: 'listenbrainz-mix', profile, songs: fetched.songs.length },
        'fetched the ListenBrainz mix',
      );
    }
    const library = fetched.songs.length ? await deps.librarySongs(callerToken) : [];
    const { inLibrary, missing } = matchMix(fetched.songs, library);
    const mix: LbMix = {
      user,
      builtAt: fetched.fetchedAt,
      playlists: fetched.playlists,
      inLibrary,
      missing,
    };
    // Never past the fetch's own lifetime: the next build after that asks ListenBrainz again.
    const fetchTtl = fetched.songs.length && !fetched.partial ? LB_FETCH_TTL_MS : LB_EMPTY_TTL_MS;
    const left = Date.parse(fetched.fetchedAt) + fetchTtl - now();
    cache.set(mixKey(profile, user), mix, Math.max(0, Math.min(LB_MATCH_TTL_MS, left)), now());
    return { status: 'ready', mix };
  }

  return {
    /**
     * The profile's mix: from the cache while it is fresh, else built (one build per profile at a
     * time; a second caller waits on the first). `callerToken` is that profile's Jellyfin token.
     */
    async mix(profile: string, callerToken: string): Promise<LbMixAnswer> {
      const account = deps.account(profile);
      if (account === null) return { status: 'not_connected' };
      if (account === 'reconnect') return { status: 'reconnect' };
      const cached = cache.get<LbMix>(mixKey(profile, account.user), now());
      if (cached) return { status: 'ready', mix: cached };
      const key = `${profile}:${account.user}`;
      const inFlight = running.get(key);
      if (inFlight) return inFlight;
      const job = build(profile, account.user, account.token, callerToken).finally(() =>
        running.delete(key),
      );
      running.set(key, job);
      return job;
    },
  };
}
export type ListenBrainzMixService = ReturnType<typeof listenBrainzMixService>;
