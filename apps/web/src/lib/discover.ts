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
  lastDays,
  songKey,
} from '@renaissance/core';
import {
  LOG_ARTIST_SHARE,
  LOG_SEED_DAYS,
  artistKey,
  listeningSeedScores,
} from '@renaissance/core/discover-deck';
import type { LogSeedScores } from '@renaissance/core/discover-deck';
import type {
  Discover,
  DiscoverPick,
  DiscoverSeed,
  DiscoverVibeId,
  MusicRequest,
  Track,
} from '@renaissance/core';
import type { TFunction } from 'i18next';

import { getListeningLog } from './history';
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
});

/** Answers already had this session, per vibe ('' = own mix): switching back is instant. */
const answers = new Map<string, Discover>();

const SEEDS = 12;
const DAY_MS = 24 * 60 * 60_000;

/**
 * The songs to start from, most first: each song in the library counts one, each play three, a
 * favourite five, a song added in the last month two, a song asked for three. The listening log
 * (F47), when there is one, adds each song's recent plays (a full play this week four, halved each
 * month, a skip three against) and ranks a song up or down by a quarter of its artist's log score.
 * One song per artist, so twelve seeds reach twelve different corners of the library. `have` is
 * every song in the library or the requests, so the hub leaves them out.
 */
export function discoverSeeds(
  tracks: readonly Track[],
  requests: Iterable<MusicRequest>,
  now = Date.now(),
  log?: LogSeedScores,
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
  for (const s of log?.songs.values() ?? []) bump(s.title, s.artist, s.score);
  const rankOf = ({ song, score }: { song: DiscoverSeed; score: number }) =>
    score + LOG_ARTIST_SHARE * (log?.artists.get(artistKey(song.artist)) ?? 0);
  const songs: DiscoverSeed[] = [];
  const artists = new Set<string>();
  for (const entry of [...scored.values()]
    .map((e) => ({ ...e, rank: rankOf(e) }))
    .sort((a, b) => b.rank - a.rank || a.song.title.localeCompare(b.song.title))) {
    const { song, score, rank } = entry;
    // A song skipped more than played, or by an artist skipped that much, is no seed.
    if (score <= 0 || rank <= 0) continue;
    const who = artistKey(song.artist);
    if (artists.has(who)) continue;
    artists.add(who);
    songs.push(song);
    if (songs.length >= SEEDS) break;
  }
  return { songs, have: [...have].slice(0, 20_000) };
}

/** How long Discover waits on the listening log before asking with the library's seeds alone. */
const LOG_READ_MS = 1500;

/**
 * The listening log's seed scores for the signed-in user, or none when the log is off, not open
 * yet, unreadable or slower than `LOG_READ_MS`: Discover then seeds from the library alone.
 */
async function listeningScores(): Promise<LogSeedScores | undefined> {
  const log = getListeningLog();
  if (!log) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A read that hangs (another tab upgrading the database) must not hold Discover up.
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), LOG_READ_MS);
  });
  try {
    const events = await Promise.race([log.events(lastDays(LOG_SEED_DAYS)), late]);
    return events ? listeningSeedScores(events) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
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
  const { client } = hubStore.get();
  if (!client) return Promise.resolve();
  const { vibe } = discoverStore.get();
  // An ask for this vibe still out (even if the tab went to another vibe and back) is shared.
  const pending = latest.get(vibe ?? '');
  if (pending && !refresh) return pending;
  discoverStore.set((s) => ({ ...s, status: 'loading' }));
  let songs: DiscoverSeed[] = [];
  const run = listeningScores()
    .then((log) => {
      const seeds = discoverSeeds(
        libraryStore.get().snapshot.tracks,
        requestsStore.get().values(),
        Date.now(),
        log,
      );
      songs = seeds.songs;
      return client.discover({
        songs,
        have: seeds.have,
        ...(refresh ? { refresh: true } : {}),
        ...(vibe ? { vibe } : {}),
      });
    })
    .then((answer) => {
      const data = withoutHidden(answer);
      // Only a whole answer is kept for switching back; a part-filled one is asked again.
      const whole =
        (!songs.length || data.songs.length > 0) &&
        (vibe ? data.songs.length > 0 : data.chart.length > 0);
      if (latest.get(vibe ?? '') !== run) return;
      if (whole) answers.set(vibe ?? '', data);
      else answers.delete(vibe ?? '');
      if (discoverStore.get().vibe === vibe) discoverStore.set({ status: 'ready', data, vibe });
    })
    .catch(() => {
      if (latest.get(vibe ?? '') !== run) return;
      if (discoverStore.get().vibe === vibe) discoverStore.set((s) => ({ ...s, status: 'failed' }));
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
  discoverStore.set({ status: had ? 'ready' : 'loading', data: had ?? null, vibe });
  return had ? Promise.resolve() : loadDiscover();
}

/** Surprise me: any vibe but the one on now. */
export function surpriseVibe(random = Math.random): Promise<void> {
  const current = discoverStore.get().vibe;
  const others = DISCOVER_VIBE_IDS.filter((v) => v !== current);
  const pick = others[Math.floor(random() * others.length)] ?? others[0]!;
  return setDiscoverVibe(pick);
}

/**
 * An answer less the songs turned down in this tab, wherever they sit: the deck's Not for me can
 * turn down a new release or a chart song too.
 */
function withoutHidden(data: Discover): Discover {
  const keep = (song: { id: string }) => !hiddenHere.has(song.id);
  return {
    ...data,
    songs: data.songs.filter((p) => keep(p.song)),
    releases: data.releases.filter((r) => keep(r.song)),
    chart: data.chart.filter(keep),
  };
}

/** A thumbs-down: the song leaves the screen at once and the hub keeps it out for good. */
export async function hideDiscoverSong(pick: DiscoverPick, t: TFunction): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return;
  const { song } = pick;
  hiddenHere.add(song.id);
  discoverStore.set((s) => (s.data ? { ...s, data: withoutHidden(s.data) } : s));
  for (const [key, data] of answers) answers.set(key, withoutHidden(data));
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
  hiddenHere.clear();
  answers.clear();
  try {
    sessionStorage.removeItem(VIBE_KEY);
  } catch {
    // nothing kept
  }
  discoverStore.set({ status: 'idle', data: null, vibe: null });
  moodDiscoverStore.set({ status: 'idle', seedKey: '', picks: [] });
}

export const resetDiscoverForTests = resetDiscover;
