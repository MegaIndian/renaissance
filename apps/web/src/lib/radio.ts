/**
 * Artist radio and song radio on the web (F43; the model is `packages/core/src/radio.ts`). Starting a
 * radio replaces the queue with a first batch; while one of its songs is playing or waiting, the
 * radio follows the player and, when three songs are left, asks the server for more (the seed's
 * InstantMix, plus a mix around the song playing now) and the library for the rest, scores them and
 * adds the next batch at the end. Playing anything else ends it; "Stop radio" ends it and keeps what
 * is already queued. The radio lives in this browser per user, so a reload carries on.
 */
import {
  artistRadioSource,
  createStore,
  current,
  localRadioCandidates,
  newRadio,
  noteRadioQueued,
  parseRadio,
  pickRadio,
  radioAlive,
  radioArtistKey,
  radioIsLow,
  RADIO_BATCH,
  ServerError,
  songRadioSource,
} from '@renaissance/core';
import type {
  Artist,
  PlayerSnapshot,
  QueueState,
  RadioSource,
  RadioState,
  Track,
} from '@renaissance/core';
import type { TFunction } from 'i18next';

import { playNow } from './actions';
import { i18n } from './i18n';
import { libraryStore } from './library';
import { debug } from './log';
import { artistNameOf, titleOf } from './names';
import { getPlayer } from './player';
import { sessionStore } from './session';
import { toast } from './toast';

const STORAGE_KEY = 'renaissance.radio';

export const radioStore = createStore<RadioState | null>(null);

let now = (): number => Date.now();
let seedOf = (): number => Date.now() % 2_147_483_647;
/** Bumped whenever a radio starts or ends, so an answer for an older radio is dropped. */
let generation = 0;
/** True while the radio itself changes the queue: the listener must not judge half a change. */
let applying = false;
let refilling = false;

function storageKey(): string | null {
  const userId = sessionStore.get().session?.userId;
  return userId ? `${STORAGE_KEY}.${userId}` : null;
}

function set(state: RadioState | null): void {
  radioStore.set(state);
  const key = storageKey();
  if (!key) return;
  try {
    if (state) localStorage.setItem(key, JSON.stringify(state));
    else localStorage.removeItem(key);
  } catch (error) {
    debug('radio save failed', error);
  }
}

function load(): void {
  generation++;
  const key = storageKey();
  let saved: unknown;
  try {
    const raw = key ? localStorage.getItem(key) : null;
    saved = raw ? JSON.parse(raw) : null;
  } catch {
    saved = null;
  }
  radioStore.set(parseRadio(saved));
}

/** The library's copy of each song carries this user's latest hearts and plays. */
function withUserData(tracks: readonly Track[]): Track[] {
  const byId = new Map(libraryStore.get().snapshot.tracks.map((t) => [t.id, t]));
  return tracks.map((t) => {
    const own = byId.get(t.id);
    if (!own) return t;
    const out: Track = { ...t, isFavorite: own.isFavorite, playCount: own.playCount };
    if (own.lastPlayed) out.lastPlayed = own.lastPlayed;
    return out;
  });
}

/**
 * What the radio may choose from, closest first: the seed's own mix (wider each round), the mix
 * around the song playing now (from the second batch), then the library's fallback.
 */
async function candidates(
  state: RadioState,
  around: Track | undefined,
): Promise<{ tracks: Track[]; failed: boolean }> {
  const { adapter, session } = sessionStore.get();
  if (!adapter || !session) throw new Error('signed out');
  const library = adapter.library(session);
  const limit = Math.min(300, 100 + 50 * state.round);
  // An id the server does not know (404) has no mix; any other failure (no answer, a 5xx while
  // Jellyfin restarts) is an outage, never the end of the radio.
  let failed = false;
  const ask = async (what: string, call: () => Promise<Track[]>): Promise<Track[]> => {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof ServerError && error.status === 404)) failed = true;
      debug(`radio ${what} failed`, error);
      return [];
    }
  };
  const { source } = state;
  let seedMix: Track[] = [];
  if (source.kind === 'artist') {
    // A merged artist has several server ids; one of them may have no mix of its own.
    for (const id of source.ids) {
      seedMix = await ask('artist mix', () => library.artistMix(id, limit));
      if (seedMix.length) break;
    }
  } else {
    seedMix = await ask('song mix', () => library.instantMix(source.id, limit));
  }
  const drift =
    state.round > 0 && around && around.id !== source.id
      ? await ask('drift mix', () => library.instantMix(around.id, 50))
      : [];
  const local = localRadioCandidates(source, libraryStore.get().snapshot.tracks);
  return { tracks: withUserData([...seedMix, ...drift, ...local]), failed };
}

