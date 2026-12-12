import { describe, expect, it } from 'vitest';

import type { ListenEvent } from '../src/listening-log';
import type { Album, Artist, Track } from '../src/models';
import {
  HEAVY_PLAYS,
  QUIET_DAYS,
  SNOOZE_DAYS,
  activeSnoozes,
  rediscover,
  rediscoverMix,
  snooze,
  snoozeKey,
  unsnooze,
} from '../src/rediscover';

const NOW = new Date('2026-12-12T12:00:00.000Z');
const daysAgo = (d: number): string => new Date(NOW.getTime() - d * 86_400_000).toISOString();

function track(id: string, extra: Partial<Track> = {}): Track {
  return {
    id,
    title: `Song ${id}`,
    artistIds: ['ar1'],
    artistName: 'Artist One',
    duration: 200,
    genres: [],
    isFavorite: false,
    playCount: 0,
    ...extra,
  };
}

function album(id: string, extra: Partial<Album> = {}): Album {
  return {
    id,
    title: `Album ${id}`,
    artistIds: ['ar1'],
    artistName: 'Artist One',
    genres: [],
    isFavorite: false,
    playCount: 0,
    ...extra,
  };
}

function artist(id: string, extra: Partial<Artist> = {}): Artist {
  return { id, name: `Artist ${id}`, isFavorite: false, playCount: 0, ...extra };
}

let n = 0;
function listen(trackId: string, at: string, extra: Partial<ListenEvent> = {}): ListenEvent {
  n += 1;
  return {
    id: `e${n}`,
    serverId: 's',
    userId: 'u',
    trackId,
    artistIds: ['ar1'],
    title: trackId,
    artistName: 'Artist One',
    trackDuration: 200,
    at,
    endedAt: at,
    listened: 200,
    position: 200,
    completed: true,
    skipped: false,
    endReason: 'ended',
    source: { kind: 'library' },
    device: 'test',
    ...extra,
  };
}

const empty = { tracks: [], albums: [], artists: [] };

describe('rediscover: songs', () => {
  it('picks a song played a lot and quiet for about a year, from the server counts alone', () => {
    const result = rediscover(
      {
        ...empty,
        tracks: [
          track('old', { playCount: 9, lastPlayed: daysAgo(400) }),
          track('recent', { playCount: 30, lastPlayed: daysAgo(20) }),
          track('few', { playCount: HEAVY_PLAYS.track - 1, lastPlayed: daysAgo(500) }),
          track('never', { playCount: 0 }),
        ],
      },
      [],
      { now: NOW },
    );
    expect(result.tracks.map((p) => p.item.id)).toEqual(['old']);
    expect(result.tracks[0]).toMatchObject({ kind: 'track', plays: 9, favorite: false });
  });

  it('takes a favourite with few plays, and ranks favourites up', () => {
    const result = rediscover(
      {
        ...empty,
        tracks: [
          track('fav', { isFavorite: true, playCount: 1, lastPlayed: daysAgo(380) }),
          track('heavy', { playCount: 8, lastPlayed: daysAgo(380) }),
        ],
      },
      [],
      { now: NOW },
    );
    expect(result.tracks.map((p) => [p.item.id, p.score])).toEqual([
      ['fav', 11],
      ['heavy', 8],
    ]);
  });

  it('leaves out a favourite nobody ever played: there is no telling when it was loved', () => {
    const result = rediscover({ ...empty, tracks: [track('fav', { isFavorite: true })] }, [], {
      now: NOW,
    });
    expect(result.tracks).toEqual([]);
  });

  it('keeps a song out when the log has a recent play, even a skip, the server has not seen', () => {
    const tracks = [
      track('a', { playCount: 9, lastPlayed: daysAgo(400) }),
      track('b', { playCount: 9, lastPlayed: daysAgo(400) }),
    ];
    const events = [
      listen('a', daysAgo(3)),
      listen('b', daysAgo(10), { skipped: true, completed: false }),
    ];
    expect(rediscover({ ...empty, tracks }, events, { now: NOW }).tracks).toEqual([]);
  });

  it('keeps a song out when the server saw a recent play from another client', () => {
    const tracks = [track('a', { playCount: 9, lastPlayed: daysAgo(30) })];
    const events = [listen('a', daysAgo(500))];
    expect(rediscover({ ...empty, tracks }, events, { now: NOW }).tracks).toEqual([]);
  });

  it('counts the log when it knows more plays than the server, never the sum of both', () => {
    const tracks = [track('a', { playCount: 2, lastPlayed: daysAgo(420) })];
    const events = Array.from({ length: 6 }, (_, i) => listen('a', daysAgo(400 + i)));
    const [pick] = rediscover({ ...empty, tracks }, events, { now: NOW }).tracks;
    expect(pick?.plays).toBe(6);
    expect(pick?.lastPlayed).toBe(daysAgo(400));
  });

  it('reads a server date with an offset as the same instant', () => {
    const tracks = [track('a', { playCount: 9, lastPlayed: '2025-10-01T10:00:00+02:00' })];
    const [pick] = rediscover({ ...empty, tracks }, [], { now: NOW }).tracks;
    expect(pick?.lastPlayed).toBe('2025-10-01T08:00:00.000Z');
  });

  it('uses the quiet window given, about a year by default', () => {
    const tracks = [track('a', { playCount: 9, lastPlayed: daysAgo(QUIET_DAYS - 1) })];
    expect(rediscover({ ...empty, tracks }, [], { now: NOW }).tracks).toEqual([]);
    expect(rediscover({ ...empty, tracks }, [], { now: NOW, quietDays: 200 }).tracks).toHaveLength(
      1,
    );
  });

  it('orders by score, then the one that went quiet most recently, and honours the limit', () => {
    const tracks = [
      track('a', { playCount: 6, lastPlayed: daysAgo(700) }),
      track('b', { playCount: 6, lastPlayed: daysAgo(400) }),
      track('c', { playCount: 20, lastPlayed: daysAgo(900) }),
    ];
    const result = rediscover({ ...empty, tracks }, [], { now: NOW, limit: 2 });
    expect(result.tracks.map((p) => p.item.id)).toEqual(['c', 'b']);
  });

  it('says when the log starts', () => {
    const events = [listen('x', daysAgo(5)), listen('x', daysAgo(40))];
    expect(rediscover(empty, events, { now: NOW }).logSince).toBe(daysAgo(40));
    expect(rediscover(empty, [], { now: NOW }).logSince).toBeUndefined();
  });
});

