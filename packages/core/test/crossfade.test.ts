import { describe, expect, it } from 'vitest';

import {
  CROSSFADE_MAX_SECONDS,
  crossfadeGains,
  followsOnAlbum,
  transitionBetween,
} from '../src/crossfade';
import { defaultSettings, parseSettings } from '../src/settings';

const song = (over: Partial<Parameters<typeof followsOnAlbum>[0]> = {}) => ({
  duration: 240,
  ...over,
});
const on = { crossfadeSeconds: 6, crossfadeKeepAlbums: true };

describe('crossfade', () => {
  it('is off by default and keeps albums gapless once turned on', () => {
    expect(defaultSettings.crossfadeSeconds).toBe(0);
    expect(defaultSettings.crossfadeKeepAlbums).toBe(true);
    expect(parseSettings({ crossfadeSeconds: 13 }).crossfadeSeconds).toBe(0);
    expect(parseSettings({ crossfadeSeconds: 2.5 }).crossfadeSeconds).toBe(0);
    expect(parseSettings({ crossfadeSeconds: CROSSFADE_MAX_SECONDS }).crossfadeSeconds).toBe(12);
  });

  it('crossfades two songs from different albums for the chosen seconds', () => {
    expect(
      transitionBetween(song({ albumId: 'a', trackNumber: 3 }), song({ albumId: 'b' }), on),
    ).toEqual({ kind: 'crossfade', seconds: 6 });
  });

  it('stays gapless when crossfade is off', () => {
    expect(transitionBetween(song(), song(), { ...on, crossfadeSeconds: 0 })).toEqual({
      kind: 'gapless',
      reason: 'off',
    });
  });

  it('does nothing after the last song', () => {
    expect(transitionBetween(song(), null, on)).toEqual({ kind: 'end' });
    expect(transitionBetween(song(), undefined, on)).toEqual({ kind: 'end' });
  });

  it('keeps the next track of the same album gapless, across a disc change too', () => {
    const t3 = song({ albumId: 'a', trackNumber: 3, discNumber: 1 });
    expect(
      transitionBetween(t3, song({ albumId: 'a', trackNumber: 4, discNumber: 1 }), on),
    ).toEqual({ kind: 'gapless', reason: 'album' });
    const last = song({ albumId: 'a', trackNumber: 12, discNumber: 1 });
    expect(
      transitionBetween(last, song({ albumId: 'a', trackNumber: 1, discNumber: 2 }), on),
    ).toEqual({ kind: 'gapless', reason: 'album' });
  });

  it('crossfades within an album when the songs are out of order (shuffle)', () => {
    const t3 = song({ albumId: 'a', trackNumber: 3 });
    expect(transitionBetween(t3, song({ albumId: 'a', trackNumber: 7 }), on).kind).toBe(
      'crossfade',
    );
    expect(transitionBetween(t3, song({ albumId: 'a', trackNumber: 2 }), on).kind).toBe(
      'crossfade',
    );
    expect(
      transitionBetween(
        song({ albumId: 'a', trackNumber: 3, discNumber: 1 }),
        song({ albumId: 'a', trackNumber: 4, discNumber: 2 }),
        on,
      ).kind,
    ).toBe('crossfade');
  });

  it('treats two songs of one album without track numbers as the album in order', () => {
    expect(followsOnAlbum(song({ albumId: 'a' }), song({ albumId: 'a' }))).toBe(true);
    expect(followsOnAlbum(song(), song())).toBe(false);
  });

  it('crossfades within an album when Keep albums gapless is off', () => {
    const t3 = song({ albumId: 'a', trackNumber: 3 });
    expect(
      transitionBetween(t3, song({ albumId: 'a', trackNumber: 4 }), {
        ...on,
        crossfadeKeepAlbums: false,
      }),
    ).toEqual({ kind: 'crossfade', seconds: 6 });
  });

  it('never takes more than half of either song', () => {
    expect(transitionBetween(song({ duration: 8 }), song(), on)).toEqual({
      kind: 'crossfade',
      seconds: 4,
    });
    expect(transitionBetween(song(), song({ duration: 1 }), on)).toEqual({
      kind: 'gapless',
      reason: 'short',
    });
  });

  it('clamps a stored value outside 0 to 12 seconds', () => {
    expect(transitionBetween(song(), song(), { ...on, crossfadeSeconds: 40 })).toEqual({
      kind: 'crossfade',
      seconds: 12,
    });
    expect(transitionBetween(song(), song(), { ...on, crossfadeSeconds: -3 }).kind).toBe('gapless');
  });

  it('fades with equal power: full at the ends, about 0.71 each in the middle', () => {
    expect(crossfadeGains(0)).toEqual({ out: 1, in: 0 });
    const end = crossfadeGains(1);
    expect(end.out).toBeCloseTo(0);
    expect(end.in).toBe(1);
    const middle = crossfadeGains(0.5);
    expect(middle.out).toBeCloseTo(Math.SQRT1_2);
    expect(middle.in).toBeCloseTo(Math.SQRT1_2);
    expect(crossfadeGains(-1)).toEqual({ out: 1, in: 0 });
  });
});
