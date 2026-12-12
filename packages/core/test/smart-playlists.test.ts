import { describe, expect, it } from 'vitest';

import type { Track } from '../src/models';
import {
  SmartPlaylist,
  applySmartLimit,
  defaultRule,
  duplicateSmartPlaylist,
  emptySmartDefinition,
  evaluateSmartPlaylist,
  isCompleteRule,
  matchesRule,
  matchesSmart,
  parseSmartPlaylists,
  smartFields,
  smartPreset,
  smartSorts,
  sortSmart,
} from '../src/smart-playlists';
import type {
  SmartContext,
  SmartDefinition,
  SmartRule,
  smartPresetKeys,
} from '../src/smart-playlists';

function track(id: string, extra: Partial<Track> = {}): Track {
  return {
    id,
    title: `Song ${id}`,
    artistIds: ['a'],
    artistName: 'Artist',
    duration: 180,
    genres: [],
    isFavorite: false,
    playCount: 0,
    ...extra,
  };
}

const now = new Date('2026-12-12T12:00:00Z');
const ctx = { now };
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();

const library: Track[] = [
  track('t1', {
    title: 'Sneaky Snitch',
    artistName: 'Kevin MacLeod',
    albumTitle: 'Royalty Free',
    genres: ['Contemporary'],
    year: 2010,
    playCount: 12,
    lastPlayed: daysAgo(2),
    dateAdded: daysAgo(400),
    isFavorite: true,
    duration: 200,
  }),
  track('t2', {
    title: 'Carefree',
    artistName: 'Kevin MacLeod',
    albumTitle: 'Royalty Free',
    genres: ['Contemporary', 'Jazz'],
    year: 2014,
    playCount: 3,
    lastPlayed: daysAgo(200),
    dateAdded: daysAgo(10),
    duration: 120,
  }),
  track('t3', {
    title: 'Fluffing a Duck',
    artistName: 'Kevin MacLeod',
    genres: ['Orchestra'],
    year: 2008,
    isFavorite: true,
    dateAdded: daysAgo(5),
    duration: 90,
  }),
  track('t4', {
    title: 'Café Song',
    artistName: 'Ünïcode Band',
    artistCredits: [
      { id: 'x', name: 'Ünïcode Band' },
      { id: 'y', name: 'Guest Singer' },
    ],
    albumArtistName: 'Various Artists',
    genres: ['jazz'],
    playCount: 40,
    lastPlayed: daysAgo(20),
    dateAdded: daysAgo(60),
    duration: 300,
  }),
];

const ids = (tracks: readonly Track[]) => tracks.map((t) => t.id);
const only = (rule: SmartRule, c: SmartContext = ctx) =>
  ids(library.filter((t) => matchesRule(t, rule, c)));

