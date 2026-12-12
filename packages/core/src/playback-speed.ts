/**
 * Playback speed for talk content (F29). Framework-free, so web and mobile share it: what counts as
 * talk (podcasts, audiobooks, spoken word, comedy), the speed steps, and the memory rules. A speed
 * chosen on talk is remembered and carries to the next talk item; music always starts at 1× unless
 * the user pins a speed for music. Positions stay content time at every speed (ADR 0032): the media
 * element's `currentTime` is the place in the file, so the ticks sent to Jellyfin never need scaling.
 */
import { z } from 'zod';

import type { Track } from './models';

export const SPEED_MIN = 0.5;
export const SPEED_MAX = 2;
/** One arrow key press on the speed slider. */
export const SPEED_STEP = 0.05;
export const SPEED_PRESETS = [0.75, 1, 1.25, 1.5, 2] as const;

/** A speed on the 0.05 grid between 0.5× and 2×; anything that is not a number is 1×. */
export function clampSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1;
  const stepped = Math.round(speed / SPEED_STEP) * SPEED_STEP;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, Number(stepped.toFixed(2))));
}

/** One step up or down, kept on the grid and inside the range. */
export function stepSpeed(speed: number, direction: 1 | -1): number {
  return clampSpeed(clampSpeed(speed) + direction * SPEED_STEP);
}

/** `1.25×`, `1.5×`, `1×`: no trailing zeros, the figure in Latin digits in every language. */
export function formatSpeed(speed: number): string {
  return `${String(clampSpeed(speed))}×`;
}

export type ContentKind = 'talk' | 'music';

/**
 * Genres that mark an item as talk, compared without case, spaces, hyphens or a plural `s`, so
 * "Spoken Word", "spoken-word" and "Podcasts" all match. Exact names only: "Comedy Rock" is music.
 * A song tagged plain "Comedy" (a parody album) counts as talk and shares the talk speed (ADR 0032).
 */
const TALK_GENRES = new Set([
  'podcast',
  'audiobook',
  'audiobooks',
  'spokenword',
  'comedy',
  'standup',
  'standupcomedy',
  'talk',
  'talkradio',
  'lecture',
  'speech',
  'audiodrama',
  'radiodrama',
  'audioplay',
]);

/** Jellyfin item types that are talk whatever their genre. */
const TALK_ITEM_TYPES = new Set(['audiobook', 'podcast', 'podcastepisode']);

/** Library (collection) types that hold talk: Jellyfin's `books` holds audiobooks. */
const TALK_LIBRARY_TYPES = new Set(['books', 'audiobooks', 'podcasts']);

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isTalkGenre(genre: string): boolean {
  const name = normalize(genre);
  return TALK_GENRES.has(name) || (name.endsWith('s') && TALK_GENRES.has(name.slice(0, -1)));
}

/**
 * Talk or music, for an item in the queue. Talk when the server's item type is an audiobook or
 * podcast, when the caller passes a books or podcast library type (Jellyfin's `CollectionType`), or
 * when any of its genres is a talk genre. The web app passes no library type: it syncs music
 * libraries only, so there genres and item type decide.
 */
export function contentKindOf(
  track: Pick<Track, 'genres'> & { itemType?: string | undefined },
  libraryType?: string,
): ContentKind {
  if (track.itemType && TALK_ITEM_TYPES.has(normalize(track.itemType))) return 'talk';
  if (libraryType && TALK_LIBRARY_TYPES.has(normalize(libraryType))) return 'talk';
  return track.genres.some(isTalkGenre) ? 'talk' : 'music';
}

export const Speed = z.number().min(SPEED_MIN).max(SPEED_MAX);

/** What is remembered between items and visits; kept in Settings, so both apps store it. */
export interface SpeedMemory {
  /** The last speed chosen on talk; every talk item starts at it. */
  talkSpeed: number;
  /** A speed the user pinned for music; `null` (the default) starts every song at 1×. */
  musicSpeed: number | null;
}

export const defaultSpeedMemory: SpeedMemory = { talkSpeed: 1, musicSpeed: null };

/** The speed an item of this kind starts at. */
export function speedFor(kind: ContentKind, memory: SpeedMemory): number {
  return clampSpeed(kind === 'talk' ? memory.talkSpeed : (memory.musicSpeed ?? 1));
}

/**
 * The memory after the user set `speed` on an item of `kind`. Talk always remembers. Music
 * remembers only while pinned: `pin: true` pins this speed, `pin: false` unpins (songs start at 1×
 * again), and a change with no `pin` moves a pin that is already there and otherwise lasts for
 * the current song only.
 */
export function rememberSpeed(
  memory: SpeedMemory,
  kind: ContentKind,
  speed: number,
  pin?: boolean,
): SpeedMemory {
  const clamped = clampSpeed(speed);
  if (kind === 'talk') return { ...memory, talkSpeed: clamped };
  if (pin === true) return { ...memory, musicSpeed: clamped };
  if (pin === false) return { ...memory, musicSpeed: null };
  return memory.musicSpeed === null ? memory : { ...memory, musicSpeed: clamped };
}

/**
 * Wall-clock seconds until `contentSeconds` of the item have played at `speed`: how long a timer tied
 * to the content (the end of this song, a number of content minutes) runs at that speed (ADR 0032).
 */
export function wallSeconds(contentSeconds: number, speed: number): number {
  return Math.max(0, contentSeconds) / clampSpeed(speed);
}

/**
 * Whether the speed control is offered: always in advanced mode; in simple mode only on talk, or
 * when the item is already off 1× (a pin set in advanced mode), so the way back to 1× is never hidden.
 */
export function speedControlShown(
  mode: 'simple' | 'advanced',
  kind: ContentKind | null,
  rate: number,
): boolean {
  if (kind === null) return false;
  return mode === 'advanced' || kind === 'talk' || clampSpeed(rate) !== 1;
}
