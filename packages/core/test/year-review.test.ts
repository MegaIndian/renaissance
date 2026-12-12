import { describe, expect, it } from 'vitest';

import type { ListenEvent } from '../src/listening-log';
import {
  dayIn,
  reviewYears,
  topSongIds,
  wallTime,
  yearReview,
  yearStart,
} from '../src/year-review';
import { track } from './fixtures';

let n = 0;
/** One play starting at `at` (ISO, UTC) and heard for `listened` seconds of wall time. */
function play(at: string, extra: Partial<ListenEvent> = {}): ListenEvent {
  n += 1;
  const listened = extra.listened ?? 180;
  return {
    id: `e${n}`,
    serverId: 's1',
    userId: 'u1',
    trackId: 't1',
    albumId: 'al1',
    artistIds: ['a1'],
    title: 'Track t1',
    artistName: 'Artist',
    albumTitle: 'Album',
    trackDuration: 180,
    at,
    endedAt: new Date(Date.parse(at) + listened * 1000).toISOString(),
    listened,
    position: listened,
    completed: true,
    skipped: false,
    endReason: 'ended',
    source: { kind: 'library' },
    device: 'Chrome',
    ...extra,
  };
}

describe('calendar in a time zone', () => {
  it('reads the wall clock and the day in the zone, not UTC', () => {
    const ms = Date.parse('2026-12-31T20:00:00Z');
    expect(dayIn(ms, 'UTC')).toBe('2026-12-31');
    expect(dayIn(ms, 'Asia/Kolkata')).toBe('2027-01-01');
    expect(dayIn(ms, 'America/New_York')).toBe('2026-12-31');
    expect(wallTime(ms, 'Asia/Kolkata')).toMatchObject({ year: 2027, hour: 1, minute: 30 });
  });

  it('finds the instant a year begins in the zone', () => {
    expect(new Date(yearStart(2026, 'UTC')).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(new Date(yearStart(2026, 'Asia/Kolkata')).toISOString()).toBe(
      '2025-12-31T18:30:00.000Z',
    );
    expect(new Date(yearStart(2026, 'America/New_York')).toISOString()).toBe(
      '2026-01-01T05:00:00.000Z',
    );
  });
});

describe('yearReview', () => {
  it('puts a play in the year of its local start, so the same play moves years with the zone', () => {
    const events = [play('2026-12-31T20:00:00Z')];
    expect(yearReview({ year: 2026, events, timeZone: 'UTC' }).log.plays).toBe(1);
    expect(yearReview({ year: 2026, events, timeZone: 'Asia/Kolkata' }).log.plays).toBe(0);
    expect(yearReview({ year: 2027, events, timeZone: 'Asia/Kolkata' }).log.plays).toBe(1);
  });

  it('places heard time from the start, not up to endedAt, which also counts pauses', () => {
    // Paused 31 December at 23:00 after a minute, stopped a day later: the minute is 2026's.
    const events = [
      play('2026-12-31T23:00:00Z', { listened: 60, endedAt: '2027-01-01T23:00:00.000Z' }),
    ];
    expect(yearReview({ year: 2026, events, timeZone: 'UTC' }).log.seconds).toBe(60);
    expect(yearReview({ year: 2027, events, timeZone: 'UTC' }).log.seconds).toBe(0);
  });

  it('splits the minutes of a play spanning midnight on 31 December; the play counts once, in its start year', () => {
    // 23:58 to 00:02 in UTC: two minutes in each year.
    const events = [play('2026-12-31T23:58:00Z', { listened: 240 })];
    const y2026 = yearReview({ year: 2026, events, timeZone: 'UTC' });
    const y2027 = yearReview({ year: 2027, events, timeZone: 'UTC' });
    expect(y2026.log).toEqual({ plays: 1, seconds: 120, skips: 0 });
    expect(y2027.log).toEqual({ plays: 0, seconds: 120, skips: 0 });
    expect(y2026.log.seconds + y2027.log.seconds).toBe(240);
    expect(y2026.days).toBe(1);
    expect(y2027.days).toBe(0);
    expect(y2027.firstSong).toBeNull();
    // The minutes still credit the song in the new year, without a play.
    expect(y2027.topTracks).toEqual([]);
  });

  it('does not count skips as listens: no play, no minutes, no day, no streak', () => {
    const events = [
      play('2026-03-01T10:00:00Z'),
      play('2026-03-02T10:00:00Z', { skipped: true, listened: 12, endReason: 'next' }),
      play('2026-03-03T10:00:00Z', { trackId: 't2', skipped: true, listened: 5 }),
    ];
    const review = yearReview({ year: 2026, events, timeZone: 'UTC' });
    expect(review.log).toEqual({ plays: 1, seconds: 180, skips: 2 });
    expect(review.days).toBe(1);
    expect(review.streak).toEqual({ days: 1, from: '2026-03-01', to: '2026-03-01' });
    expect(review.topTracks.map((t) => t.id)).toEqual(['t1']);
    expect(review.newToYou).toBe(1);
  });

  it('counts a partial play as one play with the seconds actually heard', () => {
    const events = [
      play('2026-05-01T10:00:00Z', { listened: 75, completed: false, endReason: 'next' }),
    ];
    const review = yearReview({ year: 2026, events, timeZone: 'UTC' });
    expect(review.log).toEqual({ plays: 1, seconds: 75, skips: 0 });
    expect(review.topTracks[0]).toMatchObject({ plays: 1, logPlays: 1, seconds: 75 });
  });

  it('ranks artists, albums and songs by plays, then minutes, and keeps five', () => {
    const events = [
      ...[1, 2, 3].map((d) => play(`2026-02-0${d}T10:00:00Z`)),
      ...[1, 2].map((d) =>
        play(`2026-02-0${d}T11:00:00Z`, {
          trackId: 't2',
          title: 'Two',
          artistIds: ['a2'],
          artistName: 'Second',
          albumId: 'al2',
          albumTitle: 'Other',
        }),
      ),
      ...['t3', 't4', 't5', 't6', 't7'].map((id) => play('2026-02-04T10:00:00Z', { trackId: id })),
    ];
    const review = yearReview({ year: 2026, events, timeZone: 'UTC' });
    expect(review.topTracks.map((t) => t.id)).toEqual(['t1', 't2', 't3', 't4', 't5']);
    expect(review.topArtists.map((a) => [a.id, a.plays])).toEqual([
      ['a1', 8],
      ['a2', 2],
    ]);
    expect(review.topAlbums.map((a) => [a.name, a.detail, a.plays])).toEqual([
      ['Album', 'Artist', 8],
      ['Other', 'Second', 2],
    ]);
  });

  it('names each credited artist from the library, and the genre and mood that played most', () => {
    const library = [
      track('t1', {
        artistIds: ['a1', 'a2'],
        artistName: 'One & Two',
        artistCredits: [
          { id: 'a1', name: 'One' },
          { id: 'a2', name: 'Two' },
        ],
        genres: ['Garba'],
        playCount: 2,
      }),
      track('t2', { genres: ['Ghazal'], playCount: 1 }),
    ];
    const events = [
      play('2026-01-05T10:00:00Z', { artistIds: ['a1', 'a2'] }),
      play('2026-01-06T10:00:00Z', { artistIds: ['a1', 'a2'] }),
      play('2026-01-06T11:00:00Z', { trackId: 't2' }),
    ];
    const review = yearReview({
      year: 2026,
      events,
      library,
      tags: { t2: { moods: ['sad'], energy: 0.2 } },
      timeZone: 'UTC',
    });
    expect(review.topArtists.map((a) => a.name)).toEqual(['One', 'Two']);
    expect(review.topGenre).toEqual({ name: 'Garba', plays: 2 });
    expect(review.topMood).toEqual({ name: 'sad', plays: 1 });
  });

  it('has no genre or mood when nothing played carries one', () => {
    const review = yearReview({ year: 2026, events: [play('2026-01-05T10:00:00Z')] });
    expect(review.topGenre).toBeNull();
    expect(review.topMood).toBeNull();
  });

  it('finds the busiest month by minutes, the longest streak and the first song, all in the zone', () => {
    const events = [
      // 31 Dec 2025 22:00 in New York is already 2026 in UTC, but still 2025 there.
      play('2026-01-01T03:00:00Z', { trackId: 'old' }),
      play('2026-01-02T15:00:00Z', { trackId: 'first', title: 'First' }),
      play('2026-01-03T15:00:00Z'),
      play('2026-01-04T15:00:00Z'),
      play('2026-03-10T15:00:00Z', { listened: 3000 }),
      play('2026-03-12T15:00:00Z'),
    ];
    const review = yearReview({ year: 2026, events, timeZone: 'America/New_York' });
    expect(review.log.plays).toBe(5);
    expect(review.firstSong).toMatchObject({ trackId: 'first', title: 'First' });
    expect(review.streak).toEqual({ days: 3, from: '2026-01-02', to: '2026-01-04' });
    expect(review.topMonth).toEqual({ month: 3, seconds: 3180 });
    expect(review.days).toBe(5);
  });

  it('runs a streak across months and the end of February', () => {
    const events = ['2028-02-28', '2028-02-29', '2028-03-01', '2028-03-02'].map((d) =>
      play(`${d}T12:00:00Z`),
    );
    expect(yearReview({ year: 2028, events, timeZone: 'UTC' }).streak).toEqual({
      days: 4,
      from: '2028-02-28',
      to: '2028-03-02',
    });
  });

  it('counts a song as new to you only when nothing before the year, log or Jellyfin, played it', () => {
    const library = [
      track('t1', { playCount: 1 }),
      track('t2', { playCount: 3, lastPlayed: '2026-06-01T10:00:00Z' }),
      track('t3', { playCount: 2 }),
    ];
    const events = [
      play('2025-11-01T10:00:00Z', { trackId: 't3' }),
      play('2026-06-01T10:00:00Z', { trackId: 't1' }),
      play('2026-06-01T10:00:00Z', { trackId: 't2' }),
      play('2026-06-02T10:00:00Z', { trackId: 't3' }),
      play('2026-06-03T10:00:00Z', { trackId: 't4' }),
    ];
    // t1: first heard in 2026. t2: Jellyfin has two plays the log lacks. t3: heard in 2025.
    // t4: not in the library any more, first heard in 2026.
    expect(yearReview({ year: 2026, events, library, timeZone: 'UTC' }).newToYou).toBe(2);
  });

  it('fills time before the log with Jellyfin plays, kept apart and at full length', () => {
    const library = [
      // 5 plays on the server, 1 of them in the log: 4 more, last played in 2026.
      track('t1', { playCount: 5, lastPlayed: '2026-04-01T10:00:00Z', duration: 200 }),
      // Every play is in the log: nothing more.
      track('t2', { playCount: 1, lastPlayed: '2026-12-02T10:00:00Z' }),
      // Last played in 2025: that year's estimate.
      track('t3', { playCount: 2, lastPlayed: '2025-08-01T10:00:00Z' }),
      // Never played, or no date: never counted.
      track('t4', { playCount: 0 }),
      track('t5', { playCount: 3 }),
    ];
    const events = [
      play('2026-12-01T10:00:00Z', { trackId: 't1', listened: 100 }),
      play('2026-12-02T10:00:00Z', { trackId: 't2' }),
    ];
    const review = yearReview({ year: 2026, events, library, timeZone: 'UTC' });
    expect(review.log).toEqual({ plays: 2, seconds: 280, skips: 0 });
    expect(review.server).toEqual({ plays: 4, seconds: 800 });
    expect(review.topTracks[0]).toMatchObject({
      id: 't1',
      plays: 5,
      logPlays: 1,
      serverPlays: 4,
      seconds: 900,
    });
    expect(review.partial).toBe(true);
    expect(review.logStart).toBe('2026-12-01T10:00:00Z');
    // Calendar facts are the log's alone.
    expect(review.days).toBe(2);
    expect(review.topMonth?.month).toBe(12);

    const past = yearReview({ year: 2025, events, library, timeZone: 'UTC' });
    expect(past.log.plays).toBe(0);
    expect(past.server).toEqual({ plays: 2, seconds: 360 });
    expect(past.topTracks.map((t) => [t.id, t.serverPlays])).toEqual([['t3', 2]]);
    expect(past.firstSong).toBeNull();
    expect(past.streak).toBeNull();
  });

  it('leaves out Jellyfin plays it cannot date: the last play on the server is one the log has', () => {
    // 100 plays elsewhere in 2023, then one here in 2026, which moved the server's last play.
    const library = [track('t1', { playCount: 101, lastPlayed: '2026-06-01T10:03:00Z' })];
    const events = [play('2026-06-01T10:00:00Z')];
    const review = yearReview({ year: 2026, events, library, timeZone: 'UTC' });
    expect(review.server).toEqual({ plays: 0, seconds: 0 });
    expect(review.topTracks[0]).toMatchObject({ plays: 1, serverPlays: 0 });
    expect(reviewYears(events, library, { timeZone: 'UTC', now: new Date('2026-12-01') })).toEqual([
      2026,
    ]);
    // Not new to you either: Jellyfin knows plays the log does not.
    expect(review.newToYou).toBe(0);
  });

  it('names every artist of a song without credits from the library, never the whole line twice', () => {
    const events = [
      play('2026-01-05T10:00:00Z', {
        trackId: 'gone',
        artistIds: ['a', 'b', 'c'],
        artistName: 'A & B & C',
      }),
    ];
    const artists = [
      { id: 'a', name: 'A', ids: ['a', 'a2'], isFavorite: false, playCount: 0 },
      { id: 'b2', name: 'B', ids: ['b2', 'b'], isFavorite: false, playCount: 0 },
    ];
    const review = yearReview({ year: 2026, events, artists, timeZone: 'UTC' });
    expect(review.topArtists.map((a) => [a.id, a.name])).toEqual([
      ['a', 'A'],
      ['b', 'B'],
    ]);
    const single = yearReview({ year: 2026, events: [play('2026-01-05T10:00:00Z')] });
    expect(single.topArtists.map((a) => a.name)).toEqual(['Artist']);
  });

  it('is not partial when the log began before the year', () => {
    const events = [play('2025-12-01T10:00:00Z'), play('2026-02-01T10:00:00Z')];
    expect(yearReview({ year: 2026, events, timeZone: 'UTC' }).partial).toBe(false);
    expect(yearReview({ year: 2026, events: [], timeZone: 'UTC' }).partial).toBe(true);
  });
});

describe('reviewYears', () => {
  it('lists years with log plays or Jellyfin-only plays, newest first, and always this year', () => {
    const events = [
      play('2024-03-01T10:00:00Z'),
      play('2023-03-01T10:00:00Z', { skipped: true, listened: 3 }),
    ];
    const library = [
      track('t1', { playCount: 1, lastPlayed: '2024-03-01T10:00:00Z' }),
      track('t2', { playCount: 4, lastPlayed: '2022-06-01T10:00:00Z' }),
    ];
    expect(
      reviewYears(events, library, { timeZone: 'UTC', now: new Date('2026-12-12T00:00:00Z') }),
    ).toEqual([2026, 2024, 2022]);
  });
});

describe('topSongIds', () => {
  it('gives the ranked songs the library still has, up to the limit', () => {
    const events = [
      play('2026-01-01T10:00:00Z', { trackId: 'gone' }),
      play('2026-01-01T11:00:00Z', { trackId: 'gone' }),
      play('2026-01-01T12:00:00Z', { trackId: 'b', listened: 200 }),
      play('2026-01-02T12:00:00Z', { trackId: 'c' }),
    ];
    const has = (id: string) => id !== 'gone';
    expect(topSongIds({ year: 2026, events, timeZone: 'UTC' }, 25, has)).toEqual(['b', 'c']);
    expect(topSongIds({ year: 2026, events, timeZone: 'UTC' }, 1, has)).toEqual(['b']);
  });
});
