import { describe, expect, it } from 'vitest';

import type { Album, Track } from '../src/models';
import {
  NEW_WEEKS,
  entryTracks,
  newByWeek,
  newThisWeek,
  startOfWeek,
  weekStartDay,
} from '../src/new-by-week';

/** Local wall-clock time as an ISO string, so the tests mean the same in every time zone. */
function at(y: number, m: number, d: number, h = 12): string {
  return new Date(y, m - 1, d, h).toISOString();
}

function album(id: string, dateAdded: string | undefined, extra: Partial<Album> = {}): Album {
  return {
    id,
    title: `Album ${id}`,
    artistIds: ['a1'],
    artistName: 'Kevin MacLeod',
    genres: [],
    isFavorite: false,
    playCount: 0,
    ...(dateAdded ? { dateAdded } : {}),
    ...extra,
  };
}

function track(id: string, dateAdded: string | undefined, extra: Partial<Track> = {}): Track {
  return {
    id,
    title: `Track ${id}`,
    artistIds: ['a1'],
    artistName: 'Kevin MacLeod',
    duration: 120,
    genres: [],
    isFavorite: false,
    playCount: 0,
    ...(dateAdded ? { dateAdded } : {}),
    ...extra,
  };
}

const ymd = (d: Date) => [d.getFullYear(), d.getMonth() + 1, d.getDate()];

describe('weekStartDay', () => {
  it('is Sunday in a United States locale and Monday everywhere else', () => {
    expect(weekStartDay('en-US')).toBe(0);
    expect(weekStartDay('es-US')).toBe(0);
    expect(weekStartDay('en-GB')).toBe(1);
    expect(weekStartDay('en-IN')).toBe(1);
    expect(weekStartDay('gu-IN')).toBe(1);
    expect(weekStartDay('en')).toBe(1);
    expect(weekStartDay('gu')).toBe(1);
    expect(weekStartDay(undefined)).toBe(1);
    expect(weekStartDay('')).toBe(1);
    expect(weekStartDay('not a locale!')).toBe(1);
  });
});

describe('startOfWeek', () => {
  it('goes back to Monday, or Sunday, at local midnight', () => {
    // Thursday 10 December 2026.
    const thu = new Date(2026, 11, 10, 15, 30);
    expect(ymd(startOfWeek(thu, 1))).toEqual([2026, 12, 7]);
    expect(ymd(startOfWeek(thu, 0))).toEqual([2026, 12, 6]);
    expect(startOfWeek(thu, 1).getHours()).toBe(0);
    expect(startOfWeek(thu, 1).getMinutes()).toBe(0);
  });

  it('keeps the first day itself, and a Sunday belongs to the week before in a Monday locale', () => {
    expect(ymd(startOfWeek(new Date(2026, 11, 7, 0, 0), 1))).toEqual([2026, 12, 7]);
    expect(ymd(startOfWeek(new Date(2026, 11, 6, 23, 59), 1))).toEqual([2026, 11, 30]);
    expect(ymd(startOfWeek(new Date(2026, 11, 6, 0, 1), 0))).toEqual([2026, 12, 6]);
  });

  it('crosses a month boundary', () => {
    // Wednesday 2 December 2026: the week began in November.
    expect(ymd(startOfWeek(new Date(2026, 11, 2), 1))).toEqual([2026, 11, 30]);
    expect(ymd(startOfWeek(new Date(2026, 11, 2), 0))).toEqual([2026, 11, 29]);
    // Sunday 1 March 2026, after a 28-day February.
    expect(ymd(startOfWeek(new Date(2026, 2, 1), 1))).toEqual([2026, 2, 23]);
    expect(ymd(startOfWeek(new Date(2026, 2, 1), 0))).toEqual([2026, 3, 1]);
  });

  it('crosses a year boundary', () => {
    // Friday 1 January 2027: Monday 28 December 2026, Sunday 27 December 2026.
    expect(ymd(startOfWeek(new Date(2027, 0, 1), 1))).toEqual([2026, 12, 28]);
    expect(ymd(startOfWeek(new Date(2027, 0, 1), 0))).toEqual([2026, 12, 27]);
    // Monday 4 January 2027 starts a week of its own; in a Sunday locale it began on the 3rd.
    expect(ymd(startOfWeek(new Date(2027, 0, 4), 1))).toEqual([2027, 1, 4]);
    expect(ymd(startOfWeek(new Date(2027, 0, 4), 0))).toEqual([2027, 1, 3]);
  });
});