describe('rediscover: albums and artists', () => {
  it('adds up an album from its songs, and a recent play of any song keeps it out', () => {
    const tracks = [
      track('1', { albumId: 'quiet', playCount: 7, lastPlayed: daysAgo(400) }),
      track('2', { albumId: 'quiet', playCount: 6, lastPlayed: daysAgo(450) }),
      track('3', { albumId: 'busy', playCount: 30, lastPlayed: daysAgo(400) }),
      track('4', { albumId: 'busy', playCount: 1, lastPlayed: daysAgo(2) }),
    ];
    const result = rediscover(
      { tracks, albums: [album('quiet'), album('busy')], artists: [] },
      [],
      { now: NOW },
    );
    expect(result.albums.map((p) => [p.item.id, p.plays, p.lastPlayed])).toEqual([
      ['quiet', 13, daysAgo(400)],
    ]);
  });

  it('takes a favourite album or artist with few plays, once it has been played', () => {
    const tracks = [
      track('1', { albumId: 'al', artistIds: ['ar'], playCount: 1, lastPlayed: daysAgo(500) }),
    ];
    const result = rediscover(
      {
        tracks,
        albums: [album('al', { isFavorite: true, artistIds: ['ar'] })],
        artists: [artist('ar', { isFavorite: true })],
      },
      [],
      { now: NOW },
    );
    expect(result.albums.map((p) => p.item.id)).toEqual(['al']);
    expect(result.artists.map((p) => p.item.id)).toEqual(['ar']);
  });

  it('credits an artist under a merged id or by name', () => {
    const tracks = [
      track('1', { artistIds: ['other-id'], playCount: 12, lastPlayed: daysAgo(400) }),
      track('2', {
        artistIds: ['unknown'],
        artistCredits: [{ id: 'unknown', name: 'the  band' }],
        playCount: 12,
        lastPlayed: daysAgo(420),
      }),
    ];
    const result = rediscover(
      {
        tracks,
        albums: [],
        artists: [artist('ar', { name: 'The Band', ids: ['ar', 'other-id'] })],
      },
      [],
      { now: NOW },
    );
    expect(result.artists.map((p) => [p.item.id, p.plays])).toEqual([['ar', 24]]);
  });

  it('credits a song with two ids for one artist once', () => {
    const tracks = [
      track('1', { artistIds: ['ar', 'ar2'], playCount: 25, lastPlayed: daysAgo(400) }),
    ];
    const result = rediscover(
      { tracks, albums: [], artists: [artist('ar', { ids: ['ar', 'ar2'] })] },
      [],
      { now: NOW },
    );
    expect(result.artists[0]?.plays).toBe(25);
  });

  it("uses an album's own server count when it runs ahead of its songs'", () => {
    const result = rediscover(
      {
        tracks: [track('1', { albumId: 'al', playCount: 1, lastPlayed: daysAgo(500) })],
        albums: [album('al', { playCount: 40, lastPlayed: daysAgo(400) })],
        artists: [],
      },
      [],
      { now: NOW },
    );
    expect(result.albums.map((p) => [p.item.id, p.plays, p.lastPlayed])).toEqual([
      ['al', 40, daysAgo(400)],
    ]);
  });

  it('leaves out an album or artist with no song in the library: there is nothing to play', () => {
    const result = rediscover(
      {
        tracks: [],
        albums: [album('al', { playCount: 40, lastPlayed: daysAgo(400) })],
        artists: [artist('ar', { isFavorite: true, playCount: 40, lastPlayed: daysAgo(400) })],
      },
      [],
      { now: NOW },
    );
    expect(result.albums).toEqual([]);
    expect(result.artists).toEqual([]);
  });

  it('reads an album date with an offset as the same instant', () => {
    const result = rediscover(
      {
        tracks: [track('1', { albumId: 'al', artistIds: ['x'], playCount: 1 })],
        albums: [album('al', { isFavorite: true, lastPlayed: '2025-01-01T05:00:00+09:00' })],
        artists: [],
      },
      [],
      { now: NOW },
    );
    expect(result.albums[0]?.lastPlayed).toBe('2024-12-31T20:00:00.000Z');
  });
});

