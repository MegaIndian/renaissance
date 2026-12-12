import { describe, expect, it } from 'vitest';

import {
  BECAUSE_WINDOW_DAYS,
  becauseWindow,
  buildBecauseRows,
  pickSeeds,
  playWeight,
  recentPlays,
  seedKey,
} from '../src/because-you-listened';
import type { BecauseSeed, SimilarItems } from '../src/because-you-listened';
import type { ListenEvent } from '../src/listening-log';
import type { Album, Artist } from '../src/models';

const NOW = new Date('2026-12-10T12:00:00.000Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

let n = 0;
function play(extra: Partial<ListenEvent> & { daysAgo?: number } = {}): ListenEvent {
  n += 1;
  const { daysAgo: age = 0, ...rest } = extra;
  const at = daysAgo(age);
  return {
    id: `l${n}`,
    serverId: 's',
    userId: 'u',
    trackId: `t${n}`,
    albumId: 'al1',
    artistIds: ['a1'],
    title: `Song ${n}`,
    artistName: 'Ana',
    albumTitle: 'First',
    trackDuration: 200,
    at,
    endedAt: at,
    listened: 200,
    position: 200,
    completed: true,
    skipped: false,
    endReason: 'ended',
    source: { kind: 'library' },
    device: 'Test',
    ...rest,
  };
}

const artist = (id: string, extra: Partial<Artist> = {}): Artist => ({
  id,
  name: `Artist ${id}`,
  isFavorite: false,
  playCount: 0,
  ...extra,
});
const album = (id: string): Album => ({
  id,
  title: `Album ${id}`,
  artistIds: ['x'],
  artistName: 'X',
  genres: [],
  isFavorite: false,
  playCount: 0,
});

describe('playWeight', () => {
  it('halves every half-life; partial plays count half; skips count against', () => {
    expect(playWeight(play(), NOW)).toBeCloseTo(1);
    expect(playWeight(play({ daysAgo: 7 }), NOW)).toBeCloseTo(0.5);
    expect(playWeight(play({ daysAgo: 14 }), NOW)).toBeCloseTo(0.25);
    expect(playWeight(play({ completed: false }), NOW)).toBeCloseTo(0.5);
    expect(playWeight(play({ skipped: true, completed: false }), NOW)).toBeCloseTo(-0.5);
    // A clock behind the log never gives more than a full play.
    expect(playWeight(play({ at: '2026-12-11T00:00:00.000Z' }), NOW)).toBeCloseTo(1);
  });

  it('the window is the last 30 days', () => {
    const w = becauseWindow(NOW);
    expect(w.to).toEqual(NOW);
    expect(NOW.getTime() - w.from.getTime()).toBe(BECAUSE_WINDOW_DAYS * 86_400_000);
  });
});

describe('pickSeeds', () => {
  it('ranks artists by recency-weighted plays, so three plays today beat four a month ago', () => {
    const events = [
      ...[1, 2, 3].map(() => play({ artistIds: ['a1'], artistName: 'Ana', albumId: undefined })),
      ...[1, 2, 3, 4].map(() =>
        play({ artistIds: ['a2'], artistName: 'Bo', albumId: undefined, daysAgo: 28 }),
      ),
    ];
    const seeds = pickSeeds(events, { now: NOW });
    expect(seeds.map((s) => [s.kind, s.id, s.plays])).toEqual([
      ['artist', 'a1', 3],
      ['artist', 'a2', 4],
    ]);
    expect(seeds[0]?.name).toBe('Ana');
  });

  it('a seed is the album when one album holds most of the artist, otherwise the artist', () => {
    const events = [
      play({ artistIds: ['a1'], albumId: 'al1', albumTitle: 'First' }),
      play({ artistIds: ['a1'], albumId: 'al1', albumTitle: 'First' }),
      play({ artistIds: ['a1'], albumId: 'al1', albumTitle: 'First' }),
      play({ artistIds: ['a1'], albumId: 'al2', albumTitle: 'Second' }),
      play({ artistIds: ['a2'], artistName: 'Bo', albumId: 'b1', albumTitle: 'One' }),
      play({ artistIds: ['a2'], artistName: 'Bo', albumId: 'b2', albumTitle: 'Two' }),
    ];
    const seeds = pickSeeds(events, { now: NOW });
    expect(seeds.map((s) => [s.kind, s.id, s.name])).toEqual([
      ['album', 'al1', 'First'],
      ['artist', 'a2', 'Bo'],
    ]);
    expect(seeds[0]).toMatchObject({ artistId: 'a1', artistName: 'Ana', plays: 3 });
  });

  it('a newest play logged without an album title keeps the album seed and its name', () => {
    const events = [
      play({ artistIds: ['a1'], albumId: 'al1', albumTitle: 'First', daysAgo: 2 }),
      play({ artistIds: ['a1'], albumId: 'al1', albumTitle: 'First', daysAgo: 1 }),
      play({ artistIds: ['a1'], albumId: 'al1', albumTitle: undefined }),
    ];
    expect(pickSeeds(events, { now: NOW }).map((s) => [s.kind, s.name])).toEqual([
      ['album', 'First'],
    ]);
  });

  it('one seed per artist, credited to the primary artist only', () => {
    const events = [play({ artistIds: ['a1', 'a2'], artistName: 'Ana, Bo', albumId: undefined })];
    expect(pickSeeds(events, { now: NOW }).map((s) => s.id)).toEqual(['a1']);
  });

  it('an artist mostly skipped is not a seed, nor one with skips only', () => {
    const events = [
      play({ artistIds: ['a1'] }),
      ...[1, 2, 3].map(() => play({ artistIds: ['a1'], skipped: true, completed: false })),
      play({ artistIds: ['a2'], skipped: true, completed: false }),
      play({ artistIds: ['a3'], albumId: undefined }),
    ];
    expect(pickSeeds(events, { now: NOW }).map((s) => s.id)).toEqual(['a3']);
  });

  it('ties go to the most recent, then the id; the limit cuts the list', () => {
    const events = [
      play({ artistIds: ['b'], albumId: undefined, at: '2026-12-10T11:00:00.000Z' }),
      play({ artistIds: ['a'], albumId: undefined, at: '2026-12-10T11:00:00.000Z' }),
      play({ artistIds: ['c'], albumId: undefined, at: '2026-12-10T11:30:00.000Z' }),
    ];
    // c is a little newer, so a little heavier; a and b tie and sort by id.
    expect(pickSeeds(events, { now: NOW }).map((s) => s.id)).toEqual(['c', 'a', 'b']);
    expect(pickSeeds(events, { now: NOW, limit: 2 }).map((s) => s.id)).toEqual(['c', 'a']);
  });

  it('takes the newest name for a renamed artist and skips events with no artist', () => {
    const events = [
      play({ artistIds: ['a1'], artistName: 'Old', daysAgo: 3, albumId: undefined }),
      play({ artistIds: ['a1'], artistName: 'New', daysAgo: 1, albumId: undefined }),
      play({ artistIds: [] }),
    ];
    expect(pickSeeds(events, { now: NOW }).map((s) => s.name)).toEqual(['New']);
  });

  it('a new play moves the rows: seeds follow the log as it grows', () => {
    const events = [play({ artistIds: ['a1'], albumId: undefined, daysAgo: 5 })];
    expect(pickSeeds(events, { now: NOW })[0]?.id).toBe('a1');
    events.push(play({ artistIds: ['a2'], albumId: undefined }));
    expect(pickSeeds(events, { now: NOW }).map((s) => s.id)).toEqual(['a2', 'a1']);
  });
});

describe('recentPlays', () => {
  it('collects tracks, albums and every artist played in the last 14 days, skips included', () => {
    const recent = recentPlays(
      [
        play({ trackId: 'x', albumId: 'alx', artistIds: ['ax', 'ay'], skipped: true }),
        play({ trackId: 'old', albumId: 'alold', artistIds: ['aold'], daysAgo: 20 }),
      ],
      NOW,
    );
    expect([...recent.trackIds]).toEqual(['x']);
    expect([...recent.albumIds]).toEqual(['alx']);
    expect([...recent.artistIds]).toEqual(['ax', 'ay']);
  });
});

describe('buildBecauseRows', () => {
  const seedA: BecauseSeed = {
    kind: 'artist',
    id: 'a1',
    artistId: 'a1',
    name: 'Ana',
    weight: 3,
    plays: 3,
    lastPlayed: daysAgo(0),
  };
  const seedB: BecauseSeed = { ...seedA, id: 'a2', artistId: 'a2', name: 'Bo', weight: 2 };
  const seedAlbum: BecauseSeed = {
    ...seedA,
    kind: 'album',
    id: 'al1',
    artistId: 'a3',
    name: 'First',
    weight: 1,
  };
  const none = {
    trackIds: new Set<string>(),
    albumIds: new Set<string>(),
    artistIds: new Set<string>(),
  };

  it('keeps the server order, leaves out the seeds, recent plays and what an earlier row shows', () => {
    const similar = new Map<string, SimilarItems>([
      [seedKey(seedA), { artists: ['s1', 's2', 'a2', 's3', 'played'].map((id) => artist(id)) }],
      [seedKey(seedB), { artists: ['s2', 's4', 's5', 's6'].map((id) => artist(id)) }],
      [seedKey(seedAlbum), { albums: ['b1', 'al1', 'b2', 'b3', 'recentAlbum'].map(album) }],
    ]);
    const recent = { ...none, artistIds: new Set(['played']), albumIds: new Set(['recentAlbum']) };
    const rows = buildBecauseRows([seedA, seedB, seedAlbum], similar, recent);
    expect(rows.map((r) => [r.seed.id, [...r.artists, ...r.albums].map((x) => x.id)])).toEqual([
      ['a1', ['s1', 's2', 's3']],
      ['a2', ['s4', 's5', 's6']],
      ['al1', ['b1', 'b2', 'b3']],
    ]);
  });

  it("never suggests the artist behind another row's seed, under any of its ids", () => {
    const similar = new Map<string, SimilarItems>([
      [
        seedKey(seedA),
        {
          artists: [
            artist('a3'),
            artist('k', { ids: ['k', 'a3'] }),
            ...['s1', 's2', 's3'].map((id) => artist(id)),
          ],
        },
      ],
      [seedKey(seedAlbum), { albums: ['b1', 'b2', 'b3'].map(album) }],
    ]);
    // a3 is the album seed's artist, played 20 days ago: outside the recent window, still left out.
    const rows = buildBecauseRows([seedA, seedAlbum], similar, none);
    expect(rows[0]?.artists.map((a) => a.id)).toEqual(['s1', 's2', 's3']);
  });

  it('an artist played under another of its ids still counts as played', () => {
    const similar = new Map<string, SimilarItems>([
      [
        seedKey(seedA),
        {
          artists: [
            artist('s1', { ids: ['s1', 'alias'] }),
            artist('s2'),
            artist('s3'),
            artist('s4'),
          ],
        },
      ],
    ]);
    const rows = buildBecauseRows([seedA], similar, { ...none, artistIds: new Set(['alias']) });
    expect(rows[0]?.artists.map((a) => a.id)).toEqual(['s2', 's3', 's4']);
  });

  it('drops a thin row and gives its items back to later rows; seeds still waiting are skipped', () => {
    const similar = new Map<string, SimilarItems>([
      [seedKey(seedA), { artists: [artist('s1')] }],
      [seedKey(seedAlbum), { albums: [] }],
    ]);
    similar.set(seedKey({ ...seedA, id: 'a9' }), {
      artists: ['s1', 's7', 's8'].map((id) => artist(id)),
    });
    const later = { ...seedA, id: 'a9', artistId: 'a9' };
    const rows = buildBecauseRows([seedA, seedB, seedAlbum, later], similar, none);
    expect(rows.map((r) => [r.seed.id, r.artists.map((a) => a.id)])).toEqual([
      ['a9', ['s1', 's7', 's8']],
    ]);
  });

  it('caps items per row and rows in all', () => {
    const many = Array.from({ length: 20 }, (_, i) => artist(`m${i}`));
    const similar = new Map<string, SimilarItems>([
      [seedKey(seedA), { artists: many }],
      [seedKey(seedB), { artists: many.map((a) => artist(`${a.id}b`)) }],
    ]);
    const rows = buildBecauseRows([seedA, seedB], similar, none, { perRow: 5, limit: 1 });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.artists).toHaveLength(5);
  });
});