function slotsOf(queue: QueueState, from: number): { key: number; id: string }[] {
  return queue.keys.slice(from).map((key, i) => ({ key, id: queue.items[from + i]!.id }));
}

async function start(source: RadioSource, t: TFunction, first?: Track): Promise<boolean> {
  const mine = ++generation;
  let state = newRadio(source, seedOf());
  let pool: { tracks: Track[]; failed: boolean };
  try {
    pool = await candidates(state, first);
  } catch (error) {
    debug('radio start failed', error);
    toast(t('error.failed'), { tone: 'danger' });
    return false;
  }
  if (mine !== generation) return false;
  const picks = pickRadio(pool.tracks, state, {
    now: now(),
    count: first ? RADIO_BATCH - 1 : RADIO_BATCH,
    after: first ? radioArtistKey(first) : undefined,
    alongside: first ? [first] : [],
  });
  if (!picks.length) {
    if (pool.failed) toast(t('error.failed'), { tone: 'danger' });
    else toast(t('radio.nothing'));
    return false;
  }
  // The session mood would put its own songs ahead of the radio's.
  const mood = await import('./mood');
  const moodWasOn = mood.moodStore.get().keepGoing;
  if (moodWasOn) mood.setKeepGoing(false);
  if (mine !== generation) return false;
  const player = getPlayer();
  const before = player.snapshot.queue;
  const position = player.snapshot.position;
  // Song radio on the song playing now: it plays on where it is, and the radio follows it.
  const keepPlaying = first !== undefined && current(before)?.id === first.id;
  applying = true;
  try {
    if (keepPlaying) {
      for (let i = before.items.length - 1; i > before.index; i--) player.removeAt(i);
      player.addToEnd(picks);
    } else {
      playNow(first ? [first, ...picks] : picks, 0);
      // A radio is its own order: shuffle off brings it back with the first song still playing.
      if (player.snapshot.queue.shuffle) player.setShuffle(false);
    }
  } finally {
    applying = false;
  }
  state = noteRadioQueued(state, slotsOf(player.snapshot.queue, player.snapshot.queue.index));
  set(state);
  toast(t('radio.started', { name: radioName(source, t) }), {
    undo: () => {
      end();
      const { queue: playing } = player.snapshot;
      if (keepPlaying && playing.keys[playing.index] === before.keys[before.index]) {
        // The song plays on: only what comes after it goes back to how it was.
        const { queue } = player.snapshot;
        for (let i = queue.items.length - 1; i > queue.index; i--) player.removeAt(i);
        player.addToEnd(before.items.slice(before.index + 1));
      } else if (before.index < 0) player.clear();
      else player.restore(before, position);
      if (moodWasOn) mood.setKeepGoing(true);
    },
  });
  return true;
}

/** The artist's name or the song's title, with the usual fallback when the file has none. */
export function radioName(source: RadioSource, t: TFunction): string {
  return source.kind === 'artist'
    ? artistNameOf({ name: source.name }, t)
    : titleOf({ title: source.name }, t);
}

/** Artist radio: songs like this artist, never ending. */
export function startArtistRadio(artist: Artist, t: TFunction): Promise<boolean> {
  return start(artistRadioSource(artist), t);
}

/** Song radio: this song now, then songs like it, never ending. */
export function startSongRadio(track: Track, t: TFunction): Promise<boolean> {
  return start(songRadioSource(track), t, track);
}

