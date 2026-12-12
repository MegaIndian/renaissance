import { describe, expect, it } from 'vitest';

import { createStores } from '../src/db/index.js';
import { HttpError } from '../src/http.js';
import { tagService } from '../src/tags/service.js';
import { moodsFrom } from '../src/tags/vocab.js';

describe('moodsFrom', () => {
  it('turns listener tags into mood words, strongest first', () => {
    const t = moodsFrom({
      recording: [
        { name: 'chill', count: 3 },
        { name: 'acoustic', count: 2 },
        { name: 'love', count: 2 },
        { name: 'pop', count: 5 },
      ],
      artist: [],
      genres: ['Pop'],
    });
    expect(t.moods[0]).toBe('chill');
    expect(t.moods).toContain('romantic');
    expect(t.energy).toBeLessThan(0.4);
  });

  it('falls back on genre hints and the sound when no listener named a mood', () => {
    const t = moodsFrom({
      recording: [],
      artist: [],
      genres: ['Trap', 'Hip-Hop'],
      bpm: 140,
      gain: -6,
    });
    expect(t.moods).toEqual(['energetic']);
    expect(t.energy).toBeGreaterThan(0.7);
  });

  it('knows nothing when nothing was found', () => {
    expect(moodsFrom({ recording: [], artist: [], genres: ['Pop'] })).toEqual({
      moods: [],
      energy: null,
    });
  });

  it('loudness alone gives an energy and no mood', () => {
    const t = moodsFrom({ recording: [], artist: [], genres: [], bpm: 0, gain: -9 });
    expect(t.moods).toEqual([]);
    expect(t.energy).toBe(0.5);
  });

  it('an artist’s genres are not a mood, and stacked genre hints count once', () => {
    const t = moodsFrom({
      recording: [],
      artist: [
        { name: 'singer-songwriter', count: 20 },
        { name: 'indie folk', count: 4 },
        { name: 'chamber pop', count: 2 },
      ],
      genres: ['Indie / Alternative'],
    });
    expect(t.moods).toEqual([]);
    const folk = moodsFrom({
      recording: [
        { name: 'indie folk' },
        { name: 'folk pop' },
        { name: 'chamber pop' },
        { name: 'house' },
      ],
      artist: [],
      genres: [],
    });
    expect(folk.moods.sort()).toEqual(['chill', 'energetic']);
  });

  it('artist tags count for less than the song’s own', () => {
    const t = moodsFrom({
      recording: [{ name: 'sad', count: 2 }],
      artist: [{ name: 'happy', count: 3 }],
      genres: [],
    });
    expect(t.moods[0]).toBe('sad');
  });
});

describe('tagService', () => {
  function setup(
    options: { mbFails?: boolean; recordingGone?: boolean; artistFails?: boolean } = {},
  ) {
    const stores = createStores(':memory:');
    const calls: string[] = [];
    const songs = [
      {
        Id: 'j1',
        Name: 'Breathe',
        Type: 'Audio',
        Artists: ['Taylor Swift'],
        Genres: ['Country Pop'],
        ProviderIds: { MusicBrainzRecording: 'rec1', MusicBrainzArtist: 'art1' },
      },
      { Id: 'j2', Name: 'Unknown Song', Type: 'Audio', Artists: ['Nobody'], Genres: [] },
    ];
    const tags = tagService({
      library: { configured: true, allTracks: async () => songs },
      musicBrainz: {
        tags: async (kind: string, id: string) => {
          calls.push(`mb ${kind} ${id}`);
          if (options.mbFails) throw new Error('503');
          if (options.recordingGone && kind === 'recording' && id === 'rec1')
            throw new HttpError('musicbrainz', 404);
          if (options.artistFails && kind === 'artist') throw new HttpError('musicbrainz', 503);
          return kind === 'recording' ? [{ name: 'chill', count: 2 }] : [{ name: 'country' }];
        },
        searchRecordings: async (q: string) => {
          calls.push(`mb search ${q}`);
          return q.includes('Breathe')
            ? [
                {
                  id: 'rec2',
                  title: 'Breathe',
                  'artist-credit': [{ name: 'T', artist: { id: 'art1', name: 'T' } }],
                },
              ]
            : [];
        },
      },
      deezer: {
        searchTrack: async (artist: string) => {
          calls.push(`dz ${artist}`);
          return artist === 'Taylor Swift'
            ? [
                {
                  id: 9,
                  title: 'Breathe',
                  duration: 1,
                  artist: { id: 1, name: 'Taylor Swift' },
                  album: { id: 1, title: 'x' },
                },
              ]
            : [];
        },
        trackSound: async () => ({ bpm: 0, gain: -10 }),
      },
      cache: stores.cache,
      sleep: async () => undefined,
    });
    return { tags, calls, stores };
  }

  it('tags each song once and answers what it found', async () => {
    const { tags, calls } = setup();
    await tags.run();
    const answer = tags.answer();
    expect(answer.total).toBe(2);
    expect(answer.done).toBe(2);
    expect(answer.tags['j1']?.moods).toEqual(['chill']);
    expect(answer.tags['j2']).toBeUndefined();
    expect(calls).toContain('mb search recording:"Unknown Song" AND artist:"Nobody"');
    const before = calls.length;
    await tags.run();
    expect(calls.length).toBe(before); // both remembered (one as nothing found)
  });

  it('a recording id MusicBrainz does not know falls back to a search, and is not asked every pass', async () => {
    const { tags, calls } = setup({ recordingGone: true });
    await tags.run();
    expect(calls).toContain('mb search recording:"Breathe" AND artist:"Taylor Swift"');
    expect(calls).toContain('mb recording rec2');
    expect(tags.answer().tags['j1']?.moods).toEqual(['chill']);
    const before = calls.length;
    await tags.run();
    expect(calls.length).toBe(before);
  });

  it('a failed artist lookup is not remembered as complete', async () => {
    const { tags, calls } = setup({ artistFails: true });
    await tags.run();
    await tags.run();
    expect(calls.filter((c) => c === 'mb recording rec1')).toHaveLength(2);
  });

  it('a pass MusicBrainz refused is asked again next time', async () => {
    const { tags, calls } = setup({ mbFails: true });
    await tags.run();
    const before = calls.filter((c) => c.startsWith('mb recording')).length;
    await tags.run();
    expect(calls.filter((c) => c.startsWith('mb recording')).length).toBe(before * 2);
  });
});

