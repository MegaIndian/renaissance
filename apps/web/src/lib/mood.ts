/**
 * Session mood on the web (see `packages/core/src/mood.ts`): follows the player, notes each song played
 * through or skipped and each heart, and when "Keep this vibe going" is on keeps five songs from the
 * library playing next, ahead of the rest of the queue, swapping them out the moment a skip says the mood moved.
 * Songs the user queued themselves are never touched. The session lives in this browser per user and
 * starts over after 45 minutes with no music.
 */
import {
  addRelated,
  classifyEnd,
  createStore,
  describeMood,
  emptyMoodSession,
  liveMoodSession,
  moodArtistKey,
  moodAvoidArtists,
  moodSeeds,
  moodChoices,
  moodProfile,
  noteMood,
  pickForMood,
  setMoodChips,
} from '@renaissance/core';
import type {
  MoodChips,
  MoodEventKind,
  MoodSession,
  MoodSummary,
  PlayerSnapshot,
  SongTags,
  Track,
} from '@renaissance/core';

import { hubStore } from './hub';
import { libraryStore } from './library';
import { debug } from './log';
import { getPlayer } from './player';
import { sessionStore } from './session';

/** Re-exported so screens reach the core model only through this chunk (shell budget). */
export { moodArtistKey, moodAvoidArtists, moodSeeds };

export const MOOD_AHEAD = 5;
const STORAGE_KEY = 'renaissance.mood';

export interface MoodState {
  session: MoodSession;
  /** "Keep this vibe going": the player tops up the queue from the library. */
  keepGoing: boolean;
  /** Queue keys of the songs the mood added, so they can be swapped and nothing else is touched. */
  autoKeys: number[];
}

export const moodStore = createStore<MoodState>({
  session: emptyMoodSession(Date.now()),
  keepGoing: false,
  autoKeys: [],
});

let now = (): number => Date.now();

function storageKey(): string | null {
  const userId = sessionStore.get().session?.userId;
  return userId ? `${STORAGE_KEY}.${userId}` : null;
}

function save(state: MoodState): void {
  const key = storageKey();
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(state));
  } catch (error) {
    debug('mood save failed', error);
  }
}

function load(): void {
  const key = storageKey();
  let saved: Partial<MoodState> | null;
  try {
    const raw = key ? localStorage.getItem(key) : null;
    saved = raw ? (JSON.parse(raw) as Partial<MoodState>) : null;
  } catch {
    saved = null;
  }
  const valid =
    saved?.session && Array.isArray(saved.session.signals) && saved.session.chips ? saved : null;
  const session = liveMoodSession(valid?.session ?? null, now());
  const fresh = session !== valid?.session;
  moodStore.set({
    session,
    keepGoing: !fresh && valid?.keepGoing === true,
    autoKeys: !fresh && Array.isArray(valid?.autoKeys) ? valid.autoKeys : [],
  });
}

function update(change: (state: MoodState) => MoodState): void {
  const before = moodStore.get();
  const after = change({ ...before, session: liveMoodSession(before.session, now()) });
  moodStore.set(after);
  save(after);
}

const tracks = (): readonly Track[] => libraryStore.get().snapshot.tracks;

/**
 * Mood and energy per song from the hub (F77: MusicBrainz listener tags, Deezer tempo and loudness),
 * read at start and every 30 minutes while the hub's first pass fills in. Without the hub the mood
 * runs on artist, genre and era alone.
 */
export const moodTagsStore = createStore<{
  tags: Record<string, SongTags>;
  done: number;
  total: number;
}>({
  tags: {},
  done: 0,
  total: 0,
});
const tagOf = (id: string): SongTags | undefined => moodTagsStore.get().tags[id];
let tagsTimer: ReturnType<typeof setInterval> | undefined;

export async function loadMoodTags(): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return;
  try {
    moodTagsStore.set(await client.tags());
  } catch (error) {
    debug('mood tags failed', error);
  }
}