describe('smart playlist rules', () => {
  it('genre is and is not, ignoring case and accents', () => {
    expect(only({ field: 'genre', op: 'is', value: 'Jazz' })).toEqual(['t2', 't4']);
    expect(only({ field: 'genre', op: 'is', value: ' contemporary ' })).toEqual(['t1', 't2']);
    expect(only({ field: 'genre', op: 'isNot', value: 'jazz' })).toEqual(['t1', 't3']);
    expect(only({ field: 'genre', op: 'is', value: '' })).toEqual([]);
  });

  it('year between, with either end open, skipping songs without a year', () => {
    expect(only({ field: 'year', op: 'between', from: 2009, to: 2014 })).toEqual(['t1', 't2']);
    expect(only({ field: 'year', op: 'between', from: 2010 })).toEqual(['t1', 't2']);
    expect(only({ field: 'year', op: 'between', to: 2010 })).toEqual(['t1', 't3']);
    expect(only({ field: 'year', op: 'between', from: 2010, to: 2010 })).toEqual(['t1']);
  });

  it('play count at least and at most', () => {
    expect(only({ field: 'playCount', op: 'atLeast', value: 3 })).toEqual(['t1', 't2', 't4']);
    expect(only({ field: 'playCount', op: 'atMost', value: 3 })).toEqual(['t2', 't3']);
    expect(only({ field: 'playCount', op: 'atMost', value: 0 })).toEqual(['t3']);
  });

  it('last played never, in and not in the last days, this year', () => {
    expect(only({ field: 'lastPlayed', op: 'never' })).toEqual(['t3']);
    expect(only({ field: 'lastPlayed', op: 'inLastDays', days: 30 })).toEqual(['t1', 't4']);
    expect(only({ field: 'lastPlayed', op: 'notInLastDays', days: 30 })).toEqual(['t2', 't3']);
    expect(only({ field: 'lastPlayed', op: 'thisYear' })).toEqual(['t1', 't2', 't4']);
    expect(
      only({ field: 'lastPlayed', op: 'thisYear' }, { now: new Date('2027-01-02T12:00:00Z') }),
    ).toEqual([]);
  });

  it('last played before and after a day; never-played songs are in neither', () => {
    // t1 two days ago (Dec 10), t4 Nov 22, t2 May 26.
    expect(only({ field: 'lastPlayed', op: 'after', date: '2026-11-30' })).toEqual(['t1']);
    expect(only({ field: 'lastPlayed', op: 'before', date: '2026-11-30' })).toEqual(['t2', 't4']);
    expect(only({ field: 'lastPlayed', op: 'before', date: '2000-01-01' })).toEqual([]);
  });

  it('"after" starts at the next local midnight, also across a clock change', () => {
    const at = (iso: Date) => track('x', { playCount: 1, lastPlayed: iso.toISOString() });
    const rule: SmartRule = { field: 'lastPlayed', op: 'after', date: '2026-11-01' };
    // Local times, whatever zone the test runs in.
    expect(matchesRule(at(new Date(2026, 10, 1, 23, 30)), rule, ctx)).toBe(false);
    expect(matchesRule(at(new Date(2026, 10, 2, 0, 0)), rule, ctx)).toBe(true);
    const before: SmartRule = { field: 'lastPlayed', op: 'before', date: '2026-03-08' };
    expect(matchesRule(at(new Date(2026, 2, 7, 23, 59)), before, ctx)).toBe(true);
    expect(matchesRule(at(new Date(2026, 2, 8, 0, 0)), before, ctx)).toBe(false);
  });

  it('a played song with a play count of zero (marked unplayed) counts as never played', () => {
    const unplayed = track('u', { playCount: 0, lastPlayed: daysAgo(1) });
    expect(matchesRule(unplayed, { field: 'lastPlayed', op: 'never' }, ctx)).toBe(true);
  });

  it('favourite yes and no', () => {
    expect(only({ field: 'favorite', value: true })).toEqual(['t1', 't3']);
    expect(only({ field: 'favorite', value: false })).toEqual(['t2', 't4']);
  });

  it('rating at least: nothing without a rating source, the source when given', () => {
    expect(only({ field: 'rating', op: 'atLeast', value: 1 })).toEqual([]);
    const ratingOf = (t: Track) => ({ t1: 9, t2: 6 })[t.id as 't1' | 't2'];
    expect(only({ field: 'rating', op: 'atLeast', value: 7 }, { now, ratingOf })).toEqual(['t1']);
    expect(only({ field: 'rating', op: 'atLeast', value: 6 }, { now, ratingOf })).toEqual([
      't1',
      't2',
    ]);
  });

  it('artist contains looks at the artist, the album artist and every credit', () => {
    expect(only({ field: 'artist', op: 'contains', value: 'macleod' })).toEqual(['t1', 't2', 't3']);
    expect(only({ field: 'artist', op: 'contains', value: 'unicode' })).toEqual(['t4']);
    expect(only({ field: 'artist', op: 'contains', value: 'guest' })).toEqual(['t4']);
    expect(only({ field: 'artist', op: 'contains', value: 'various' })).toEqual(['t4']);
    expect(only({ field: 'artist', op: 'notContains', value: 'kevin' })).toEqual(['t4']);
  });

  it('album and title contain, an empty value matching everything', () => {
    expect(only({ field: 'album', op: 'contains', value: 'royalty' })).toEqual(['t1', 't2']);
    expect(only({ field: 'album', op: 'notContains', value: 'royalty' })).toEqual(['t3', 't4']);
    expect(only({ field: 'title', op: 'contains', value: 'cafe' })).toEqual(['t4']);
    expect(only({ field: 'album', op: 'contains', value: '  ' })).toEqual(['t1', 't2', 't3', 't4']);
  });

  it('added in the last days, skipping songs without a date', () => {
    expect(only({ field: 'added', op: 'inLastDays', days: 30 })).toEqual(['t2', 't3']);
    expect(only({ field: 'added', op: 'inLastDays', days: 365 })).toEqual(['t2', 't3', 't4']);
    expect(matchesRule(track('x'), { field: 'added', op: 'inLastDays', days: 9999 }, ctx)).toBe(
      false,
    );
  });

  it('all needs every rule, any needs one, none lets every song in', () => {
    const rules: SmartRule[] = [
      { field: 'favorite', value: true },
      { field: 'genre', op: 'is', value: 'jazz' },
    ];
    const pick = (match: 'all' | 'any', r = rules) =>
      ids(library.filter((t) => matchesSmart(t, { match, rules: r }, ctx)));
    expect(pick('all')).toEqual([]);
    expect(pick('any')).toEqual(['t1', 't2', 't3', 't4']);
    expect(
      pick('all', [rules[0] as SmartRule, { field: 'year', op: 'between', from: 2009 }]),
    ).toEqual(['t1']);
    expect(pick('all', [])).toEqual(['t1', 't2', 't3', 't4']);
    expect(pick('any', [])).toEqual(['t1', 't2', 't3', 't4']);
  });
});