describe('tag sources and route', () => {
  it('MusicBrainz tags merge tags and genres by name with the higher vote', async () => {
    const { musicBrainzClient } = await import('../src/catalogue/musicbrainz.js');
    const { fakeFetch, instantSleep } = await import('./helpers.js');
    const { fetch, calls } = fakeFetch({
      '/recording/0b9e4fa8-3a0f-4d58-9d5c-6a1cb1f0a2b1': () => ({
        tags: [{ name: 'Chill', count: 2 }],
        genres: [{ name: 'chill', count: 5 }, { name: 'pop' }],
      }),
    });
    const mb = musicBrainzClient({ version: '0', contact: undefined, fetch, sleep: instantSleep });
    const tags = await mb.tags('recording', '0b9e4fa8-3a0f-4d58-9d5c-6a1cb1f0a2b1');
    expect(tags).toEqual([
      { name: 'chill', count: 5 },
      { name: 'pop', count: 1 },
    ]);
    expect(calls[0]?.url).toContain('inc=tags%2Bgenres');
    await expect(mb.tags('artist', '../x?inc=')).rejects.toThrow('not a MusicBrainz id');
    expect(calls).toHaveLength(1);
  });

  it('Deezer trackSound reads tempo and loudness, undefined on an error', async () => {
    const { deezerClient } = await import('../src/catalogue/deezer.js');
    const { fakeFetch } = await import('./helpers.js');
    const { fetch } = fakeFetch({
      '/track/1': () => ({ id: 1, bpm: 120.5, gain: -8 }),
      '/track/2': () => ({ error: { code: 800 } }),
      '/track/3': () => ({ id: 3 }),
    });
    const dz = deezerClient({ fetch });
    expect(await dz.trackSound(1)).toEqual({ bpm: 120.5, gain: -8 });
    expect(await dz.trackSound(2)).toBeUndefined();
    expect(await dz.trackSound(3)).toEqual({ bpm: 0, gain: null });
    expect(await dz.trackSound(4)).toBeUndefined();
  });

  it('the library lists every song with its ids and genres', async () => {
    const { jellyfinLibrary } = await import('../src/jellyfin/library.js');
    const { fakeFetch } = await import('./helpers.js');
    const { ALL_TRACKS_PAGE } = await import('../src/jellyfin/library.js');
    const total = ALL_TRACKS_PAGE + 2;
    const { fetch, calls } = fakeFetch({
      '/Items': (url: URL) => {
        const start = Number(url.searchParams.get('StartIndex'));
        const n = Math.min(ALL_TRACKS_PAGE, total - start);
        return {
          Items: Array.from({ length: n }, (_, i) => ({
            Id: `j${start + i}`,
            Name: 'A',
            Type: 'Audio',
          })),
          TotalRecordCount: total,
        };
      },
    });
    const lib = jellyfinLibrary({ url: 'http://jf.test', apiKey: 'k', fetch });
    const all = await lib.allTracks();
    expect(all).toHaveLength(total);
    expect(all.at(-1)?.Id).toBe(`j${total - 1}`);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toContain('IncludeItemTypes=Audio');
  });

  it('the library reads on until a short page when Jellyfin leaves the total out', async () => {
    const { jellyfinLibrary, ALL_TRACKS_PAGE } = await import('../src/jellyfin/library.js');
    const { fakeFetch } = await import('./helpers.js');
    const total = ALL_TRACKS_PAGE * 2 + 5;
    const { fetch, calls } = fakeFetch({
      '/Items': (url: URL) => {
        const start = Number(url.searchParams.get('StartIndex'));
        const n = Math.max(0, Math.min(ALL_TRACKS_PAGE, total - start));
        return {
          Items: Array.from({ length: n }, (_, i) => ({ Id: `j${start + i}`, Type: 'Audio' })),
        };
      },
    });
    const all = await jellyfinLibrary({ url: 'http://jf.test', apiKey: 'k', fetch }).allTracks();
    expect(all).toHaveLength(total);
    expect(calls).toHaveLength(3);
  });

  it('the library treats a total of 0 as left out, ends on an empty page, and on a repeated one', async () => {
    const { jellyfinLibrary, ALL_TRACKS_PAGE } = await import('../src/jellyfin/library.js');
    const { fakeFetch } = await import('./helpers.js');
    const read = async (pageAt: (start: number) => { Id: string }[]) => {
      const { fetch, calls } = fakeFetch({
        '/Items': (url: URL) => ({
          Items: pageAt(Number(url.searchParams.get('StartIndex'))),
          TotalRecordCount: 0,
        }),
      });
      const all = await jellyfinLibrary({ url: 'http://jf.test', apiKey: 'k', fetch }).allTracks();
      return { all, calls };
    };
    // An exact multiple of the page: the third, empty page ends it.
    const total = ALL_TRACKS_PAGE * 2;
    const exact = await read((start) =>
      Array.from({ length: Math.max(0, Math.min(ALL_TRACKS_PAGE, total - start)) }, (_, i) => ({
        Id: `j${start + i}`,
      })),
    );
    expect(exact.all).toHaveLength(total);
    expect(exact.calls).toHaveLength(3);
    // A server that ignores StartIndex: page one again ends the read.
    const same = await read(() =>
      Array.from({ length: ALL_TRACKS_PAGE }, (_, i) => ({ Id: `j${i}` })),
    );
    expect(same.all).toHaveLength(ALL_TRACKS_PAGE);
    expect(same.calls).toHaveLength(2);
  });

  it('GET /tags answers signed-in profiles only', async () => {
    const { staticAuthenticator } = await import('../src/auth/authenticator.js');
    const { loadConfig } = await import('../src/config.js');
    const { fakeCatalogue, fakeLibrary } = await import('./fakes.js');
    const { buildApp, memoryStores, sahil } = await import('./helpers.js');
    const app = await buildApp({
      config: loadConfig({ RENAISSANCE_HUB_DB: ':memory:' }),
      stores: memoryStores(),
      authenticator: staticAuthenticator({ 'tok-sahil': sahil }),
      library: fakeLibrary({ configured: false }).library,
      catalogue: fakeCatalogue(),
      startRunner: false,
    });
    expect((await app.inject({ method: 'GET', url: '/tags' })).statusCode).toBe(401);
    const ok = await app.inject({
      method: 'GET',
      url: '/tags',
      headers: { authorization: 'Bearer tok-sahil' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ tags: {}, done: 0, total: 0 });
    await app.close();
  });
});

describe('Discover one-off asks (the mood row)', () => {
  it('a transient ask is answered without keeping its seeds', async () => {
    const Fastify = (await import('fastify')).default;
    const { discoverRoutes } = await import('../src/routes/discover.js');
    const { staticAuthenticator } = await import('../src/auth/authenticator.js');
    const { sahil } = await import('./helpers.js');
    const remembered: unknown[] = [];
    const built: unknown[] = [];
    const app = Fastify();
    await discoverRoutes(app, {
      authenticator: staticAuthenticator({ 'tok-sahil': sahil }),
      discover: {
        build: async (_p: string, input: unknown) => {
          built.push(input);
          return {
            songs: [],
            releases: [],
            chart: [],
            seeds: [],
            generatedAt: new Date().toISOString(),
          };
        },
        hide: () => undefined,
      } as never,
      remember: (_p, input) => remembered.push(input),
    });
    const headers = { authorization: 'Bearer tok-sahil' };
    const song = { title: 'Halo', artist: 'Beyoncé' };
    await app.inject({
      method: 'POST',
      url: '/discover',
      headers,
      payload: { songs: [song], have: [], transient: true },
    });
    expect(built).toHaveLength(1);
    expect(remembered).toHaveLength(0);
    await app.inject({
      method: 'POST',
      url: '/discover',
      headers,
      payload: { songs: [song], have: [] },
    });
    expect(remembered).toHaveLength(1);
    await app.close();
  });
});

describe('Deezer track misses', () => {
  it('only "no data" (800) is a miss; a quota answer is a failed call', async () => {
    const { deezerClient } = await import('../src/catalogue/deezer.js');
    const { fakeFetch } = await import('./helpers.js');
    const { fetch } = fakeFetch({
      '/track/1': () => ({ error: { type: 'DataException', code: 800 } }),
      '/track/2': () => ({
        error: { type: 'Exception', message: 'Quota limit exceeded', code: 4 },
      }),
    });
    const dz = deezerClient({ fetch });
    expect(await dz.track(1)).toBeNull();
    expect(await dz.track(2)).toBeUndefined();
  });
});
