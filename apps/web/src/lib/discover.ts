/**
 * Discover (F88) on the web: the songs played and kept most, and every song the library has, go
 * to the hub, which answers songs like them, new releases and the chart from Deezer. The answer is
 * kept for the session; Refresh asks past the hub's six-hour cache. A thumbs-down hides the song
 * at once.
 */
import {
  DISCOVER_VIBE_IDS,
  HubClientError,
  createStore,
  primaryArtist,
  songKey,
} from '@renaissance/core';
import type {
  Discover,
  DiscoverPick,
  DiscoverSeed,
  DiscoverVibeId,
  MusicRequest,
  Track,
} from '@renaissance/core';
import type { TFunction } from 'i18next';

import { hubStore, requestsStore } from './hub';
import { libraryStore } from './library';
import { moodArtistKey, moodAvoidArtists, moodDiscoverSeeds, moodStore } from './mood';
import { toast } from './toast';

export interface DiscoverState {
  status: 'idle' | 'loading' | 'ready' | 'failed';
  data: Discover | null;
  /**
   * The vibe the tab is turned to (rap, EDM, ...), or null for the profile's own mix (Sahil,
   * 2026-12-06: "I don't want it to get stuck on one genre"). Kept for the browser tab's session.
   */
  vibe: DiscoverVibeId | null;
  /**
   * The answer on screen is not whole (no songs like yours, or no chart on the own mix): 'asking'
   * while it is asked again by itself, 'gaveUp' after the last try. Null for a whole answer.
   */
  retry: 'asking' | 'gaveUp' | null;
}

const VIBE_KEY = 'renaissance.discoverVibe';

function savedVibe(): DiscoverVibeId | null {
  try {
    const v = sessionStorage.getItem(VIBE_KEY);
    return DISCOVER_VIBE_IDS.some((x) => x === v) ? (v as DiscoverVibeId) : null;
  } catch {
    return null;
  }
}

export const discoverStore = createStore<DiscoverState>({
  status: 'idle',
  data: null,
  vibe: savedVibe(),
  retry: null,
});

/** Answers already had this session, per vibe ('' = own mix): switching back is instant. */
const answers = new Map<string, Discover>();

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

/**
 * A part-filled answer (Deezer busy, seed lookups or song mixes failing) is asked again by itself
 * after these waits, then the page says it could not load (Sahil, 2026-12-07: "Why do I not see
 * Songs like yours?").
 */
export const DISCOVER_RETRY_MS = [4_000, 12_000, 30_000] as const;
/** Tries already made for each vibe's part-filled answer, and the next one waiting. */
const tries = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function stopRetry(key: string): void {
  const timer = timers.get(key);
  if (timer !== undefined) clearTimeout(timer);
  timers.delete(key);
}

/** Whether an answer has every part the page shows for it. */
function isWhole(data: Discover, seeded: boolean, vibe: DiscoverVibeId | null): boolean {
  return (
    (!seeded || data.songs.length > 0) && (vibe ? data.songs.length > 0 : data.chart.length > 0)
  );
}

/** The next try for a part-filled answer, or 'gaveUp' after the last. */
function retryLater(vibe: DiscoverVibeId | null): 'asking' | 'gaveUp' {
  const key = vibe ?? '';
  stopRetry(key);
  const done = tries.get(key) ?? 0;
  const wait = DISCOVER_RETRY_MS[done];
  if (wait === undefined) return 'gaveUp';
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      // The tab went to another vibe, or signed out: that vibe is asked afresh when it comes back.
      if (discoverStore.get().vibe !== vibe || !hubStore.get().client) return;
      tries.set(key, done + 1);
      void ask(false);
    }, wait),
  );
  return 'asking';
}

/** Songs turned down in this tab: an answer already on its way when one was hidden leaves it out. */
const hiddenHere = new Set<string>();
/** The newest ask for each vibe: an older one that settles later changes nothing. */
const latest = new Map<string, Promise<void>>();

/**
 * Loads Discover for the chosen vibe once per session (or again with `refresh`); concurrent calls
 * for the same vibe share one, and an answer for a vibe left meanwhile is dropped.
 */
export function loadDiscover(refresh = false): Promise<void> {
  // Asked by the page or Refresh: a part-filled answer gets its whole run of tries again.
  const key = discoverStore.get().vibe ?? '';
  if (!latest.has(key) || refresh) {
    stopRetry(key);
    tries.delete(key);
  }
  return ask(refresh);
}

