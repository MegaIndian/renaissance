/**
 * Loudness leveling (F30): the volume factor that brings a song to the ReplayGain 2.0 reference
 * level (-18 LUFS). The ReplayGain tags in the file win; when they are missing, Jellyfin's own
 * `NormalizationGain` for the song or its album stands in. Album mode keeps an album's own quiet and
 * loud songs apart, so it applies only while an album plays in its order; anywhere else each song is
 * levelled on its own.
 *
 * The factor scales volume; it never replaces the listener's volume (the app multiplies the two).
 */
import { z } from 'zod';

import type { Track } from './models';
import type { QueueState } from './queue';

export const LevelingMode = z.enum(['off', 'track', 'album']);
export type LevelingMode = z.infer<typeof LevelingMode>;

/** The preamp range offered in Settings, in dB. */
export const PREAMP_MIN = -15;
export const PREAMP_MAX = 15;

export interface LevelingSettings {
  mode: LevelingMode;
  /** Added to every gain, in dB. */
  preampDb: number;
  /** Hold the factor at or under 1 / peak, so the loudest sample stays under full scale. */
  preventClipping: boolean;
}

/** What is known about one song's loudness. Gains are in dB, peaks are linear (1 is full scale). */
export interface Loudness {
  trackGain?: number | undefined;
  trackPeak?: number | undefined;
  albumGain?: number | undefined;
  albumPeak?: number | undefined;
  /** Jellyfin's `NormalizationGain` for the song. */
  serverTrackGain?: number | undefined;
  /** Jellyfin's `NormalizationGain` for the song's album. */
  serverAlbumGain?: number | undefined;
}

export type GainSource = 'tagTrack' | 'tagAlbum' | 'serverTrack' | 'serverAlbum' | 'none';

export interface Leveling {
  /** Multiply the listener's volume by this. */
  factor: number;
  /** The gain applied before any clipping or player limit, in dB (preamp included). */
  gainDb: number;
  source: GainSource;
  /** True when the peak or `maxFactor` held the factor below what the gain asked for. */
  limited: boolean;
}

export interface LevelingOptions {
  /** Play the album's gain (album mode, an album playing in order). */
  albumContext: boolean;
  /**
   * The largest factor the player can apply. A volume control only turns down, so the default is 1;
   * a player with a gain stage (Web Audio) can pass a larger number.
   */
  maxFactor?: number;
}

const NONE: Leveling = { factor: 1, gainDb: 0, source: 'none', limited: false };

const usable = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value);

export function dbToFactor(db: number): number {
  return 10 ** (db / 20);
}

/** Clamp a preamp to the offered range; anything not a number becomes 0. */
export function clampPreamp(db: number): number {
  if (!Number.isFinite(db)) return 0;
  return Math.min(PREAMP_MAX, Math.max(PREAMP_MIN, Math.round(db)));
}

/**
 * The volume factor for one song. Off gives 1. A song with nothing known gives 1 and no preamp, so a
 * missing tag never makes a song louder or quieter than the file itself.
 */
export function levelingFor(
  loudness: Loudness,
  settings: LevelingSettings,
  options: LevelingOptions,
): Leveling {
  if (settings.mode === 'off') return NONE;
  const album = settings.mode === 'album' && options.albumContext;
  const candidates: { gain: number | undefined; peak?: number | undefined; source: GainSource }[] =
    album
      ? [
          { gain: loudness.albumGain, peak: loudness.albumPeak, source: 'tagAlbum' },
          { gain: loudness.serverAlbumGain, source: 'serverAlbum' },
          { gain: loudness.trackGain, peak: loudness.trackPeak, source: 'tagTrack' },
          { gain: loudness.serverTrackGain, source: 'serverTrack' },
        ]
      : [
          { gain: loudness.trackGain, peak: loudness.trackPeak, source: 'tagTrack' },
          { gain: loudness.serverTrackGain, source: 'serverTrack' },
          { gain: loudness.albumGain, peak: loudness.albumPeak, source: 'tagAlbum' },
          { gain: loudness.serverAlbumGain, source: 'serverAlbum' },
        ];
  const chosen = candidates.find((c) => usable(c.gain));
  if (!chosen || !usable(chosen.gain)) return NONE;
  const gainDb = chosen.gain + clampPreamp(settings.preampDb);
  const wanted = dbToFactor(gainDb);
  let factor = wanted;
  // Tags give the peak; Jellyfin's gain has none, so its songs are only held by the player's limit.
  const peak = chosen.peak ?? (album ? loudness.albumPeak : loudness.trackPeak);
  if (settings.preventClipping && usable(peak) && peak > 0) factor = Math.min(factor, 1 / peak);
  factor = Math.min(factor, options.maxFactor ?? 1);
  factor = Math.max(0, factor);
  return { factor, gainDb, source: chosen.source, limited: factor < wanted - 1e-9 };
}

/**
 * True when the song at `index` plays as part of its album in the album's order: a neighbour in the
 * play order is from the same album and sits on the right side of it (by disc, then track number).
 * Plain shuffle never counts; album-aware shuffle keeps each album in order, so it does.
 */
export function playingAlbumInOrder(queue: QueueState, index = queue.index): boolean {
  if (queue.shuffle && !queue.albumAware) return false;
  const current = queue.items[index];
  if (!current?.albumId) return false;
  const position = (t: Track) =>
    t.trackNumber === undefined ? undefined : (t.discNumber ?? 1) * 10_000 + t.trackNumber;
  const inOrder = (a: Track | undefined, b: Track | undefined): boolean => {
    if (!a || !b || a.albumId !== b.albumId) return false;
    const pa = position(a);
    const pb = position(b);
    return pa === undefined || pb === undefined || pa < pb;
  };
  return inOrder(queue.items[index - 1], current) || inOrder(current, queue.items[index + 1]);
}

/** Leveling settings from the app's settings record. */
export function levelingSettingsFrom(settings: {
  leveling: LevelingMode;
  levelingPreamp: number;
  levelingPreventClipping: boolean;
}): LevelingSettings {
  return {
    mode: settings.leveling,
    preampDb: settings.levelingPreamp,
    preventClipping: settings.levelingPreventClipping,
  };
}
