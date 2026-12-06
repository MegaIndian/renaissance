/**
 * Discover (F88) on the web: the seeds and the artists the library has go to the hub, which
 * answers similar artists, new releases and the chart from Deezer. The answer is kept for the
 * session; Refresh asks past the hub's six-hour cache. A thumbs-down hides the artist at once.
 */
import { HubClientError, createStore, normalize } from '@renaissance/core';
import type { Discover, DiscoverArtist, MusicRequest, Track } from '@renaissance/core';
import type { TFunction } from 'i18next';

import { hubStore, requestsStore } from './hub';
import { libraryStore } from './library';
import { toast } from './toast';

export interface DiscoverState {
  status: 'idle' | 'loading' | 'ready' | 'failed';
  data: Discover | null;
}

export const discoverStore = createStore<DiscoverState>({ status: 'idle', data: null });

const SEEDS = 8;
const DAY_MS = 24 * 60 * 60_000;

/** "Lil Tjay feat. 6LACK", "Drake & Future": the first named artist (the hub splits the same way). */
export function primaryArtist(name: string): string {
  return (
    name.split(/\s*(?:,|&|\bx\b|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b)\s*/i)[0] ?? name
  ).trim();
}

/**
 * The artists to start from, most first: each song in the library counts once, each play three
 * times, a favourite five, a song added in the last month two, and each song asked for three.
 * `have` is every artist named anywhere in the library or the requests, so the hub leaves them out.
 */
export function discoverSeeds(
  tracks: readonly Track[],
  requests: Iterable<MusicRequest>,
  now = Date.now(),
): { seeds: string[]; have: string[] } {
  const weight = new Map<string, { name: string; score: number }>();
  const have = new Map<string, string>();
  const bump = (raw: string, score: number) => {
    const name = primaryArtist(raw);
    if (!name) return;
    const key = normalize(name);
    const entry = weight.get(key) ?? { name, score: 0 };
    entry.score += score;
    weight.set(key, entry);
  };
  const note = (raw: string) => {
    for (const part of raw.split(/\s*(?:,|&|\bx\b|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b)\s*/i)) {
      const name = part.trim();
      if (name) have.set(normalize(name), name);
    }
  };
  for (const t of tracks) {
    const artist = t.albumArtistName || t.artistName;
    if (!artist) continue;
    const added = t.dateAdded ? Date.parse(t.dateAdded) : NaN;
    bump(
      artist,
      1 + 3 * t.playCount + (t.isFavorite ? 5 : 0) + (now - added < 30 * DAY_MS ? 2 : 0),
    );
    note(artist);
    if (t.artistName) note(t.artistName);
  }
  for (const r of requests) {
    if (r.status === 'cancelled') continue;
    bump(r.artist, 3);
    note(r.artist);
  }
  const seeds = [...weight.values()]
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, SEEDS)
    .map((e) => e.name);
  return { seeds, have: [...have.values()].slice(0, 1000) };
}

let inFlight: Promise<void> | null = null;

/** Loads Discover once per session (or again with `refresh`); concurrent calls share one. */
export function loadDiscover(refresh = false): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return Promise.resolve();
  if (inFlight && !refresh) return inFlight;
  const { seeds, have } = discoverSeeds(
    libraryStore.get().snapshot.tracks,
    requestsStore.get().values(),
  );
  discoverStore.set((s) => ({ ...s, status: 'loading' }));
  const run = client
    .discover({ seeds, have, ...(refresh ? { refresh: true } : {}) })
    .then((data) => discoverStore.set({ status: 'ready', data }))
    .catch(() => discoverStore.set((s) => ({ ...s, status: 'failed' })))
    .finally(() => {
      if (inFlight === run) inFlight = null;
    });
  inFlight = run;
  return run;
}

/** A thumbs-down: the artist leaves the screen at once and the hub keeps it out for good. */
export async function hideDiscoverArtist(artist: DiscoverArtist, t: TFunction): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return;
  discoverStore.set((s) =>
    s.data
      ? { ...s, data: { ...s.data, similar: s.data.similar.filter((a) => a.id !== artist.id) } }
      : s,
  );
  try {
    await client.hideArtist({ artistId: artist.id, name: artist.name });
    toast(t('discover.hidden', { name: artist.name }));
  } catch (error) {
    const offline = !(error instanceof HubClientError);
    toast(t(offline ? 'catalogue.hubAway' : 'discover.hideFailed', { name: artist.name }), {
      tone: 'danger',
    });
  }
}

/** Tests: back to nothing loaded. */
export function resetDiscoverForTests(): void {
  inFlight = null;
  discoverStore.set({ status: 'idle', data: null });
}