describe('newByWeek', () => {
  const now = new Date(2026, 11, 10, 20); // Thursday 10 December 2026, evening.

  it('groups albums by week, newest week first and newest album first within it', () => {
    const groups = newByWeek(
      {
        albums: [
          album('mon', at(2026, 12, 7, 9)),
          album('wed', at(2026, 12, 9)),
          album('last', at(2026, 12, 2)),
          album('nov24', at(2026, 11, 25)),
          album('nov16', at(2026, 11, 16, 1)),
        ],
        tracks: [],
      },
      { now, weekStart: 1 },
    );
    expect(groups.map((g) => [g.label, ymd(g.start)])).toEqual([
      ['thisWeek', [2026, 12, 7]],
      ['lastWeek', [2026, 11, 30]],
      ['earlier', [2026, 11, 23]],
      ['earlier', [2026, 11, 16]],
    ]);
    expect(groups[0]!.entries.map((e) => e.id)).toEqual(['wed', 'mon']);
    expect(newThisWeek(groups).map((e) => e.id)).toEqual(['wed', 'mon']);
  });

  it('puts a Sunday addition in this week for a Sunday locale and last week for a Monday one', () => {
    const library = { albums: [album('sun', at(2026, 12, 6))], tracks: [] };
    expect(newByWeek(library, { now, weekStart: 0 })[0]!.label).toBe('thisWeek');
    expect(newByWeek(library, { now, weekStart: 1 })[0]!.label).toBe('lastWeek');
  });

  it('keeps a week whole across the new year', () => {
    const groups = newByWeek(
      {
        albums: [
          album('dec29', at(2026, 12, 29)),
          album('jan2', at(2027, 1, 2)),
          album('dec27', at(2026, 12, 27)),
        ],
        tracks: [],
      },
      { now: new Date(2027, 0, 2, 10), weekStart: 1 },
    );
    expect(groups.map((g) => [g.label, ymd(g.start), g.entries.map((e) => e.id)])).toEqual([
      ['thisWeek', [2026, 12, 28], ['jan2', 'dec29']],
      ['lastWeek', [2026, 12, 21], ['dec27']],
    ]);
    const sunday = newByWeek(
      { albums: [album('dec27', at(2026, 12, 27))], tracks: [] },
      { now: new Date(2027, 0, 2, 10), weekStart: 0 },
    );
    expect(sunday[0]!.label).toBe('thisWeek');
    expect(ymd(sunday[0]!.start)).toEqual([2026, 12, 27]);
  });

  it('looks back eight weeks, this week included, and nothing further', () => {
    expect(NEW_WEEKS).toBe(8);
    // The oldest week counted starts on Monday 19 October 2026.
    const groups = newByWeek(
      {
        albums: [album('in', at(2026, 10, 19, 0)), album('out', at(2026, 10, 18, 23))],
        tracks: [],
      },
      { now, weekStart: 1 },
    );
    expect(groups).toHaveLength(1);
    expect(ymd(groups[0]!.start)).toEqual([2026, 10, 19]);
    expect(groups[0]!.entries.map((e) => e.id)).toEqual(['in']);
    expect(newByWeek({ albums: [album('out', at(2026, 10, 18))], tracks: [] }, { now })).toEqual(
      [],
    );
  });

  it('is empty for an empty library, undated items or unreadable dates', () => {
    expect(newByWeek({ albums: [], tracks: [] }, { now })).toEqual([]);
    expect(
      newByWeek(
        {
          albums: [album('a', undefined), album('b', 'not a date')],
          tracks: [track('t', undefined)],
        },
        { now },
      ),
    ).toEqual([]);
    expect(newThisWeek([])).toEqual([]);
  });

  it('counts an item stamped up to a day after now as this week, and leaves out a bad clock', () => {
    const groups = newByWeek(
      {
        albums: [
          album('ahead', new Date(now.getTime() + 6 * 3_600_000).toISOString()),
          album('bad', at(2099, 1, 1)),
        ],
        tracks: [track('bad-song', at(2099, 1, 1))],
      },
      { now, weekStart: 1 },
    );
    expect(groups.map((g) => [g.label, g.entries.map((e) => e.id)])).toEqual([
      ['thisWeek', ['ahead']],
    ]);
  });

  it('gives no this-week entries when the newest group is an older week, and survives a bad week count', () => {
    const groups = newByWeek({ albums: [album('last', at(2026, 12, 2))], tracks: [] }, { now });
    expect(groups[0]!.label).toBe('lastWeek');
    expect(newThisWeek(groups)).toEqual([]);
    const one = newByWeek(
      { albums: [album('wed', at(2026, 12, 9)), album('last', at(2026, 12, 2))], tracks: [] },
      { now, weeks: Number.NaN },
    );
    expect(one.map((g) => g.entries.map((e) => e.id))).toEqual([['wed']]);
  });

  it('says how many songs, from the album or from the cached songs, and marks a one-song album a single', () => {
    const groups = newByWeek(
      {
        albums: [
          album('lp', at(2026, 12, 8), { trackCount: 12 }),
          album('one', at(2026, 12, 8)),
          album('two', at(2026, 12, 8)),
        ],
        tracks: [
          track('o1', at(2026, 12, 8), { albumId: 'one' }),
          track('w1', at(2026, 12, 8), { albumId: 'two' }),
          track('w2', at(2026, 12, 8), { albumId: 'two' }),
        ],
      },
      { now },
    );
    const byId = Object.fromEntries(
      groups[0]!.entries.map((e) => [e.id, e.kind === 'album' ? [e.trackCount, e.single] : null]),
    );
    expect(byId).toEqual({ lp: [12, false], one: [1, true], two: [2, false] });
  });

  it('shows a song added alone as a single, and gathers songs of an album the cache lacks', () => {
    const groups = newByWeek(
      {
        albums: [album('known', at(2026, 9, 1))],
        tracks: [
          track('alone', at(2026, 12, 9)),
          track('m1', at(2026, 12, 8), {
            albumId: 'missing',
            albumTitle: 'Missing',
            albumArtistName: 'Various',
            year: 2026,
            imageId: 'img',
            trackNumber: 2,
          }),
          track('m2', at(2026, 12, 9, 8), { albumId: 'missing', trackNumber: 1 }),
          track('lone', at(2026, 12, 1), { albumId: 'gone' }),
          track('stale', at(2026, 9, 1)),
        ],
      },
      { now },
    );
    expect(groups.map((g) => g.label)).toEqual(['thisWeek', 'lastWeek']);
    const [alone, missing] = groups[0]!.entries;
    expect(alone).toMatchObject({ kind: 'track', id: 'alone' });
    expect(missing).toMatchObject({
      kind: 'album',
      id: 'missing',
      trackCount: 2,
      single: false,
      album: {
        title: 'Missing',
        artistName: 'Various',
        year: 2026,
        imageId: 'img',
      },
    });
    expect(groups[0]!.entries).toHaveLength(2);
    expect(groups[1]!.entries).toEqual([
      expect.objectContaining({ kind: 'track', id: 'lone', dateAdded: at(2026, 12, 1) }),
    ]);
  });

  it('brings back an older album when songs are added to it, in the week of the newest song', () => {
    const groups = newByWeek(
      {
        albums: [album('old', at(2026, 9, 1), { trackCount: 4 }), album('undated', undefined)],
        tracks: [
          track('o1', at(2026, 9, 1), { albumId: 'old' }),
          track('o2', at(2026, 12, 1), { albumId: 'old' }),
          track('o3', at(2026, 12, 2), { albumId: 'old' }),
          track('u1', at(2026, 12, 9), { albumId: 'undated' }),
        ],
      },
      { now, weekStart: 1 },
    );
    expect(groups.map((g) => [g.label, g.entries.map((e) => e.id)])).toEqual([
      ['thisWeek', ['undated']],
      ['lastWeek', ['old']],
    ]);
    expect(groups[1]!.entries[0]).toMatchObject({ trackCount: 4, dateAdded: at(2026, 12, 2) });
    // An album added inside the window keeps its own date when its songs are older.
    const [own] = newByWeek(
      {
        albums: [album('new', at(2026, 12, 8))],
        tracks: [track('n1', at(2026, 12, 1), { albumId: 'new' })],
      },
      { now, weekStart: 1 },
    );
    expect(own!.entries[0]).toMatchObject({ id: 'new', dateAdded: at(2026, 12, 8), single: true });
  });

  it('counts every cached song of an album the cache lacks, since play sends them all', () => {
    const [group] = newByWeek(
      {
        albums: [],
        tracks: [
          track('y0', at(2026, 6, 1), { albumId: 'y' }),
          track('y1', at(2026, 12, 8), { albumId: 'y' }),
          track('y2', at(2026, 12, 9), { albumId: 'y' }),
        ],
      },
      { now },
    );
    expect(group!.entries[0]).toMatchObject({ kind: 'album', id: 'y', trackCount: 3 });
  });

  it('lists the songs behind an entry in disc and track order', () => {
    const tracks = [
      track('b', undefined, { albumId: 'x', discNumber: 2, trackNumber: 1 }),
      track('a2', undefined, { albumId: 'x', trackNumber: 2 }),
      track('a1', undefined, { albumId: 'x', trackNumber: 1 }),
      track('other', undefined, { albumId: 'y' }),
      track('zz', undefined, { albumId: 'x', title: 'Z untracked' }),
      track('aa', undefined, { albumId: 'x', title: 'A untracked' }),
    ];
    const [group] = newByWeek(
      { albums: [album('x', at(2026, 12, 8))], tracks },
      { now, weekStart: 1 },
    );
    expect(entryTracks(group!.entries[0]!, tracks).map((x) => x.id)).toEqual([
      'aa',
      'zz',
      'a1',
      'a2',
      'b',
    ]);
    const single = track('s', at(2026, 12, 8));
    const [loose] = newByWeek({ albums: [], tracks: [single] }, { now });
    expect(entryTracks(loose!.entries[0]!, tracks)).toEqual([single]);
  });

  it('defaults to now, a Monday week and eight weeks', () => {
    // Stamped as the test runs: always this week, whatever minute of the week that is.
    const recent = new Date().toISOString();
    const groups = newByWeek({ albums: [album('now', recent)], tracks: [] });
    expect(groups[0]!.label).toBe('thisWeek');
  });
});