/** Forget the radio; the queue stays as it is. */
export function endRadio(): void {
  end();
}

function end(): void {
  generation++;
  if (radioStore.get()) set(null);
}

/** "Stop radio": no more songs are added; the songs already queued stay. */
export function stopRadio(t: TFunction): void {
  const state = radioStore.get();
  if (!state) return;
  end();
  toast(t('radio.stopped'), {
    undo: () => {
      if (radioStore.get() || !radioAlive(state, getPlayer().snapshot.queue)) return;
      generation++;
      set(state);
      follow(getPlayer().snapshot);
    },
  });
}

/** Add the next batch at the end of the queue. */
async function refill(): Promise<void> {
  if (refilling) return;
  const state = radioStore.get();
  if (!state || state.exhausted) return;
  refilling = true;
  const mine = generation;
  try {
    const player = getPlayer();
    const pool = await candidates(state, current(player.snapshot.queue));
    if (mine !== generation || radioStore.get() !== state) return;
    const queue = player.snapshot.queue;
    const last = queue.items[queue.items.length - 1];
    const picks = pickRadio(pool.tracks, state, {
      now: now(),
      exclude: queue.items.map((t) => t.id),
      after: last ? radioArtistKey(last) : undefined,
    });
    if (!picks.length) {
      // Nothing new because the server did not answer: try again at the next song.
      if (pool.failed) return;
      set({ ...state, exhausted: true });
      toast(i18n.t('radio.exhausted'));
      return;
    }
    const from = queue.items.length;
    applying = true;
    try {
      player.addToEnd(picks);
    } finally {
      applying = false;
    }
    set(noteRadioQueued(state, slotsOf(player.snapshot.queue, from)));
  } catch (error) {
    // Offline or signed out: the next song change tries again.
    debug('radio refill failed', error);
  } finally {
    refilling = false;
  }
}

let lastQueue: QueueState | null = null;

function follow(snapshot: PlayerSnapshot): void {
  const state = radioStore.get();
  if (!state) return;
  const { queue } = snapshot;
  // A queue that is still loading after a reload is not the user playing something else.
  if (queue.index < 0 && !queue.items.length && !lastQueue) return;
  lastQueue = queue;
  if (!radioAlive(state, queue)) {
    end();
    return;
  }
  if (radioIsLow(queue)) void refill();
}

let detach: (() => void) | null = null;

/** Follow the player and the signed-in user; started once from `app.ts`, off the first paint. */
export function startRadioFollower(): void {
  if (detach) return;
  load();
  const player = getPlayer();
  // The saved queue may have come back before this chunk loaded: judge it now, not at its next change.
  if (player.snapshot.queue.items.length) follow(player.snapshot);
  const unsubscribePlayer = player.subscribe((snapshot) => {
    if (applying || snapshot.queue === lastQueue) return;
    follow(snapshot);
  });
  let lastUser = sessionStore.get().session?.userId;
  const unsubscribeSession = sessionStore.subscribe((s) => {
    const user = s.session?.userId;
    if (user === lastUser) return;
    // A sign-out the user asked for removes that person's radio from this browser, like the queue.
    if (lastUser && !user && s.reason !== 'expired') {
      try {
        localStorage.removeItem(`${STORAGE_KEY}.${lastUser}`);
      } catch {
        /* nothing to forget */
      }
    }
    lastUser = user;
    lastQueue = null;
    load();
    if (player.snapshot.queue.items.length) follow(player.snapshot);
  });
  detach = () => {
    unsubscribePlayer();
    unsubscribeSession();
  };
}

/** Tests. */
export function resetRadioForTests(options: { clock?: () => number; seed?: number } = {}): void {
  detach?.();
  detach = null;
  generation++;
  refilling = false;
  applying = false;
  lastQueue = null;
  now = options.clock ?? (() => Date.now());
  const { seed } = options;
  seedOf = seed === undefined ? () => Date.now() % 2_147_483_647 : () => seed;
  radioStore.set(null);
}

/** Tests: wait for a refill in flight. */
export function radioRefilling(): boolean {
  return refilling;
}
