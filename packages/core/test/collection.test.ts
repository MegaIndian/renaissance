import { describe, expect, it, vi } from 'vitest';

import {
  createCollectionCache,
  createHubClient,
  mineOf,
  ownsAlbum,
  ownsTrack,
  plusAction,
  withArtistIds,
} from '../src/index';
import type { CollectionItem } from '../src/index';
import { album, artist, track } from './fixtures';

const entry = (item: string, extra: Partial<CollectionItem> = {}): CollectionItem => ({
  id: 1,
  profile: 'u-kevin',
  item,
  kind: 'track',
  title: 'Halo',
  artist: 'Beyoncé',
  addedBy: 'u-kevin',
  addedAt: '2026-12-10T00:00:00.000Z',
  source: 'add',
  ...extra,
});

describe('plusAction (F86: one "+" for every row)', () => {
  const index = new Set(['jf-halo', 'jf-sasha', 'jf-drake']);

  it('requests what the server does not have, whatever the collection', () => {
    expect(plusAction(undefined, index)).toBe('request');
    expect(plusAction(undefined, null)).toBe('request');
  });

  it('adds at once what the server has and this profile does not', () => {
    expect(plusAction('jf-crazy', index)).toBe('add');
    expect(plusAction('jf-crazy', index, ['jf-other-album', undefined])).toBe('add');
  });

  it('says mine for an item filed itself or through its album or artist', () => {
    expect(plusAction('jf-halo', index)).toBe('mine');
    expect(plusAction('jf-ego', index, ['jf-sasha'])).toBe('mine');
    expect(plusAction('jf-gods-plan', index, [undefined, 'jf-drake'])).toBe('mine');
  });

  it('offers no "+" on a library item while the collection is not known', () => {
    expect(plusAction('jf-halo', null)).toBe('unknown');
  });
});

describe('ownership and the Library\'s "Mine"', () => {
  const tracks = [
    track('jf-halo', { albumId: 'jf-sasha', artistIds: ['jf-beyonce'] }),
    track('jf-ego', { albumId: 'jf-sasha', artistIds: ['jf-beyonce'] }),
    track('jf-crazy', { albumId: 'jf-dangerously', artistIds: ['jf-beyonce'] }),
    track('jf-gods-plan', { albumId: 'jf-scorpion', artistIds: ['jf-drake'] }),
    track('jf-hotline', { albumId: 'jf-views', artistIds: ['jf-drake'] }),
    track('jf-tum-hi-ho', { albumId: 'jf-aashiqui', artistIds: ['jf-arijit'] }),
  ];
  const albums = [
    album('jf-sasha', { artistIds: ['jf-beyonce'] }),
    album('jf-dangerously', { artistIds: ['jf-beyonce'] }),
    album('jf-scorpion', { artistIds: ['jf-drake'] }),
    album('jf-views', { artistIds: ['jf-drake'] }),
    album('jf-aashiqui', { artistIds: ['jf-arijit'] }),
  ];
  const artists = [artist('jf-beyonce'), artist('jf-drake'), artist('jf-arijit')];

  it('owns a song through its album and an album through its artist', () => {
    const index = new Set(['jf-sasha', 'jf-drake']);
    expect(ownsTrack(index, tracks[0]!)).toBe(true);
    expect(ownsTrack(index, tracks[2]!)).toBe(false);
    expect(ownsTrack(index, tracks[4]!)).toBe(true);
    expect(ownsAlbum(index, albums[0]!)).toBe(true);
    expect(ownsAlbum(index, albums[1]!)).toBe(false);
    expect(ownsAlbum(index, albums[3]!)).toBe(true);
  });

  it('lists the songs held, the albums held or holding a held song, and their artists', () => {
    // Kevin asked for one Arijit song and added Sasha Fierce; nothing by Drake.
    const mine = mineOf(new Set(['jf-tum-hi-ho', 'jf-sasha']), { tracks, albums, artists });
    expect(mine.tracks.map((t) => t.id)).toEqual(['jf-halo', 'jf-ego', 'jf-tum-hi-ho']);
    expect(mine.albums.map((a) => a.id)).toEqual(['jf-sasha', 'jf-aashiqui']);
    expect(mine.artists.map((a) => a.id)).toEqual(['jf-beyonce', 'jf-arijit']);
    expect(mineOf(new Set(), { tracks, albums, artists })).toEqual({
      tracks: [],
      albums: [],
      artists: [],
    });
  });
});

