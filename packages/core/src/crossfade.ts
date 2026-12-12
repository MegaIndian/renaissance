/**
 * Crossfade (F32): when the end of one song overlaps the start of the next. The decision is here so
 * it is the same on every platform and tested once; the app does the fading itself.
 *
 * - Off (0 s) keeps the gapless hand-over.
 * - The last song in the queue just ends: there is nothing to fade into.
 * - With "Keep albums gapless" on, the next song on the same album in track order is never
 *   crossfaded, so live albums and DJ mixes stay seamless.
 * - A fade never takes more than half of either song, so a short interlude is not swallowed.
 * - A skip by hand never crossfades; it gets a short fade so the cut does not click.
 */
import type { Track } from './models';

export const CROSSFADE_MAX_SECONDS = 12;
/** The fade on a skip by hand (Next, Previous, a tap on another song), in milliseconds. */
export const SKIP_FADE_MS = 150;
/** Fades shorter than this are not worth the second player; the songs meet gaplessly instead. */
const MIN_FADE_SECONDS = 1;

export interface CrossfadeSettings {
  /** 0 is off; 1 to 12 seconds otherwise. */
  crossfadeSeconds: number;
  crossfadeKeepAlbums: boolean;
}

export type Transition =
  | { kind: 'crossfade'; seconds: number }
  /** The songs meet as they are: gapless when the player can. */
  | { kind: 'gapless'; reason: 'off' | 'album' | 'short' }
  /** No next song: this one ends. */
  | { kind: 'end' };

type AlbumPlace = Pick<Track, 'albumId' | 'trackNumber' | 'discNumber' | 'duration'>;

/**
 * Whether `next` is the song that follows `current` on the same album in track order: the next
 * number on the same disc, or the first song of the next disc. Without track numbers, two songs of
 * one album in a row count as the album playing in order.
 */
export function followsOnAlbum(current: AlbumPlace, next: AlbumPlace): boolean {
  if (!current.albumId || current.albumId !== next.albumId) return false;
  if (current.trackNumber === undefined || next.trackNumber === undefined) return true;
  const disc = current.discNumber ?? 1;
  const nextDisc = next.discNumber ?? 1;
  if (nextDisc === disc) return next.trackNumber === current.trackNumber + 1;
  return nextDisc === disc + 1 && next.trackNumber <= 1;
}

/** How the song playing now should hand over to `next` when it ends by itself. */
export function transitionBetween(
  current: AlbumPlace,
  next: AlbumPlace | null | undefined,
  settings: CrossfadeSettings,
): Transition {
  if (!next) return { kind: 'end' };
  const wanted = Math.min(
    Math.max(0, Math.round(settings.crossfadeSeconds)),
    CROSSFADE_MAX_SECONDS,
  );
  if (wanted === 0) return { kind: 'gapless', reason: 'off' };
  if (settings.crossfadeKeepAlbums && followsOnAlbum(current, next)) {
    return { kind: 'gapless', reason: 'album' };
  }
  const seconds = Math.min(wanted, current.duration / 2, next.duration / 2);
  if (seconds < MIN_FADE_SECONDS) return { kind: 'gapless', reason: 'short' };
  return { kind: 'crossfade', seconds };
}

/**
 * Equal-power gains for a crossfade `progress` of 0 to 1: the outgoing song falls as a cosine and
 * the incoming one rises as a sine, so the loudness holds steady through the middle.
 */
export function crossfadeGains(progress: number): { out: number; in: number } {
  const p = Math.min(1, Math.max(0, progress));
  return { out: Math.cos((p * Math.PI) / 2), in: Math.sin((p * Math.PI) / 2) };
}
