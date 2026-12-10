/**
 * Artist radio and song radio (F43): a queue that never ends, of songs like one artist or one song.
 *
 * The server proposes (Jellyfin InstantMix for the artist or the song, plus a mix around the song
 * playing now when the radio tops up), and this module decides, with nothing but the songs it is
 * given and a clock:
 *
 * - closeness: the server's own order, so the first songs of the seed's mix count most;
 * - favourites and songs played often or in the last 30 days count up;
 * - a song played in the last hour counts well down (heard it already);
 * - a small jitter from a seeded random source, so two radios differ but one seed always gives the
 *   same order (tests assert it);
 * - no artist fills a batch: the seed's own artist takes at most 4 songs of 10 (a song radio's own
 *   song included), any other at most 2, and the same artist never plays twice in a row when another
 *   order avoids it.
 *
 * A song the radio has queued once is never queued again by the same radio. The web layer asks for
 * more when three songs are left.
 */
import { z } from 'zod';

import type { Track } from './models';
import { firstArtist, moodArtistKey } from './mood';
import type { QueueState } from './queue';
import { seededRandom } from './sort';

export type RadioKind = 'artist' | 'song';

/** Songs per batch: the first one, and each top-up. */
export const RADIO_BATCH = 10;
/** Top up when this many songs (or fewer) are left after the one playing. */
export const RADIO_LOW_WATER = 3;
/** How many song ids one radio remembers as already queued. */
export const RADIO_USED_MAX = 2000;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

export const RADIO_WEIGHTS = {
  /** The first song of the server's mix gets this much, the last close to nothing. */
  closeness: 2,
  favorite: 1.5,
  /** Reached at about 15 plays (log scale). */
  plays: 1,
  /** Played in the last 30 days, more than an hour ago. */
  recent: 0.75,
  /** Played in the last hour. */
  lastHour: -4,
  /** Spread of the seeded jitter. */
  jitter: 0.75,
} as const;

/** What a radio starts from. */
export interface RadioSource {
  kind: RadioKind;
  /** The artist id or the song id the radio started from. */
  id: string;
  /** The artist's name or the song's title, as shown in the queue. */
  name: string;
  /** Every id the server uses for this artist (merged artists, `artists.ts`); `[id]` for a song. */
  ids: string[];
  /** The seed's artist key (`moodArtistKey`), so its own songs get the larger share of a batch. */
  artist: string;
}

/** One queue position the radio filled: the key and the song it held, as in the session mood. */
export interface RadioSlot {
  key: number;
  id: string;
}

export interface RadioState {
  source: RadioSource;
  /** Seeds the jitter; with `round`, the same radio always picks the same order. */
  seed: number;
  /** Batches queued so far. */
  round: number;
  /** Song ids this radio has queued, oldest first; never queued again. */
  used: string[];
  /** The queue positions the radio filled, so it can tell when the user played something else. */
  slots: RadioSlot[];
  /** The server and the library had nothing new left; the radio stops adding. */
  exhausted: boolean;
}

/**
 * The stored form, built on first use: a schema made at module load would be a side effect that
 * keeps this whole module in the web shell (the 218 kB budget) although only the radio chunk uses it.
 */
let schema: z.ZodType<RadioState> | undefined;
/** Longest id or name a stored radio may hold (a hand-edited store is refused, not trusted). */
const MAX_TEXT = 1000;
function radioStateSchema(): z.ZodType<RadioState> {
  schema ??= z.object({
    source: z.object({
      kind: z.enum(['artist', 'song']),
      id: z.string().min(1).max(MAX_TEXT),
      name: z.string().max(MAX_TEXT),
      ids: z.array(z.string().min(1).max(MAX_TEXT)).min(1).max(50),
      artist: z.string().max(MAX_TEXT),
    }),
    seed: z.number().int(),
    round: z.number().int().nonnegative(),
    used: z.array(z.string().max(MAX_TEXT)).max(RADIO_USED_MAX),
    slots: z
      .array(z.object({ key: z.number().int(), id: z.string().min(1).max(MAX_TEXT) }))
      .max(RADIO_USED_MAX),
    exhausted: z.boolean().default(false),
  }) as z.ZodType<RadioState>;
  return schema;
}

