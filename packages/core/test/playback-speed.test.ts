import { describe, expect, it } from 'vitest';

import { toTrack } from '../src/adapters/jellyfin';
import {
  clampSpeed,
  contentKindOf,
  defaultSpeedMemory,
  formatSpeed,
  rememberSpeed,
  SPEED_PRESETS,
  speedControlShown,
  speedFor,
  stepSpeed,
  wallSeconds,
} from '../src/playback-speed';
import { track } from './fixtures';

describe('talk detection (F29)', () => {
  it.each([
    ['Podcast'],
    ['Podcasts'],
    ['Audiobook'],
    ['Audiobooks'],
    ['Audio Book'],
    ['Spoken Word'],
    ['spoken-word'],
    ['Comedy'],
    ['Stand-Up Comedy'],
    ['Talk Radio'],
    ['Lectures'],
  ])('%s is talk', (genre) => {
    expect(contentKindOf(track('1', { genres: ['Rock', genre] }))).toBe('talk');
  });

  it.each([[[]], [['Rock']], [['Comedy Rock']], [['Jazz', 'Speed Metal']]])(
    '%j is music',
    (genres) => {
      expect(contentKindOf(track('1', { genres }))).toBe('music');
    },
  );

  it('an audiobook item, or a books or podcast library, is talk whatever its genres', () => {
    expect(contentKindOf(track('1', { itemType: 'AudioBook' }))).toBe('talk');
    expect(contentKindOf(track('1'), 'books')).toBe('talk');
    expect(contentKindOf(track('1'), 'podcasts')).toBe('talk');
    expect(contentKindOf(track('1'), 'music')).toBe('music');
  });

  it('the Jellyfin adapter keeps a non-song item type and leaves songs without one', () => {
    expect(toTrack({ Id: 'b1', Type: 'AudioBook', Name: 'Chapter 1' }).itemType).toBe('AudioBook');
    expect(toTrack({ Id: 's1', Type: 'Audio', Name: 'Song' })).not.toHaveProperty('itemType');
  });
});

describe('speed steps', () => {
  it('clamps to 0.5× to 2× on the 0.05 grid', () => {
    expect(clampSpeed(0.1)).toBe(0.5);
    expect(clampSpeed(3)).toBe(2);
    expect(clampSpeed(1.234)).toBe(1.25);
    expect(clampSpeed(Number.NaN)).toBe(1);
    expect(stepSpeed(1, 1)).toBe(1.05);
    expect(stepSpeed(1.05, -1)).toBe(1);
    expect(stepSpeed(2, 1)).toBe(2);
    expect(stepSpeed(0.5, -1)).toBe(0.5);
    expect(SPEED_PRESETS).toEqual([0.75, 1, 1.25, 1.5, 2]);
  });

  it('writes speeds without trailing zeros', () => {
    expect(SPEED_PRESETS.map(formatSpeed)).toEqual(['0.75×', '1×', '1.25×', '1.5×', '2×']);
  });

  it('turns content seconds into wall seconds for timers', () => {
    expect(wallSeconds(90, 1.5)).toBe(60);
    expect(wallSeconds(60, 0.5)).toBe(120);
    expect(wallSeconds(-5, 1)).toBe(0);
  });
});

describe('speed memory', () => {
  it('starts talk at the last talk speed and music at 1×', () => {
    const memory = rememberSpeed(defaultSpeedMemory, 'talk', 1.5);
    expect(memory).toEqual({ talkSpeed: 1.5, musicSpeed: null });
    expect(speedFor('talk', memory)).toBe(1.5);
    expect(speedFor('music', memory)).toBe(1);
  });

  it('a music speed is not remembered unless pinned; a pin moves with later changes', () => {
    expect(rememberSpeed(defaultSpeedMemory, 'music', 1.5)).toBe(defaultSpeedMemory);
    const pinned = rememberSpeed(defaultSpeedMemory, 'music', 1.1, true);
    expect(speedFor('music', pinned)).toBe(1.1);
    expect(speedFor('talk', pinned)).toBe(1);
    const moved = rememberSpeed(pinned, 'music', 1.2);
    expect(moved.musicSpeed).toBe(1.2);
    expect(rememberSpeed(moved, 'music', 1.2, false).musicSpeed).toBeNull();
  });

  it('a talk change never touches the music pin', () => {
    const pinned = { talkSpeed: 1, musicSpeed: 0.9 };
    expect(rememberSpeed(pinned, 'talk', 1.75)).toEqual({ talkSpeed: 1.75, musicSpeed: 0.9 });
  });
});

describe('where the control shows', () => {
  it('always in advanced mode; in simple mode on talk or off 1× only', () => {
    expect(speedControlShown('advanced', 'music', 1)).toBe(true);
    expect(speedControlShown('simple', 'music', 1)).toBe(false);
    expect(speedControlShown('simple', 'talk', 1)).toBe(true);
    expect(speedControlShown('simple', 'music', 1.25)).toBe(true);
    expect(speedControlShown('advanced', null, 1)).toBe(false);
  });
});