describe('smart playlist sorting', () => {
  it('most and least played', () => {
    expect(ids(sortSmart(library, 'mostPlayed'))).toEqual(['t4', 't1', 't2', 't3']);
    expect(ids(sortSmart(library, 'leastPlayed'))).toEqual(['t3', 't2', 't1', 't4']);
  });

  it('most played breaks a tie on the latest play', () => {
    const a = track('a', { playCount: 5, lastPlayed: daysAgo(10) });
    const b = track('b', { playCount: 5, lastPlayed: daysAgo(1) });
    expect(ids(sortSmart([a, b], 'mostPlayed'))).toEqual(['b', 'a']);
  });

  it('recently added and recently played, least recently played with never-played first', () => {
    expect(ids(sortSmart(library, 'recentlyAdded'))).toEqual(['t3', 't2', 't4', 't1']);
    expect(ids(sortSmart(library, 'recentlyPlayed'))).toEqual(['t1', 't4', 't2', 't3']);
    expect(ids(sortSmart(library, 'leastRecentlyPlayed'))).toEqual(['t3', 't2', 't4', 't1']);
  });

  it('newest and oldest put songs without a year last', () => {
    expect(ids(sortSmart(library, 'newest'))).toEqual(['t2', 't1', 't3', 't4']);
    expect(ids(sortSmart(library, 'oldest'))).toEqual(['t3', 't1', 't2', 't4']);
  });

  it('title and artist sort by name, artist then album then disc and track', () => {
    expect(ids(sortSmart(library, 'title'))).toEqual(['t4', 't2', 't3', 't1']);
    const album = [
      track('d2t1', { artistName: 'B', albumTitle: 'X', discNumber: 2, trackNumber: 1 }),
      track('d1t2', { artistName: 'B', albumTitle: 'X', discNumber: 1, trackNumber: 2 }),
      track('d1t1', { artistName: 'B', albumTitle: 'X', discNumber: 1, trackNumber: 1 }),
      track('other', { artistName: 'A', albumTitle: 'Z' }),
    ];
    expect(ids(sortSmart(album, 'artist'))).toEqual(['other', 'd1t1', 'd1t2', 'd2t1']);
  });

  it('random is the same for one seed whatever order the library arrived in, and changes with it', () => {
    const many = Array.from({ length: 30 }, (_, i) => track(`s${i}`));
    const one = ids(sortSmart(many, 'random', 7));
    expect(ids(sortSmart([...many].reverse(), 'random', 7))).toEqual(one);
    expect(ids(sortSmart(many, 'random', 8))).not.toEqual(one);
    expect([...one].sort()).toEqual(ids(many).sort());
  });

  it('every sort keeps every song and does not change the input', () => {
    const before = ids(library);
    for (const sort of smartSorts) {
      expect(sortSmart(library, sort, 3)).toHaveLength(library.length);
    }
    expect(ids(library)).toEqual(before);
  });
});

describe('smart playlist limits', () => {
  it('no limit keeps everything; songs cuts to a count', () => {
    expect(ids(applySmartLimit(library, undefined))).toEqual(ids(library));
    expect(ids(applySmartLimit(library, { by: 'songs', value: 2 }))).toEqual(['t1', 't2']);
    expect(ids(applySmartLimit(library, { by: 'songs', value: 99 }))).toHaveLength(4);
  });

  it('minutes keeps songs while they fit and skips one that would run over', () => {
    // 200 + 120 = 320 s; t3 (90) would make 410 > 360, skipped... t4 (300) also over.
    expect(ids(applySmartLimit(library, { by: 'minutes', value: 6 }))).toEqual(['t1', 't2']);
    // 7 min = 420 s: t1 + t2 + t3 = 410 fits, t4 does not.
    expect(ids(applySmartLimit(library, { by: 'minutes', value: 7 }))).toEqual(['t1', 't2', 't3']);
    // 5 min = 300 s: t1 (200) fits, t2 (120) would be 320 so skipped, t3 (90) fits at 290.
    expect(ids(applySmartLimit(library, { by: 'minutes', value: 5 }))).toEqual(['t1', 't3']);
    expect(ids(applySmartLimit(library, { by: 'minutes', value: 1 }))).toEqual([]);
  });
});

