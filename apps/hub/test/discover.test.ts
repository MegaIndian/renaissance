import { describe, expect, it } from 'vitest';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import type {
  DeezerAlbum,
  DeezerArtist,
  DeezerClient,
  DeezerTrack,
} from '../src/catalogue/deezer.js';
import { loadConfig } from '../src/config.js';
import { discoverService, primaryArtist } from '../src/discover/service.js';
import { fakeCatalogue, fakeLibrary } from './fakes.js';
import { buildApp, memoryStores, sahil } from './helpers.js';

const artist = (id: number, name: string): DeezerArtist => ({
  id,
  name,
  picture_medium: `https://img.test/a${id}.jpg`,
});
const track = (id: number, title: string, who: DeezerArtist, rank = 1): DeezerTrack => ({
  id,
  title,
  duration: 200,
  rank,
  preview: `https://cdn.test/p${id}.mp3`,
  artist: { id: who.id, name: who.name },
  album: { id: id * 10, title: `${title} album`, cover_medium: `https://img.test/c${id}.jpg` },
});

const tjay = artist(1, 'Lil Tjay');
const boogie = artist(2, 'A Boogie Wit da Hoodie');
const polo = artist(10, 'Polo G');
const melly = artist(11, 'YNW Melly');
const tecca = artist(12, 'Lil Tecca');

function fakeDeezer(over: Partial<Record<keyof DeezerClient, unknown>> = {}) {
  const calls: string[] = [];
  const related: Record<number, DeezerArtist[]> = {
    1: [polo, boogie, melly],
    2: [polo, tecca, tjay],
  };
  const albums: Record<number, DeezerAlbum[]> = {
    1: [
      {
        id: 500,
        title: 'New One',
        record_type: 'single',
        release_date: '2026-11-28',
        cover_medium: 'https://img.test/new.jpg',
        artist: tjay,
      },
      { id: 501, title: 'Old One', record_type: 'album', release_date: '2019-01-01', artist: tjay },
    ],
  };
  const client = {
    searchArtists: async (q: string) => {
      calls.push(`search ${q}`);
      return [tjay, boogie].filter((a) => a.name.toLowerCase() === q.toLowerCase());
    },
    related: async (id: number) => (calls.push(`related ${id}`), related[id] ?? []),
    top: async (id: number) => {
      calls.push(`top ${id}`);
      const who = [polo, melly, tecca].find((a) => a.id === id)!;
      return [
        track(id * 100, `${who.name} hit`, who, 9),
        track(id * 100 + 1, `${who.name} two`, who),
      ];
    },
    albums: async (id: number) => albums[id] ?? [],
    albumTracks: async (id: number) =>
      id === 500
        ? [
            { ...track(5001, 'Quiet Track', tjay, 1) },
            { ...track(5002, 'Big Track', tjay, 50) },
          ].map(({ album: _album, ...t }) => t)
        : [],
    chart: async () => [track(9001, 'Chart Song', artist(99, 'Somebody'))],
    ...over,
  } as unknown as DeezerClient;
  return { client, calls };
}

const NOW = Date.parse('2026-12-05T12:00:00Z');

