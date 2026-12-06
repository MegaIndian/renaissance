/**
 * The mood tagger (F77, website-first): every song in the Jellyfin library is tagged once from
 * MusicBrainz (the recording's listener tags, else a search by title and artist, plus the artist's
 * tags) and Deezer (tempo and loudness), and the answer is kept 60 days in the hub's database (a song
 * nothing could be found for is asked again after 14). One song at a time, about two seconds apart,
 * so search and requests never wait behind it. Runs at start and every six hours for new songs.
 */
import type { SongTags, TagsAnswer } from '@renaissance/core';

import type { DeezerClient } from '../catalogue/deezer.js';
import type { MbTag, MusicBrainzClient } from '../catalogue/musicbrainz.js';
import { recordingQuery } from '../catalogue/musicbrainz.js';
import type { CacheStore } from '../db/cache.js';
import type { JellyfinItem } from '../jellyfin/library.js';
import { normalize } from '../text.js';
import { moodsFrom } from './vocab.js';

export const TAGS_TTL_MS = 60 * 24 * 60 * 60_000;
export const TAGS_MISS_TTL_MS = 14 * 24 * 60 * 60_000;
export const ARTIST_TTL_MS = 60 * 24 * 60 * 60_000;
export const TAG_GAP_MS = 1_500;
const VERSION = 'v2'; // v2 2026-12-06: artist genres no longer count as moods

type Song = JellyfinItem & { Genres?: string[] };

export function tagService(deps: {
  library: { configured: boolean; allTracks(): Promise<Song[]> };
  musicBrainz: Pick<MusicBrainzClient, 'tags' | 'searchRecordings'>;
  deezer: Pick<DeezerClient, 'searchTrack' | 'trackSound'>;
  cache: CacheStore;
  sleep?: (ms: number) => Promise<void>;
  log?: { info(obj: Record<string, unknown>, msg: string): void };
}) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const key = (id: string) => `tags:${VERSION}:${id}`;
  let ids: string[] = [];
  let done = 0;
  let running: Promise<void> | null = null;

  /** MusicBrainz calls that fail (busy, down) count as "no tags" for this pass only. */
  const quiet = async <T>(
    call: () => Promise<T>,
    fallback: T,
  ): Promise<{ value: T; ok: boolean }> => {
    try {
      return { value: await call(), ok: true };
    } catch {
      return { value: fallback, ok: false };
    }
  };

  async function artistTags(id: string | undefined): Promise<MbTag[]> {
    if (!id) return [];
    const cacheKey = `tags:artist:${id}`;
    const cached = deps.cache.get<MbTag[]>(cacheKey);
    if (cached) return cached;
    await sleep(TAG_GAP_MS);
    const { value, ok } = await quiet(() => deps.musicBrainz.tags('artist', id), []);
    if (ok) deps.cache.set(cacheKey, value, ARTIST_TTL_MS);
    return value;
  }

  async function tagOne(song: Song): Promise<SongTags> {
    const artist = song.Artists?.[0] ?? song.AlbumArtist ?? '';
    const ids = song.ProviderIds ?? {};
    let recordingId = ids['MusicBrainzRecording'] ?? ids['MusicBrainzTrack'];
    let artistId = ids['MusicBrainzArtist'];
    let complete = true;
    if (!recordingId && artist) {
      await sleep(TAG_GAP_MS);
      const found = await quiet(
        () => deps.musicBrainz.searchRecordings(recordingQuery(song.Name, artist), 3),
        [],
      );
      complete &&= found.ok;
      const hit = found.value.find((r) => normalize(r.title) === normalize(song.Name));
      recordingId = hit?.id;
      artistId ??= hit?.['artist-credit']?.[0]?.artist.id;
    }
    let recording: MbTag[] = [];
    if (recordingId) {
      await sleep(TAG_GAP_MS);
      const got = await quiet(() => deps.musicBrainz.tags('recording', recordingId!), []);
      complete &&= got.ok;
      recording = got.value;
    }
    const artistList = await artistTags(artistId);
    let bpm = 0;
    let gain: number | null = null;
    if (artist) {
      const hits = await deps.deezer.searchTrack(artist, song.Name, 3).catch(() => undefined);
      const hit = hits?.find((t) => normalize(t.title) === normalize(song.Name)) ?? hits?.[0];
      if (hit) {
        const sound = await deps.deezer.trackSound(hit.id).catch(() => undefined);
        if (sound) ({ bpm, gain } = sound);
      }
    }
    const tags = moodsFrom({ recording, artist: artistList, genres: song.Genres ?? [], bpm, gain });
    const found = tags.moods.length > 0 || tags.energy !== null;
    // A pass MusicBrainz refused is not remembered as "nothing": the next pass asks again.
    if (complete) deps.cache.set(key(song.Id), tags, found ? TAGS_TTL_MS : TAGS_MISS_TTL_MS);
    return tags;
  }

  async function pass(): Promise<void> {
    const songs = await deps.library.allTracks();
    ids = songs.map((s) => s.Id);
    const todo = songs.filter((s) => deps.cache.get(key(s.Id)) === undefined);
    done = songs.length - todo.length;
    deps.log?.info({ total: songs.length, todo: todo.length }, 'mood tagging started');
    for (const song of todo) {
      await tagOne(song).catch(() => undefined);
      done += 1;
    }
    deps.log?.info({ total: songs.length }, 'mood tagging finished');
  }

  return {
    /** Start a pass unless one is running; resolves when it ends. */
    run(): Promise<void> {
      if (!deps.library.configured) return Promise.resolve();
      running ??= pass()
        .catch(() => undefined)
        .finally(() => {
          running = null;
        });
      return running;
    },
    answer(): TagsAnswer {
      const tags: Record<string, SongTags> = {};
      for (const id of ids) {
        const t = deps.cache.get<SongTags>(key(id));
        if (t && (t.moods.length || t.energy !== null)) tags[id] = t;
      }
      return { tags, done, total: ids.length };
    },
    tagOne,
  };
}
export type TagService = ReturnType<typeof tagService>;
