import { describe, expect, it } from 'vitest';

import {
  clampPreamp,
  dbToFactor,
  levelingFor,
  levelingSettingsFrom,
  playingAlbumInOrder,
} from '../src/loudness';
import type { LevelingSettings, Loudness } from '../src/loudness';
import * as Q from '../src/queue';
import { defaultSettings } from '../src/settings';
import { track } from './fixtures';

const levels = (mode: LevelingSettings['mode'], extra: Partial<LevelingSettings> = {}) => ({
  mode,
  preampDb: 0,
  preventClipping: true,
  ...extra,
});
const tagged: Loudness = { trackGain: -6, trackPeak: 0.9, albumGain: -8, albumPeak: 0.95 };
const near = (a: number, b: number) => expect(a).toBeCloseTo(b, 6);

describe('leveling gain', () => {
  it('is 1 when off, whatever the tags say', () => {
    expect(levelingFor(tagged, levels('off'), { albumContext: true })).toEqual({
      factor: 1,
      gainDb: 0,
      source: 'none',
      limited: false,
    });
  });

  it('uses the track gain in track mode and the album gain in album mode with an album in order', () => {
    const t = levelingFor(tagged, levels('track'), { albumContext: true });
    expect(t.source).toBe('tagTrack');
    near(t.factor, dbToFactor(-6));
    const a = levelingFor(tagged, levels('album'), { albumContext: true });
    expect(a.source).toBe('tagAlbum');
    near(a.factor, dbToFactor(-8));
  });

  it('falls back to the track gain in album mode when the album is not playing in order', () => {
    const a = levelingFor(tagged, levels('album'), { albumContext: false });
    expect(a.source).toBe('tagTrack');
    expect(a.gainDb).toBe(-6);
  });

  it('adds the preamp and lets clipping prevention hold the factor at 1 / peak', () => {
    const loud: Loudness = { trackGain: 3, trackPeak: 1.25 };
    const held = levelingFor(loud, levels('track', { preampDb: 2 }), {
      albumContext: false,
      maxFactor: 10,
    });
    expect(held.gainDb).toBe(5);
    near(held.factor, 0.8);
    expect(held.limited).toBe(true);
    const free = levelingFor(loud, levels('track', { preampDb: 2, preventClipping: false }), {
      albumContext: false,
      maxFactor: 10,
    });
    near(free.factor, dbToFactor(5));
    expect(free.limited).toBe(false);
  });

  it('never goes above the player limit, 1 by default, since a volume control only turns down', () => {
    const quiet = levelingFor({ trackGain: 4 }, levels('track'), { albumContext: false });
    expect(quiet.factor).toBe(1);
    expect(quiet.limited).toBe(true);
    near(
      levelingFor({ trackGain: 4 }, levels('track'), { albumContext: false, maxFactor: 4 }).factor,
      dbToFactor(4),
    );
  });

  it("falls back to Jellyfin's NormalizationGain when the tags are missing", () => {
    const server: Loudness = { serverTrackGain: -7, serverAlbumGain: -9 };
    expect(levelingFor(server, levels('track'), { albumContext: true }).source).toBe('serverTrack');
    const album = levelingFor(server, levels('album'), { albumContext: true });
    expect(album.source).toBe('serverAlbum');
    near(album.factor, dbToFactor(-9));
    // In album mode any album gain, tag or server, comes before a track gain.
    expect(
      levelingFor({ trackGain: -3, serverAlbumGain: -9 }, levels('album'), { albumContext: true })
        .source,
    ).toBe('serverAlbum');
    expect(
      levelingFor({ serverAlbumGain: -9 }, levels('track'), { albumContext: false }).source,
    ).toBe('serverAlbum');
  });

  it('prefers tags over the server gain', () => {
    expect(
      levelingFor({ trackGain: -2, serverTrackGain: -9 }, levels('track'), { albumContext: false })
        .gainDb,
    ).toBe(-2);
  });

  it('leaves a song with nothing known at 1, preamp or not', () => {
    expect(levelingFor({}, levels('album', { preampDb: 6 }), { albumContext: true }).factor).toBe(
      1,
    );
    expect(
      levelingFor({ trackGain: Number.NaN }, levels('track'), { albumContext: false }).source,
    ).toBe('none');
  });

  it('clamps the preamp to the offered range in whole dB', () => {
    expect(clampPreamp(40)).toBe(15);
    expect(clampPreamp(-40)).toBe(-15);
    expect(clampPreamp(2.4)).toBe(2);
    expect(clampPreamp(Number.NaN)).toBe(0);
  });

  it('reads its settings from the app settings record', () => {
    expect(levelingSettingsFrom(defaultSettings)).toEqual({
      mode: 'off',
      preampDb: 0,
      preventClipping: true,
    });
  });
});

describe('album in order', () => {
  const album = [1, 2, 3].map((n) => track(`a${n}`, { albumId: 'A', trackNumber: n }));
  const other = track('x', { albumId: 'X', trackNumber: 1 });

  it('is true while an album plays in track order, at its first and last song too', () => {
    for (const start of [0, 1, 2]) {
      expect(playingAlbumInOrder(Q.replace(Q.emptyQueue, album, start))).toBe(true);
    }
  });

  it('is false for a lone song, a mix of albums, or songs out of order', () => {
    expect(playingAlbumInOrder(Q.replace(Q.emptyQueue, [album[0]!, other], 0))).toBe(false);
    expect(playingAlbumInOrder(Q.replace(Q.emptyQueue, [album[2]!, album[0]!], 0))).toBe(false);
    expect(playingAlbumInOrder(Q.emptyQueue)).toBe(false);
    expect(playingAlbumInOrder(Q.replace(Q.emptyQueue, [track('n')], 0))).toBe(false);
  });

  it('is false under plain shuffle and true under album-aware shuffle', () => {
    const base = { ...Q.replace(Q.emptyQueue, album, 0) };
    expect(playingAlbumInOrder({ ...base, shuffle: true })).toBe(false);
    expect(playingAlbumInOrder({ ...base, shuffle: true, albumAware: true })).toBe(true);
  });

  it('looks at the song asked about, such as the next one being buffered', () => {
    const q = Q.replace(Q.emptyQueue, [other, ...album], 0);
    expect(playingAlbumInOrder(q)).toBe(false);
    expect(playingAlbumInOrder(q, 1)).toBe(true);
  });
});