describe('Discover (F88)', () => {
  it('scores similar artists by how many seeds point at them and leaves out what the library has', async () => {
    const stores = memoryStores();
    const { client } = fakeDeezer();
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
    });
    const out = await discover.build(sahil.id, {
      seeds: ['Lil Tjay feat. 6LACK', 'A Boogie Wit da Hoodie'],
      have: ['Lil Tjay', 'A Boogie Wit da Hoodie', 'The Weeknd'],
    });
    expect(out.seeds).toEqual(['Lil Tjay', 'A Boogie Wit da Hoodie']);
    // Polo G is pointed at by both seeds, so it leads; the seeds themselves never appear.
    expect(out.similar.map((a) => a.name)).toEqual(['Polo G', 'YNW Melly', 'Lil Tecca']);
    expect(out.similar[0]).toMatchObject({
      id: 'dz:artist:10',
      because: ['Lil Tjay', 'A Boogie Wit da Hoodie'],
      art: 'https://img.test/a10.jpg',
    });
    expect(out.similar[0]!.songs[0]).toMatchObject({
      id: 'dz:track:1000',
      title: 'Polo G hit',
      artist: 'Polo G',
      preview: 'https://cdn.test/p1000.mp3',
    });
    // Only the recent release, shown as its most played song with the release's cover.
    expect(out.releases).toEqual([
      expect.objectContaining({
        album: 'New One',
        type: 'single',
        date: '2026-11-28',
        song: expect.objectContaining({
          title: 'Big Track',
          art: 'https://img.test/new.jpg',
          album: 'New One',
        }),
      }),
    ]);
    expect(out.chart.map((s) => s.title)).toEqual(['Chart Song']);
  });

  it('keeps a turned-down artist out for good and answers from the cache until Refresh', async () => {
    const stores = memoryStores();
    const { client, calls } = fakeDeezer();
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
    });
    const input = { seeds: ['Lil Tjay'], have: ['Lil Tjay'] };
    await discover.build(sahil.id, input);
    const before = calls.length;
    await discover.build(sahil.id, input);
    expect(calls.length).toBe(before);
    discover.hide(sahil.id, 'dz:artist:10', 'Polo G');
    const after = await discover.build(sahil.id, input);
    expect(after.similar.map((a) => a.name)).not.toContain('Polo G');
    const refreshed = await discover.build(sahil.id, { ...input, refresh: true });
    // A Boogie has no songs on Deezer in this fake, so it is not offered either.
    expect(refreshed.similar.map((a) => a.name)).toEqual(['YNW Melly']);
  });

  it('answers what it can when Deezer fails, and keeps nothing empty in the cache', async () => {
    const stores = memoryStores();
    const fail = async () => {
      throw new Error('down');
    };
    const { client } = fakeDeezer({ searchArtists: fail, chart: fail });
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
    });
    const out = await discover.build(sahil.id, { seeds: ['Lil Tjay'], have: [] });
    expect(out).toMatchObject({ similar: [], releases: [], chart: [], seeds: [] });
    expect(stores.cache.get('discover:chart')).toBeUndefined();
  });

  it('takes the first named artist as the one that counts', () => {
    expect(primaryArtist('Lil Tjay feat. 6LACK')).toBe('Lil Tjay');
    expect(primaryArtist('Drake & Future')).toBe('Drake');
    expect(primaryArtist('The Weeknd')).toBe('The Weeknd');
  });

  it('serves POST /discover and POST /discover/hide to a signed-in profile only', async () => {
    const stores = memoryStores();
    const { client } = fakeDeezer();
    const app = await buildApp({
      config: loadConfig({
        RENAISSANCE_HUB_DB: ':memory:',
        JELLYFIN_URL: 'http://jf.test',
        JELLYFIN_API_KEY: 'k',
      }),
      stores,
      authenticator: staticAuthenticator({ 'tok-sahil': sahil }),
      library: fakeLibrary().library,
      catalogue: fakeCatalogue(),
      deezer: client,
      libraryWaitMs: 0,
      startRunner: false,
    });
    await app.ready();
    const auth = { authorization: 'Bearer tok-sahil' };
    expect(
      (await app.inject({ method: 'POST', url: '/discover', payload: { seeds: [], have: [] } }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/discover',
          headers: auth,
          payload: { seeds: 'x' },
        })
      ).statusCode,
    ).toBe(400);
    const ok = await app.inject({
      method: 'POST',
      url: '/discover',
      headers: auth,
      payload: { seeds: ['Lil Tjay'], have: ['Lil Tjay'] },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().similar[0].name).toBe('Polo G');
    const hide = await app.inject({
      method: 'POST',
      url: '/discover/hide',
      headers: auth,
      payload: { artistId: 'dz:artist:10', name: 'Polo G' },
    });
    expect(hide.statusCode).toBe(204);
    expect(stores.hidden.list(sahil.id)).toEqual([{ artistId: 'dz:artist:10', name: 'Polo G' }]);
    await app.close();
  });
});