describe('rediscover: Not now', () => {
  const tracks = [
    track('a', { playCount: 9, lastPlayed: daysAgo(400) }),
    track('b', { playCount: 8, lastPlayed: daysAgo(400) }),
  ];

  it('hides a snoozed item until its date and counts it', () => {
    const snoozes = snooze({}, 'track', 'a', NOW);
    const hidden = rediscover({ ...empty, tracks }, [], { now: NOW, snoozes });
    expect(hidden.tracks.map((p) => p.item.id)).toEqual(['b']);
    expect(hidden.hidden).toBe(1);
    const later = new Date(NOW.getTime() + (SNOOZE_DAYS + 1) * 86_400_000);
    const back = rediscover({ ...empty, tracks }, [], { now: later, snoozes, quietDays: 1 });
    expect(back.tracks.map((p) => p.item.id)).toEqual(['a', 'b']);
    expect(back.hidden).toBe(0);
  });

  it('keeps kinds apart, and unsnooze and activeSnoozes return new maps', () => {
    const one = snooze({}, 'album', 'x', NOW, 10);
    expect(Object.keys(one)).toEqual([snoozeKey('album', 'x')]);
    const two = snooze(one, 'track', 'x', NOW, -1);
    expect(Object.keys(activeSnoozes(two, NOW))).toEqual(['album:x']);
    expect(unsnooze(two, 'album', 'x')).toEqual({ 'track:x': two['track:x'] });
    expect(two['album:x']).toBeDefined();
    expect(activeSnoozes({ 'track:y': 'not a date' }, NOW)).toEqual({});
  });
});

describe('rediscoverMix', () => {
  it('takes songs, albums and artists in turn up to the limit', () => {
    const tracks = [
      track('t1', { playCount: 9, lastPlayed: daysAgo(400) }),
      track('t2', { playCount: 8, lastPlayed: daysAgo(400) }),
      track('t3', { albumId: 'al', artistIds: ['ar'], playCount: 30, lastPlayed: daysAgo(400) }),
    ];
    const result = rediscover({ tracks, albums: [album('al')], artists: [artist('ar')] }, [], {
      now: NOW,
    });
    // t3 is the best song, but its album is in the row, so the album stands for it.
    expect(rediscoverMix(result).map((p) => `${p.kind}:${p.item.id}`)).toEqual([
      'album:al',
      'artist:ar',
      'track:t1',
      'track:t2',
    ]);
    expect(rediscoverMix(result, 2)).toHaveLength(2);
  });

  it('is empty when nothing qualifies', () => {
    expect(rediscoverMix(rediscover(empty, [], { now: NOW }))).toEqual([]);
  });
});