describe('artists under several ids (F86, the demo server)', () => {
  // Jellyfin's AlbumArtists id is not the ArtistItems id a song carries; the snapshot merges both
  // into one artist listed under the album artist's id.
  const kevin = artist('jf-kevin-album', { ids: ['jf-kevin-album', 'jf-kevin-song'] });
  const tracks = [
    track('jf-carefree', { albumId: 'jf-royalty-free', artistIds: ['jf-kevin-song'] }),
    track('jf-halo', { albumId: 'jf-sasha', artistIds: ['jf-beyonce'] }),
  ];
  const albums = [
    album('jf-royalty-free', { artistIds: ['jf-kevin-song'] }),
    album('jf-sasha', { artistIds: ['jf-beyonce'] }),
  ];
  const artists = [kevin, artist('jf-beyonce')];

  it('lists the artist of a held song credited under its other id', () => {
    const mine = mineOf(new Set(['jf-carefree']), { tracks, albums, artists });
    expect(mine.artists.map((a) => a.id)).toEqual(['jf-kevin-album']);
  });

  it('holds the songs credited under any id of an artist filed under one', () => {
    const mine = mineOf(new Set(['jf-kevin-album']), { tracks, albums, artists });
    expect(mine.tracks.map((t) => t.id)).toEqual(['jf-carefree']);
    expect(mine.albums.map((a) => a.id)).toEqual(['jf-royalty-free']);
    expect(mine.artists.map((a) => a.id)).toEqual(['jf-kevin-album']);
    const held = withArtistIds(new Set(['jf-kevin-album']), artists);
    expect(ownsTrack(held, tracks[0]!)).toBe(true);
    expect(ownsTrack(held, tracks[1]!)).toBe(false);
  });

  it('leaves an index with no artist in it as it was', () => {
    const index = new Set(['jf-halo']);
    expect(withArtistIds(index, artists)).toBe(index);
  });
});

describe('the collection cache', () => {
  it('is unknown until loaded, then follows adds and removals', () => {
    const cache = createCollectionCache();
    const seen = vi.fn();
    cache.subscribe(seen);
    expect(cache.get()).toEqual({ items: null, index: null });
    // A removal before the list arrived changes nothing.
    cache.drop('jf-halo');
    expect(seen).not.toHaveBeenCalled();
    cache.load([entry('jf-halo')]);
    expect([...cache.get().index!]).toEqual(['jf-halo']);
    cache.put(entry('jf-sasha', { id: 2, kind: 'album' }));
    // Putting the same item again keeps one entry, newest first.
    cache.put(entry('jf-halo', { id: 3 }));
    expect(cache.get().items!.map((i) => [i.id, i.item])).toEqual([
      [3, 'jf-halo'],
      [2, 'jf-sasha'],
    ]);
    cache.drop('jf-halo');
    expect([...cache.get().index!]).toEqual(['jf-sasha']);
    cache.clear();
    expect(cache.get().index).toBeNull();
  });
});

describe('hub client: /collection', () => {
  it('reads, adds and removes with the token, and asks for the house only when told', async () => {
    const calls: [string, RequestInit][] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      const body = init.method === 'GET' ? [entry('jf-halo')] : entry('jf-halo');
      return new Response(JSON.stringify(body), {
        status: init.method === 'POST' ? 201 : 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const hub = createHubClient({
      url: 'http://hub.test/',
      token: 't',
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect((await hub.collection()).map((c) => c.item)).toEqual(['jf-halo']);
    await hub.collection('house');
    expect((await hub.addToCollection('jf-halo')).item).toBe('jf-halo');
    await hub.removeFromCollection(7);
    expect(calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
      'GET http://hub.test/collection',
      'GET http://hub.test/collection?scope=house',
      'POST http://hub.test/collection',
      'DELETE http://hub.test/collection/7',
    ]);
    expect(JSON.parse(calls[2]![1].body as string)).toEqual({ item: 'jf-halo' });
    expect((calls[0]![1].headers as Record<string, string>).authorization).toBe('Bearer t');
  });
});