describe('evaluateSmartPlaylist', () => {
  const base: SmartDefinition = { ...emptySmartDefinition('x'), rules: [] };

  it('filters, sorts and limits in that order', () => {
    const result = evaluateSmartPlaylist(
      {
        ...base,
        rules: [{ field: 'playCount', op: 'atLeast', value: 1 }],
        sort: 'mostPlayed',
        limit: { by: 'songs', value: 2 },
      },
      library,
      ctx,
    );
    expect(ids(result)).toEqual(['t4', 't1']);
  });

  it('the presets pick what their names say', () => {
    const run = (key: (typeof smartPresetKeys)[number]) =>
      ids(evaluateSmartPlaylist({ ...smartPreset(key), name: key }, library, ctx));
    expect(run('mostPlayedThisYear')).toEqual(['t4', 't1', 't2']);
    expect(run('neverPlayed')).toEqual(['t3']);
    expect(run('recentFavorites')).toEqual(['t3']);
  });

  it('follows the library: a new play moves a song in or out live', () => {
    const def: SmartDefinition = { ...base, rules: [{ field: 'lastPlayed', op: 'never' }] };
    expect(ids(evaluateSmartPlaylist(def, library, ctx))).toEqual(['t3']);
    const played = library.map((t) =>
      t.id === 't3' ? { ...t, playCount: 1, lastPlayed: daysAgo(0) } : t,
    );
    expect(ids(evaluateSmartPlaylist(def, played, ctx))).toEqual([]);
  });

  it('an empty library gives an empty playlist', () => {
    expect(evaluateSmartPlaylist(base, [], ctx)).toEqual([]);
  });
});

describe('storage and editing helpers', () => {
  const saved: SmartPlaylist = {
    id: 'sp1',
    name: 'Mine',
    match: 'any',
    rules: [{ field: 'genre', op: 'is', value: 'Jazz' }],
    sort: 'title',
    limit: { by: 'minutes', value: 60 },
    seed: 4,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
  };

  it('parses a saved list, dropping broken entries and anything not a list', () => {
    expect(parseSmartPlaylists([saved, { id: 'bad' }, null, 3])).toEqual([saved]);
    expect(parseSmartPlaylists({ nope: true })).toEqual([]);
    expect(parseSmartPlaylists(undefined)).toEqual([]);
  });

  it('fills defaults for fields older saves did not have', () => {
    const { match: _m, sort: _s, seed: _seed, rules: _r, ...bare } = saved;
    const parsed = SmartPlaylist.parse(bare);
    expect(parsed).toMatchObject({ match: 'all', sort: 'random', seed: 1, rules: [] });
  });

  it('rejects a rule with a field it does not know', () => {
    expect(
      parseSmartPlaylists([{ ...saved, rules: [{ field: 'mood', op: 'is', value: 'x' }] }]),
    ).toEqual([]);
  });

  it('duplicates under a new id and name with new times, without sharing the rules', () => {
    const copy = duplicateSmartPlaylist(saved, 'sp2', 'Mine (copy)', now);
    expect(copy).toMatchObject({ id: 'sp2', name: 'Mine (copy)', sort: 'title', seed: 4 });
    expect(copy.createdAt).toBe(now.toISOString());
    expect(copy.rules).toEqual(saved.rules);
    expect(copy.rules).not.toBe(saved.rules);
  });

  it('gives every field a default rule that is valid', () => {
    for (const field of smartFields) {
      const rule = defaultRule(field, now, ['Jazz']);
      expect(rule.field).toBe(field);
      expect(SmartPlaylist.shape.rules.parse([rule])).toHaveLength(1);
    }
    expect(defaultRule('genre', now)).toEqual({ field: 'genre', op: 'is', value: '' });
    expect(defaultRule('year', now)).toEqual({
      field: 'year',
      op: 'between',
      from: 2016,
      to: 2026,
    });
  });

  it('says whether a rule is filled in', () => {
    expect(isCompleteRule({ field: 'genre', op: 'is', value: ' ' })).toBe(false);
    expect(isCompleteRule({ field: 'artist', op: 'contains', value: 'a' })).toBe(true);
    expect(isCompleteRule({ field: 'year', op: 'between' })).toBe(false);
    expect(isCompleteRule({ field: 'year', op: 'between', from: 2020, to: 2010 })).toBe(false);
    expect(isCompleteRule({ field: 'year', op: 'between', to: 2010 })).toBe(true);
    expect(isCompleteRule({ field: 'favorite', value: false })).toBe(true);
  });
});
