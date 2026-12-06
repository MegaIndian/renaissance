/**
 * Discover (F88) on the web: the songs played and kept most, and every song the library has, go
 * to the hub, which answers songs like them, new releases and the chart from Deezer. The answer is
 * kept for the session; Refresh asks past the hub's six-hour cache. A thumbs-down hides the song
 * at once.
 */
import { HubClientError, createStore, primaryArtist, songKey } from '@renaissance/core';
import type { Discover, DiscoverPick, DiscoverSeed, MusicRequest, Track } from '@renaissance/core';
import type { TFunction } from 'i18next';

import { hubStore, requestsStore } from './hub';
import { libraryStore } from './library';
import { moodArtistKey, moodAvoidArtists, moodDiscoverSeeds, moodStore } from './mood';
import { toast } from './toast';

export interface DiscoverState {
  status: 'idle' | 'loading' | 'ready' | 'failed';
  data: Discover | null;
}

export const discoverStore = createStore<DiscoverState>({ status: 'idle', data: null });

const SEEDS = 12;
const DAY_MS = 24 * 60 * 60_000;

/**
 * The songs to start from, most first: each song in the library counts one, each play three, a favourite five, a song added in
 * the last month two, a song asked for three. One song per artist, so twelve seeds reach twelve
 * different corners of the library. `have` is every song in the library or the requests, so the
 * hub leaves them out.
 */
export function discoverSeeds(
  tracks: readonly Track[],
  requests: Iterable<MusicRequest>,
  now = Date.now(),
): { songs: DiscoverSeed[]; have: string[] } {
  const scored = new Map<string, { song: DiscoverSeed; score: number }>();
  const have = new Set<string>();
  const bump = (title: string, artist: string, score: number) => {
    const key = songKey(title, artist);
    have.add(key);
    const entry = scored.get(key) ?? { song: { title, artist }, score: 0 };
    entry.score += score;
    scored.set(key, entry);
  };
  for (const t of tracks) {
    const artist = t.artistName || t.albumArtistName;
    if (!artist || !t.title) continue;
    const added = t.dateAdded ? Date.parse(t.dateAdded) : NaN;
    bump(
      t.title,
      artist,
      1 + 3 * t.playCount + (t.isFavorite ? 5 : 0) + (now - added < 30 * DAY_MS ? 2 : 0),
    );
  }
  for (const r of requests) {
    if (r.status === 'cancelled' || r.kind !== 'track') continue;
    // A song Discover fetched by itself is not a sign of taste until someone keeps it.
    bump(r.title, r.artist, r.origin === 'discover' ? 0 : 3);
  }
  const songs: DiscoverSeed[] = [];
  const artists = new Set<string>();
  for (const { song, score } of [...scored.values()].sort(
    (a, b) => b.score - a.score || a.song.title.localeCompare(b.song.title),
  )) {
    if (score <= 0) break;
    const who = primaryArtist(song.artist).toLowerCase();
    if (artists.has(who)) continue;
    artists.add(who);
    songs.push(song);
    if (songs.length >= SEEDS) break;
  }
  return { songs, have: [...have].slice(0, 20_000) };
}

let inFlight: Promise<void> | null = null;

/** Loads Discover once per session (or again with `refresh`); concurrent calls share one. */
export function loadDiscover(refresh = false): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return Promise.resolve();
  if (inFlight && !refresh) return inFlight;
  const { songs, have } = discoverSeeds(
    libraryStore.get().snapshot.tracks,
    requestsStore.get().values(),
  );
  discoverStore.set((s) => ({ ...s, status: 'loading' }));
  const run = client
    .discover({ songs, have, ...(refresh ? { refresh: true } : {}) })
    .then((data) => discoverStore.set({ status: 'ready', data }))
    .catch(() => discoverStore.set((s) => ({ ...s, status: 'failed' })))
    .finally(() => {
      if (inFlight === run) inFlight = null;
    });
  inFlight = run;
  return run;
}

/** A thumbs-down: the song leaves the screen at once and the hub keeps it out for good. */
export async function hideDiscoverSong(pick: DiscoverPick, t: TFunction): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return;
  const { song } = pick;
  discoverStore.set((s) =>
    s.data
      ? { ...s, data: { ...s.data, songs: s.data.songs.filter((p) => p.song.id !== song.id) } }
      : s,
  );
  moodDiscoverStore.set((s) => ({ ...s, picks: s.picks.filter((p) => p.song.id !== song.id) }));
  try {
    await client.hideSong({ id: song.id, name: `${song.title} · ${song.artist}` });
    toast(t('discover.hidden', { name: song.title }));
  } catch (error) {
    const offline = !(error instanceof HubClientError);
    toast(t(offline ? 'catalogue.hubAway' : 'discover.hideFailed', { name: song.title }), {
      tone: 'danger',
    });
  }
}

/**
 * "For this mood": the same Discover call, seeded with the songs this listening session liked, chose
 * and played through instead of the all-time favourites. Songs by artists the session keeps skipping
 * are left out. Asked again only when the seeds change.
 */
export interface MoodDiscoverState {
  status: 'idle' | 'loading' | 'ready' | 'failed';
  seedKey: string;
  picks: DiscoverPick[];
}

export const moodDiscoverStore = createStore<MoodDiscoverState>({
  status: 'idle',
  seedKey: '',
  picks: [],
});

export function loadMoodDiscover(): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return Promise.resolve();
  const library = libraryStore.get().snapshot.tracks;
  const { session } = moodStore.get();
  const seeds = moodDiscoverSeeds(8);
  const seedKey = seeds.map((t) => t.id).join(',');
  const state = moodDiscoverStore.get();
  if (!seeds.length) {
    moodDiscoverStore.set({ status: 'idle', seedKey: '', picks: [] });
    return Promise.resolve();
  }
  if (seedKey === state.seedKey && state.status !== 'failed') return Promise.resolve();
  const { have } = discoverSeeds(library, requestsStore.get().values());
  const avoid = moodAvoidArtists(session);
  moodDiscoverStore.set({ status: 'loading', seedKey, picks: state.picks });
  return client
    .discover({
      songs: seeds.map((t) => ({
        title: t.title,
        artist: t.artistName || t.albumArtistName || '',
      })),
      have,
      // Not this profile's lasting taste: the hub keeps no seeds and fetches nothing from it.
      transient: true,
    })
    .then((data) => {
      if (moodDiscoverStore.get().seedKey !== seedKey) return;
      const picks = data.songs.filter(
        (p) => !avoid.has(moodArtistKey({ artistName: p.song.artist })),
      );
      moodDiscoverStore.set({ status: 'ready', seedKey, picks });
    })
    .catch(() => {
      if (moodDiscoverStore.get().seedKey === seedKey)
        moodDiscoverStore.set((s) => ({ ...s, status: 'failed' }));
    });
}

/** Tests: back to nothing loaded. */
export function resetDiscoverForTests(): void {
  inFlight = null;
  discoverStore.set({ status: 'idle', data: null });
  moodDiscoverStore.set({ status: 'idle', seedKey: '', picks: [] });
}