/** What the mood is now, in words, and the chips to offer. */
export function moodSummary(): MoodSummary & { active: boolean } {
  const { session } = moodStore.get();
  const profile = moodProfile(session, now());
  return { ...describeMood(profile, session, tracks()), active: profile.active };
}

export function moodOptions(): MoodChips {
  return moodChoices(tracks());
}

/** Ask the server which songs it mixes around this one; they count toward the mood. */
async function relate(track: Track, weight: number): Promise<void> {
  const { adapter, session } = sessionStore.get();
  if (!adapter || !session) return;
  try {
    const mix = await adapter.library(session).instantMix(track.id, 40);
    const ids = mix.map((t) => t.id).filter((id) => id !== track.id);
    update((s) => ({ ...s, session: addRelated(s.session, ids, weight) }));
    refill(false);
  } catch (error) {
    debug('instant mix failed', error);
  }
}

function note(track: Track, kind: MoodEventKind): void {
  update((s) => ({ ...s, session: noteMood(s.session, track, kind, now(), tagOf(track.id)) }));
}

/** A heart on a song (or taken off one) while music plays. */
export function noteMoodFavorite(track: Track, liked: boolean): void {
  // A heart counts toward the mood only while there is music on: liking songs in the library
  // with nothing playing is not a mood.
  if (!getPlayer().snapshot.queue.items.length) return;
  note(track, liked ? 'like' : 'unlike');
  if (liked) void relate(track, 2);
  refill(false);
}

/** "More like this": the song becomes the mood, and the queue after it follows. */
export function moodFromSong(track: Track): void {
  update((s) => ({
    ...s,
    keepGoing: true,
    session: noteMood(s.session, track, 'seed', now(), tagOf(track.id)),
  }));
  void relate(track, 3);
  refill(true);
}

export function setMoodChipsNow(chips: MoodChips): void {
  update((s) => ({ ...s, session: setMoodChips(s.session, chips, now()) }));
  refill(true);
}

export function setKeepGoing(on: boolean): void {
  update((s) => ({ ...s, keepGoing: on }));
  if (on) refill(false);
  else dropAuto();
}

/** Start over: forget this session's likes, skips and chips, and the songs it queued. */
export function resetMood(): void {
  dropAuto();
  update(() => ({ session: emptyMoodSession(now()), keepGoing: false, autoKeys: [] }));
}

/** Start playing the mood from the library when nothing is playing. */
export function playMood(): boolean {
  const { session } = moodStore.get();
  const picks = pickForMood(moodProfile(session, now()), tracks(), {
    count: MOOD_AHEAD + 1,
    tags: tagOf,
  });
  if (!picks.length) return false;
  const player = getPlayer();
  player.playTracks(picks, 0);
  const keys = player.snapshot.queue.keys.slice(1);
  update((s) => ({ ...s, keepGoing: true, autoKeys: keys }));
  return true;
}

/** Take the mood's own upcoming songs out of the queue; the user's own songs stay. */
function dropAuto(): void {
  const player = getPlayer();
  const { autoKeys } = moodStore.get();
  if (!autoKeys.length) return;
  const auto = new Set(autoKeys);
  const { queue } = player.snapshot;
  // From the end, so earlier indexes stay valid; never the song playing.
  for (let i = queue.keys.length - 1; i > queue.index; i--) {
    if (auto.has(queue.keys[i] as number)) player.removeAt(i);
  }
  update((s) => ({ ...s, autoKeys: [] }));
}

/**
 * Keep `MOOD_AHEAD` mood songs after the current one. `swap` first takes out the mood's upcoming songs
 * (after a skip or a new choice) so the next song already reflects it.
 */
