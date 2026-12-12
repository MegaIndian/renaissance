/**
 * Discover's taste from the listening log, and the swipe deck's order (F88, F82). Pure functions:
 * web and mobile keep the inputs (the log, the deck's skips) where their platform keeps things.
 *
 * - `listeningSeedScores`: the songs and artists the log says this person plays, most recent full
 *   plays worth most, skips counting against. Discover adds them to the library's own seed scores.
 * - `deckSongs`: the swipe deck's cards, the page's songs with a sample, less the songs skipped on
 *   the deck lately; an artist skipped twice lately goes to the back.
 */
import type { ListenEvent } from './listening-log';
import { primaryArtist, songKey } from './hub';

const DAY_MS = 24 * 60 * 60_000;

/** How far back the log is read for seeds. */
export const LOG_SEED_DAYS = 180;
/** A play's weight halves every this many days: last week's plays count more than spring's. */
export const LOG_HALF_LIFE_DAYS = 30;
/** A play heard to the end (or 90 %). */
export const LOG_FULL_PLAY = 4;
/** A play that was neither a skip nor heard to the end (the tab closed, the queue cleared). */
export const LOG_PART_PLAY = 1;
/** A skip counts against the song and its artist. */
export const LOG_SKIP = -3;
/** An artist's own score adds this share to each of their songs' ranking. */
export const LOG_ARTIST_SHARE = 0.25;

export interface LogSeedSong {
  title: string;
  artist: string;
  score: number;
}

export interface LogSeedScores {
  /** By `songKey(title, artist)`. Negative when skips outweigh plays. */
  songs: Map<string, LogSeedSong>;
  /** By the lower-cased primary artist. */
  artists: Map<string, number>;
}

/** The lower-cased primary artist: the key `LogSeedScores.artists` and the seed picker share. */
export function artistKey(artist: string): string {
  return primaryArtist(artist).toLowerCase();
}

/** One play's worth: full plays most, skips against, halved every `LOG_HALF_LIFE_DAYS`. */
export function listenWeight(event: ListenEvent, now: number): number {
  const age = Math.max(0, now - Date.parse(event.at)) / DAY_MS;
  const base = event.skipped ? LOG_SKIP : event.completed ? LOG_FULL_PLAY : LOG_PART_PLAY;
  return base * 0.5 ** (age / LOG_HALF_LIFE_DAYS);
}

/** Scores every song and artist in the log; plays older than `LOG_SEED_DAYS` are left out. */
export function listeningSeedScores(
  events: readonly ListenEvent[],
  now = Date.now(),
): LogSeedScores {
  const songs = new Map<string, LogSeedSong>();
  const artists = new Map<string, number>();
  const from = now - LOG_SEED_DAYS * DAY_MS;
  for (const event of events) {
    if (!event.title || !event.artistName) continue;
    const at = Date.parse(event.at);
    if (!(at >= from)) continue;
    const weight = listenWeight(event, now);
    const key = songKey(event.title, event.artistName);
    const song = songs.get(key) ?? { title: event.title, artist: event.artistName, score: 0 };
    song.score += weight;
    songs.set(key, song);
    const who = artistKey(event.artistName);
    artists.set(who, (artists.get(who) ?? 0) + weight);
  }
  return { songs, artists };
}

/** A card skipped on the deck: a soft "not for me", kept a month. */
export interface DeckSkip {
  /** The catalogue song's id (`dz:track:1`). */
  id: string;
  artist: string;
  /** When (ms). */
  at: number;
}

/** How long a skipped card stays off the deck. */
export const DECK_SKIP_DAYS = 30;
/** Skips of one artist within `DECK_SKIP_DAYS` that send the artist's cards to the back. */
export const DECK_ARTIST_SKIPS = 2;
/** At most this many skips are kept, the newest. */
export const DECK_SKIPS_MAX = 500;

/** The skips still in force, newest last, at most `DECK_SKIPS_MAX`. */
export function pruneDeckSkips(skips: readonly DeckSkip[], now = Date.now()): DeckSkip[] {
  const from = now - DECK_SKIP_DAYS * DAY_MS;
  return skips
    .filter((s) => s.at >= from && s.at <= now + DAY_MS)
    .sort((a, b) => a.at - b.at)
    .slice(-DECK_SKIPS_MAX);
}

/** One more skip; a card skipped again replaces its older skip. */
export function addDeckSkip(
  skips: readonly DeckSkip[],
  song: { id: string; artist: string },
  now = Date.now(),
): DeckSkip[] {
  return pruneDeckSkips(
    [...skips.filter((s) => s.id !== song.id), { id: song.id, artist: song.artist, at: now }],
    now,
  );
}

/**
 * The deck's cards, in the page's order: songs with a sample only, each once, none skipped in the
 * last `DECK_SKIP_DAYS`. The cards of an artist skipped `DECK_ARTIST_SKIPS` times lately go to the
 * back, in their order.
 */
export function deckSongs<T extends { id: string; artist: string; preview?: string | undefined }>(
  songs: readonly T[],
  skips: readonly DeckSkip[],
  now = Date.now(),
): T[] {
  const live = pruneDeckSkips(skips, now);
  const skipped = new Set(live.map((s) => s.id));
  const perArtist = new Map<string, number>();
  for (const s of live) {
    const who = artistKey(s.artist);
    perArtist.set(who, (perArtist.get(who) ?? 0) + 1);
  }
  const seen = new Set<string>();
  const front: T[] = [];
  const back: T[] = [];
  for (const song of songs) {
    if (!song.preview || seen.has(song.id) || skipped.has(song.id)) continue;
    seen.add(song.id);
    ((perArtist.get(artistKey(song.artist)) ?? 0) >= DECK_ARTIST_SKIPS ? back : front).push(song);
  }
  return [...front, ...back];
}