function ask(refresh: boolean): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return Promise.resolve();
  const { vibe } = discoverStore.get();
  // An ask for this vibe still out (even if the tab went to another vibe and back) is shared.
  const pending = latest.get(vibe ?? '');
  if (pending && !refresh) return pending;
  const { songs, have } = discoverSeeds(
    libraryStore.get().snapshot.tracks,
    requestsStore.get().values(),
  );
  discoverStore.set((s) => ({ ...s, status: 'loading' }));
  const run = client
    .discover({
      songs,
      have,
      ...(refresh ? { refresh: true } : {}),
      ...(vibe ? { vibe } : {}),
    })
    .then((answer) => {
      if (latest.get(vibe ?? '') !== run) return;
      let data: Discover = {
        ...answer,
        songs: answer.songs.filter((p) => !hiddenHere.has(p.song.id)),
        chart: answer.chart.filter((s) => !hiddenHere.has(s.id)),
      };
      // A try that fills one part but misses another keeps the parts the last try brought.
      const shown = discoverStore.get();
      const before = shown.vibe === vibe && shown.retry ? shown.data : null;
      if (before) {
        data = {
          ...data,
          songs: data.songs.length ? data.songs : before.songs,
          releases: data.releases.length ? data.releases : before.releases,
          chart: data.chart.length ? data.chart : before.chart,
        };
      }
      // Only a whole answer is kept for switching back; a part-filled one is asked again.
      const whole = isWhole(data, songs.length > 0, vibe);
      if (whole) {
        answers.set(vibe ?? '', data);
        stopRetry(vibe ?? '');
        tries.delete(vibe ?? '');
      } else answers.delete(vibe ?? '');
      if (discoverStore.get().vibe !== vibe) return;
      discoverStore.set({ status: 'ready', data, vibe, retry: whole ? null : retryLater(vibe) });
    })
    .catch(() => {
      if (latest.get(vibe ?? '') !== run) return;
      if (discoverStore.get().vibe !== vibe) return;
      const shown = discoverStore.get();
      // A try after a part-filled answer that fails outright keeps that answer and tries on.
      if (shown.retry && shown.data) {
        discoverStore.set({ ...shown, status: 'ready', retry: retryLater(vibe) });
        return;
      }
      discoverStore.set((s) => ({ ...s, status: 'failed' }));
    })
    .finally(() => {
      if (latest.get(vibe ?? '') === run) latest.delete(vibe ?? '');
    });
  latest.set(vibe ?? '', run);
  return run;
}

/** Turns the whole tab to a vibe (null = back to the profile's own mix). */
export function setDiscoverVibe(vibe: DiscoverVibeId | null): Promise<void> {
  try {
    if (vibe) sessionStorage.setItem(VIBE_KEY, vibe);
    else sessionStorage.removeItem(VIBE_KEY);
  } catch {
    // Private mode: the vibe lasts until the page reloads.
  }
  const had = answers.get(vibe ?? '');
  discoverStore.set({ status: had ? 'ready' : 'loading', data: had ?? null, vibe, retry: null });
  return had ? Promise.resolve() : loadDiscover();
}

/** Surprise me: any vibe but the one on now. */
export function surpriseVibe(random = Math.random): Promise<void> {
  const current = discoverStore.get().vibe;
  const others = DISCOVER_VIBE_IDS.filter((v) => v !== current);
  const pick = others[Math.floor(random() * others.length)] ?? others[0]!;
  return setDiscoverVibe(pick);
}

/** A thumbs-down: the song leaves the screen at once and the hub keeps it out for good. */
export async function hideDiscoverSong(pick: DiscoverPick, t: TFunction): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return;
  const { song } = pick;
  hiddenHere.add(song.id);
  // Gone at once from the songs and the chart, here and in the answers kept for other vibes.
  const without = (data: Discover): Discover => ({
    ...data,
    songs: data.songs.filter((p) => p.song.id !== song.id),
    chart: data.chart.filter((s) => s.id !== song.id),
  });
  discoverStore.set((s) => (s.data ? { ...s, data: without(s.data) } : s));
  for (const [key, data] of answers) answers.set(key, without(data));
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

/**
 * Back to nothing loaded: on a sign-out, so the next person in this tab never sees the last one's
 * answers (built from their library), and in tests.
 */
export function resetDiscover(): void {
  latest.clear();
  for (const key of [...timers.keys()]) stopRetry(key);
  tries.clear();
  hiddenHere.clear();
  answers.clear();
  try {
    sessionStorage.removeItem(VIBE_KEY);
  } catch {
    // nothing kept
  }
  discoverStore.set({ status: 'idle', data: null, vibe: null, retry: null });
  moodDiscoverStore.set({ status: 'idle', seedKey: '', picks: [] });
}

export const resetDiscoverForTests = resetDiscover;