/** A stored radio, or null when anything about it is off. */
export function parseRadio(raw: unknown): RadioState | null {
  const parsed = radioStateSchema().safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function artistRadioSource(artist: {
  id: string;
  name: string;
  ids?: string[] | undefined;
}): RadioSource {
  const ids = [artist.id, ...(artist.ids ?? []).filter((id) => id !== artist.id)];
  return {
    kind: 'artist',
    id: artist.id,
    name: artist.name,
    ids,
    artist: firstArtist(artist.name).toLowerCase(),
  };
}

export function songRadioSource(track: Track): RadioSource {
  return {
    kind: 'song',
    id: track.id,
    name: track.title,
    ids: [track.id],
    artist: radioArtistKey(track),
  };
}

export function newRadio(source: RadioSource, seed: number): RadioState {
  return { source, seed: Math.trunc(seed), round: 0, used: [], slots: [], exhausted: false };
}

/** The artist a song counts toward for the caps; a song without one is its own artist. */
export function radioArtistKey(
  track: Pick<Track, 'id' | 'artistName' | 'albumArtistName'>,
): string {
  return moodArtistKey(track) || `song:${track.id}`;
}

export interface RadioScoreContext {
  now: number;
  /** Position in the candidate list and its length: earlier means closer to the seed. */
  rank: number;
  total: number;
  /** In [0, 1): the jitter for this song. */
  jitter: number;
}

/** One song's score; higher plays sooner. Exported so the weights can be tested one by one. */
export function scoreRadioTrack(track: Track, ctx: RadioScoreContext): number {
  const w = RADIO_WEIGHTS;
  let score = w.closeness * (1 - ctx.rank / Math.max(1, ctx.total));
  if (track.isFavorite) score += w.favorite;
  if (track.playCount > 0) score += w.plays * Math.min(1, Math.log2(1 + track.playCount) / 4);
  const last = track.lastPlayed ? Date.parse(track.lastPlayed) : NaN;
  if (Number.isFinite(last)) {
    const ago = ctx.now - last;
    if (ago >= 0 && ago < HOUR) score += w.lastHour;
    else if (ago >= HOUR && ago < 30 * DAY) score += w.recent;
  }
  return score + w.jitter * ctx.jitter;
}

export interface PickRadioOptions {
  now: number;
  count?: number;
  /** Ids not to pick besides the radio's own `used` (what is already in the queue). */
  exclude?: Iterable<string>;
  /** The artist key of the song the batch follows, so the seam does not repeat an artist. */
  after?: string | undefined;
  /**
   * Songs already in this batch that are not picked here (a song radio's own song): they count
   * toward the artist caps, and `count` is the batch size without them.
   */
  alongside?: readonly Track[];
}

/** How many songs of one batch an artist may take: the seed's own artist, any other. */
export function radioCaps(count: number): { source: number; other: number } {
  const other = Math.max(1, Math.round(count * 0.2));
  return { source: Math.max(other, Math.ceil(count * 0.4)), other };
}

/**
 * The next batch from `candidates` (server order first, closest first). Deterministic for one
 * state: the jitter comes from `seed` and `round`, ties break on the id.
 */
export function pickRadio(
  candidates: readonly Track[],
  state: RadioState,
  { now, count = RADIO_BATCH, exclude = [], after, alongside = [] }: PickRadioOptions,
): Track[] {
  if (count <= 0) return [];
  const skip = new Set<string>([
    ...state.used,
    ...exclude,
    state.source.kind === 'song' ? state.source.id : '',
  ]);
  const unique: Track[] = [];
  const seen = new Set<string>();
  for (const track of candidates) {
    if (skip.has(track.id) || seen.has(track.id)) continue;
    seen.add(track.id);
    unique.push(track);
  }
  const random = seededRandom(state.seed + state.round * 7919);
  const scored = unique
    .map((track, rank) => ({
      track,
      key: radioArtistKey(track),
      score: scoreRadioTrack(track, { now, rank, total: unique.length, jitter: random() }),
    }))
    .sort(
      (a, b) =>
        b.score - a.score || (a.track.id < b.track.id ? -1 : a.track.id > b.track.id ? 1 : 0),
    );

  const caps = radioCaps(count + alongside.length);
  const taken = new Map<string, number>();
  for (const track of alongside) {
    const key = radioArtistKey(track);
    taken.set(key, (taken.get(key) ?? 0) + 1);
  }
  const chosen: typeof scored = [];
  for (const entry of scored) {
    if (chosen.length >= count) break;
    const cap = entry.key === state.source.artist ? caps.source : caps.other;
    const n = taken.get(entry.key) ?? 0;
    if (n >= cap) continue;
    taken.set(entry.key, n + 1);
    chosen.push(entry);
  }

  // Spread: the best song whose artist differs from the one before it; but an artist holding more
  // than half of what is left goes now, or it would have to play twice in a row later.
  const out: Track[] = [];
  let previous = after;
  const rest = [...chosen];
  while (rest.length) {
    const left = new Map<string, number>();
    for (const e of rest) left.set(e.key, (left.get(e.key) ?? 0) + 1);
    let crowded: string | undefined;
    for (const [key, n] of left) if (key !== previous && n * 2 > rest.length) crowded = key;
    let at = rest.findIndex((e) => (crowded ? e.key === crowded : e.key !== previous));
    if (at < 0) at = 0;
    const [next] = rest.splice(at, 1);
    if (!next) break;
    out.push(next.track);
    previous = next.key;
  }
  return out;
}

/**
 * Songs from the library when the server's mix is short or empty (an artist without genres, a
 * server that does not mix): the seed's artist first, then songs sharing the most genres with it,
 * each group in a fixed order so the result is the same for the same library.
 */
export function localRadioCandidates(
  source: RadioSource,
  library: readonly Track[],
  limit = 200,
): Track[] {
  const own = library.filter((t) =>
    source.kind === 'artist'
      ? radioArtistKey(t) === source.artist || t.artistIds.some((id) => source.ids.includes(id))
      : radioArtistKey(t) === source.artist,
  );
  const seedSong = source.kind === 'song' ? library.find((t) => t.id === source.id) : undefined;
  const genres = new Set(
    (seedSong ? seedSong.genres : own.flatMap((t) => t.genres)).map((g) => g.trim().toLowerCase()),
  );
  const ownIds = new Set(own.map((t) => t.id));
  const byId = (a: Track, b: Track) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const near = genres.size
    ? library
        .filter((t) => !ownIds.has(t.id))
        .map((t) => ({ t, n: t.genres.filter((g) => genres.has(g.trim().toLowerCase())).length }))
        .filter((x) => x.n > 0)
        .sort((a, b) => b.n - a.n || byId(a.t, b.t))
        .map((x) => x.t)
    : [];
  return [...[...own].sort(byId), ...near].slice(0, limit);
}

/** Note a queued batch: its songs are used for good, its positions are the radio's. */
export function noteRadioQueued(state: RadioState, slots: readonly RadioSlot[]): RadioState {
  const used = [...state.used, ...slots.map((s) => s.id)];
  return {
    ...state,
    round: state.round + 1,
    used: used.length > RADIO_USED_MAX ? used.slice(-RADIO_USED_MAX) : used,
    slots: [...state.slots, ...slots].slice(-RADIO_USED_MAX),
  };
}

/** The radio's positions that still hold the song the radio put there. */
export function radioOwnedKeys(state: RadioState, queue: QueueState): Set<number> {
  const out = new Set<number>();
  for (const slot of state.slots) {
    const at = queue.keys.indexOf(slot.key);
    if (at >= 0 && queue.items[at]?.id === slot.id) out.add(slot.key);
  }
  return out;
}

/**
 * Still the radio's queue: one of its songs is playing or waiting. Playing an album or clearing the
 * queue replaces every key, and the radio is over.
 */
export function radioAlive(state: RadioState, queue: QueueState): boolean {
  if (queue.index < 0) return false;
  const owned = radioOwnedKeys(state, queue);
  return queue.keys.slice(queue.index).some((k) => owned.has(k));
}

/** Time to top up: three songs or fewer after the one playing. */
export function radioIsLow(queue: QueueState): boolean {
  return queue.index >= 0 && queue.items.length - queue.index - 1 <= RADIO_LOW_WATER;
}