export function refill(swap: boolean): void {
  const state = moodStore.get();
  if (!state.keepGoing) return;
  const player = getPlayer();
  if (!player.snapshot.queue.items.length) return;
  if (swap) dropAuto();
  const { queue } = player.snapshot;
  const auto = new Set(moodStore.get().autoKeys);
  const upcomingAuto = queue.keys.slice(queue.index + 1).filter((k) => auto.has(k)).length;
  const need = MOOD_AHEAD - upcomingAuto;
  if (need <= 0) return;
  const exclude = new Set(queue.items.slice(queue.index).map((t) => t.id));
  const picks = pickForMood(moodProfile(state.session, now()), tracks(), {
    count: need,
    exclude,
    tags: tagOf,
  });
  if (!picks.length) return;
  // Mood songs play next, ahead of the rest of the queue: the vibe changes now, not after an album.
  // New ones go after the mood songs already waiting right behind the current song.
  const waiting = contiguousAuto(queue.keys, queue.index, auto);
  player.playNext(picks);
  const start = player.snapshot.queue.index + 1;
  for (let j = 0; j < waiting; j++) player.move(start + picks.length + j, start + j);
  const after = player.snapshot.queue;
  const added = after.keys.slice(start + waiting, start + waiting + picks.length);
  // Keys of songs no longer in the queue are forgotten.
  const live = new Set(player.snapshot.queue.keys);
  update((s) => ({ ...s, autoKeys: [...s.autoKeys.filter((k) => live.has(k)), ...added] }));
}

/** How many mood songs sit right behind the current one, with nothing of the user's between. */
function contiguousAuto(keys: readonly number[], index: number, auto: ReadonlySet<number>): number {
  let n = 0;
  while (auto.has(keys[index + 1 + n] as number)) n++;
  return n;
}

interface Watched {
  key: number;
  track: Track;
  position: number;
  duration: number;
  played: boolean;
}

let detach: (() => void) | null = null;

/**
 * Follow the player: when the current song changes, the one before it is judged played through,
 * skipped or neither, and the queue is topped up (or swapped, after a skip).
 */
export function startMood(): void {
  if (detach) return;
  load();
  // The hub's client appears after sign-in; tags are asked for then and every 30 minutes.
  const unsubscribeHub = hubStore.subscribe((h) => {
    if (h.client && !moodTagsStore.get().total) void loadMoodTags();
  });
  void loadMoodTags();
  tagsTimer = setInterval(() => void loadMoodTags(), 30 * 60_000);
  const player = getPlayer();
  let watched: Watched | null = null;
  const onSnapshot = (snap: PlayerSnapshot): void => {
    const { queue } = snap;
    const key = queue.keys[queue.index];
    const track = queue.items[queue.index];
    if (watched && watched.key !== key) {
      const was = watched;
      watched = null;
      if (was.played) {
        const kind = classifyEnd(was.position, was.duration, false);
        note(was.track, kind);
        refill(kind === 'skip');
      }
    }
    if (key === undefined || !track) return;
    if (!watched) {
      watched = { key, track, position: 0, duration: 0, played: false };
      // A new song on (a new album started, a song tapped): keep mood songs waiting behind it.
      refill(false);
    }
    if (snap.status === 'playing') watched.played = true;
    if (snap.position > 0 || watched.played) {
      watched.position = snap.position;
      watched.duration = snap.duration || track.duration;
    }
  };
  const unsubscribePlayer = player.subscribe(onSnapshot);
  let lastUser = sessionStore.get().session?.userId;
  const unsubscribeSession = sessionStore.subscribe((s) => {
    const user = s.session?.userId;
    if (user === lastUser) return;
    lastUser = user;
    load();
  });
  detach = () => {
    unsubscribeHub();
    if (tagsTimer) clearInterval(tagsTimer);
    unsubscribePlayer();
    unsubscribeSession();
  };
}

/** Tests. */
export function resetMoodForTests(clock?: () => number): void {
  detach?.();
  detach = null;
  now = clock ?? (() => Date.now());
  moodStore.set({ session: emptyMoodSession(now()), keepGoing: false, autoKeys: [] });
}
