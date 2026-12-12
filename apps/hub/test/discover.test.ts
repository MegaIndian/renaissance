import { songKey } from '@renaissance/core';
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
import { buildApp, memoryStores, mom, sahil } from './helpers.js';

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

const hoodie = artist(13, 'Roddy Ricch');

function fakeDeezer(over: Partial<Record<keyof DeezerClient, unknown>> = {}) {
  const calls: string[] = [];
  const seedTracks = [track(1, 'Calling My Phone', tjay), track(2, 'Drowning', boogie)];
  // Deezer's song mix for each seed's artist: Rapstar sits in both, so it leads.
  const radio: Record<number, DeezerTrack[]> = {
    1: [
      track(100, 'Calling My Phone', tjay), // the seed itself
      track(101, 'RAPSTAR', polo),
      track(102, 'Murder on My Mind', melly),
      track(103, 'Pop Out (feat. Lil Tjay)', polo),
      track(104, 'Martin & Gina', polo), // a third Polo G song: over the two-per-artist cap
      track(105, 'F.N', tjay), // in the library already
    ],
    2: [track(201, 'Ransom', tecca), track(101, 'RAPSTAR', polo), track(202, 'The Box', hoodie)],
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
    searchTrack: async (who: string, title: string) => {
      calls.push(`track ${who} ${title}`);
      return seedTracks.filter((t) => title.startsWith(t.title) && t.artist.name === who);
    },
    radio: async (id: number) => (calls.push(`radio ${id}`), radio[id] ?? []),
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
const seeds = [
  { title: 'Calling My Phone', artist: 'Lil Tjay feat. 6LACK' },
  { title: 'Not Every Day', artist: 'Lil Tjay' }, // same artist: one mix per artist
  { title: 'Drowning (feat. Kodak Black)', artist: 'A Boogie Wit da Hoodie' },
];
const have = [songKey('F.N', 'Lil Tjay'), songKey('Drowning', 'A Boogie Wit da Hoodie')];

describe('Discover (F88)', () => {
  it('a one-off (transient) answer never stands in for a regular ask, whose songs are fetched', async () => {
    const stores = memoryStores();
    const { client } = fakeDeezer();
    const fresh: string[] = [];
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
      onFresh: (profile) => fresh.push(profile),
    });
    await discover.build(sahil.id, { songs: seeds, have, transient: true });
    expect(fresh).toEqual([]);
    await discover.build(sahil.id, { songs: seeds, have });
    expect(fresh).toEqual([sahil.id]);
  });

  it('picks songs, not artists: scored across the seed songs, two per artist, never what the library has', async () => {
    const stores = memoryStores();
    const { client, calls } = fakeDeezer();
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
    });
    const out = await discover.build(sahil.id, { songs: seeds, have });
    expect(out.seeds).toEqual(['Calling My Phone', 'Drowning']);
    expect(calls.filter((c) => c.startsWith('radio'))).toEqual(['radio 1', 'radio 2']);
    // RAPSTAR is in both mixes, so it leads; the first seed (played most) weighs more than the
    // second; the seeds and F.N (in the library) never appear; a third Polo G song is left out.
    expect(out.songs.map((p) => p.song.title)).toEqual([
      'RAPSTAR',
      'Murder on My Mind',
      'Pop Out (feat. Lil Tjay)',
      'Ransom',
      'The Box',
    ]);
    expect(out.songs[0]).toEqual({
      song: expect.objectContaining({
        id: 'dz:track:101',
        title: 'RAPSTAR',
        artist: 'Polo G',
        preview: 'https://cdn.test/p101.mp3',
      }),
      because: ['Calling My Phone', 'Drowning'],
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

  it("leaves out songs the profile's rules exclude, says which rule did, and asks again when rules change", async () => {
    const stores = memoryStores();
    const rules: Record<string, string[]> = { [sahil.id]: ['no live versions'] };
    const { client } = fakeDeezer({
      radio: async (id: number) =>
        id === 1
          ? [track(101, 'RAPSTAR (Live)', polo), track(102, 'Murder on My Mind', melly)]
          : [track(201, 'Ransom - Live at the O2', tecca)],
      chart: async () => [
        track(9001, 'Chart Song', artist(99, 'Somebody')),
        track(9002, 'Chart Song (Live)', artist(99, 'Somebody')),
      ],
    });
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      rules: { list: (profile) => rules[profile] ?? [] },
      now: () => NOW,
    });
    const out = await discover.build(sahil.id, { songs: seeds, have });
    expect(out.songs.map((p) => p.song.title)).toEqual(['Murder on My Mind']);
    expect(out.chart.map((s) => s.title)).toEqual(['Chart Song']);
    expect(out.ruleSkips).toEqual([{ rule: 'no live versions', count: 3 }]);
    // "Big Track" leads the new single and is not live, so the release counts nothing.
    expect(out.releases.map((r) => r.song.title)).toEqual(['Big Track']);
    // Another member's rules never touch this profile's mix.
    const theirs = await discover.build(mom.id, { songs: seeds, have });
    expect(theirs.songs.map((p) => p.song.title)).toContain('RAPSTAR (Live)');
    expect(theirs.ruleSkips).toBeUndefined();
    // The rule goes: the cached answer is not reused.
    rules[sahil.id] = [];
    const after = await discover.build(sahil.id, { songs: seeds, have });
    expect(after.songs.map((p) => p.song.title)).toContain('RAPSTAR (Live)');
    expect(after.ruleSkips).toBeUndefined();
  });

  it('counts only songs a rule kept off the page: not the chart past its length, not a release shown by another song', async () => {
    const stores = memoryStores();
    const somebody = artist(99, 'Somebody');
    const { client } = fakeDeezer({
      chart: async () => [
        ...Array.from({ length: 20 }, (_, i) => track(9000 + i, `Chart ${i}`, somebody)),
        track(9100, 'Late (Live)', somebody),
      ],
      albumTracks: async (id: number) =>
        id === 500
          ? [track(5001, 'Quiet Track', tjay, 1), track(5002, 'Big Track (Live)', tjay, 50)].map(
              ({ album: _album, ...t }) => t,
            )
          : [],
    });
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      rules: { list: () => ['no live versions'] },
      now: () => NOW,
    });
    const out = await discover.build(sahil.id, { songs: seeds, have });
    expect(out.chart).toHaveLength(20);
    expect(out.releases.map((r) => r.song.title)).toEqual(['Quiet Track']);
    expect(out.ruleSkips).toBeUndefined();
  });

  it('a vibe turns the answer to that kind of music, nearest the profile first, and fetches nothing', async () => {
    const stores = memoryStores();
    const skrillex = artist(30, 'Skrillex');
    const fred = artist(31, 'Fred again..');
    const avicii = artist(32, 'Avicii');
    // Polo G is reached by the profile's own mixes, so his EDM-station song comes first.
    const stations: Record<number, DeezerTrack[]> = {
      648: [
        track(301, 'Bangarang', skrillex),
        track(302, 'Rumble', skrillex),
        track(303, 'Ruin My Life', skrillex), // a third Skrillex song: over the cap
        track(304, 'RAPSTAR (Remix)', polo),
      ],
      30621: [track(311, 'Delilah', fred), track(312, 'Levels', avicii), track(105, 'F.N', tjay)],
      38215: [track(301, 'Bangarang', skrillex)], // on two stations: counts twice
    };
    const { client, calls } = fakeDeezer({
      station: async (id: number) => (calls.push(`station ${id}`), stations[id] ?? []),
      albums: async (id: number) =>
        id === 30
          ? [{ id: 700, title: 'Fuck U Skrillex', release_date: '2026-11-30', artist: skrillex }]
          : [],
      albumTracks: async (id: number) =>
        id === 700 ? [{ ...track(7001, 'New Skrillex', skrillex) }] : [],
    });
    const fresh: string[] = [];
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
      random: () => 0,
      onFresh: (profile) => fresh.push(profile),
    });
    const out = await discover.build(sahil.id, { songs: seeds, have, vibe: 'edm' });
    expect(out.vibe).toBe('edm');
    expect(calls.filter((c) => c.startsWith('station'))).toEqual([
      'station 648',
      'station 30621',
      'station 38215',
    ]);
    const titles = out.songs.map((p) => p.song.title);
    expect(titles[0]).toBe('Bangarang');
    expect(titles[1]).toBe('RAPSTAR (Remix)');
    expect(titles).toContain('Delilah');
    expect(titles).not.toContain('Ruin My Life');
    expect(titles).not.toContain('F.N'); // in the library
    expect(out.songs.find((p) => p.song.title === 'RAPSTAR (Remix)')?.because).toEqual([
      'Calling My Phone',
      'Drowning',
    ]);
    expect(out.songs.find((p) => p.song.title === 'Delilah')?.because).toEqual([]);
    expect(out.releases.map((r) => r.song.title)).toEqual(['New Skrillex']);
    expect(out.chart).toEqual([]);
    expect(fresh).toEqual([]);
    // The usual answer is kept apart from the vibe's.
    const usual = await discover.build(sahil.id, { songs: seeds, have });
    expect(usual.vibe).toBeUndefined();
    expect(usual.songs[0]?.song.title).toBe('RAPSTAR');
    expect(fresh).toEqual([sahil.id]);
  });

  it('keeps a turned-down song out for good and answers from the cache until Refresh', async () => {
    const stores = memoryStores();
    const { client, calls } = fakeDeezer();
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
    });
    const input = { songs: seeds, have };
    await discover.build(sahil.id, input);
    const before = calls.length;
    await discover.build(sahil.id, input);
    expect(calls.length).toBe(before);
    discover.hide(sahil.id, 'dz:track:101', 'RAPSTAR · Polo G');
    const after = await discover.build(sahil.id, input);
    expect(after.songs.map((p) => p.song.title)).not.toContain('RAPSTAR');
    // A hide from before songs (an artist) still keeps that artist's songs out.
    discover.hide(sahil.id, 'dz:artist:11', 'YNW Melly');
    const refreshed = await discover.build(sahil.id, { ...input, refresh: true });
    expect(refreshed.songs.map((p) => p.song.title)).toEqual([
      'Pop Out (feat. Lil Tjay)',
      'Martin & Gina',
      'Ransom',
      'The Box',
    ]);
  });

  it('answers what it can when Deezer fails, and keeps nothing empty in the cache', async () => {
    const stores = memoryStores();
    const fail = async () => {
      throw new Error('down');
    };
    const { client } = fakeDeezer({ searchTrack: fail, chart: fail });
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
    });
    const out = await discover.build(sahil.id, { songs: seeds, have: [] });
    expect(out).toMatchObject({ songs: [], releases: [], chart: [], seeds: [] });
    expect(stores.cache.get('discover:chart')).toBeUndefined();
  });

  it('keeps no part-filled answer, and builds a part-filled one from an older hub again', async () => {
    const stores = memoryStores();
    let chartDown = true;
    const { client } = fakeDeezer();
    const realChart = client.chart;
    client.chart = (async (...args: Parameters<DeezerClient['chart']>) =>
      chartDown ? undefined : realChart(...args)) as DeezerClient['chart'];
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
    });
    const input = { songs: seeds, have };
    const partial = await discover.build(sahil.id, input);
    expect(partial.songs.length).toBeGreaterThan(0);
    expect(partial.chart).toEqual([]);
    chartDown = false;
    // Not answered from the cache: the chart Deezer now gives is there.
    const whole = await discover.build(sahil.id, input);
    expect(whole.chart.length).toBeGreaterThan(0);
    expect(whole.songs.length).toBeGreaterThan(0);
  });

  it('keeps nothing when Deezer did not answer the seed lookups, even with the chart in', async () => {
    const stores = memoryStores();
    let down = true;
    const { client } = fakeDeezer();
    const realSearch = client.searchTrack;
    client.searchTrack = (async (...args: Parameters<DeezerClient['searchTrack']>) =>
      down ? undefined : realSearch(...args)) as DeezerClient['searchTrack'];
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
    });
    const first = await discover.build(sahil.id, { songs: seeds, have });
    expect(first.songs).toEqual([]);
    expect(first.chart.length).toBeGreaterThan(0);
    down = false;
    const again = await discover.build(sahil.id, { songs: seeds, have });
    expect(again.songs.length).toBeGreaterThan(0);
  });

  it('keeps a chart-only answer for a profile with no seed songs (an empty library)', async () => {
    const stores = memoryStores();
    const { client } = fakeDeezer();
    let charts = 0;
    const realChart = client.chart;
    client.chart = ((...args: Parameters<DeezerClient['chart']>) => {
      charts += 1;
      return realChart(...args);
    }) as DeezerClient['chart'];
    const discover = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
    });
    const first = await discover.build(sahil.id, { songs: [], have: [] });
    expect(first.songs).toEqual([]);
    expect(first.chart.length).toBeGreaterThan(0);
    const again = await discover.build(sahil.id, { songs: [], have: [] });
    expect(again).toEqual(first);
    expect(charts).toBe(1);
  });

  it('asks Deezer as a patient caller, so a busy queue never empties the page', async () => {
    const seen: unknown[] = [];
    const { client } = fakeDeezer({
      station: async () => [track(900, 'Station Song', artist(90, 'Station Artist'))],
    });
    for (const name of [
      'searchTrack',
      'radio',
      'station',
      'albums',
      'albumTracks',
      'chart',
    ] as const) {
      const real = client[name] as (...a: unknown[]) => unknown;
      (client as Record<string, unknown>)[name] = (...a: unknown[]) => {
        seen.push(a.at(-1));
        return real(...a);
      };
    }
    const stores = memoryStores();
    const service = discoverService({
      deezer: client,
      cache: stores.cache,
      hidden: stores.hidden,
      now: () => NOW,
    });
    await service.build(sahil.id, { songs: seeds, have });
    await service.build(sahil.id, { songs: seeds, have, vibe: 'edm' });
    expect(seen.length).toBeGreaterThan(0);
    for (const who of seen) expect(who).toEqual({ patient: true });
  });

  it('takes the first named artist and the song’s own name as what counts', () => {
    expect(primaryArtist('Lil Tjay feat. 6LACK')).toBe('Lil Tjay');
    expect(primaryArtist('Drake & Future')).toBe('Drake');
    expect(primaryArtist('The Weeknd')).toBe('The Weeknd');
    expect(songKey('Pop Out (feat. Lil Tjay)', 'Polo G')).toBe(
      songKey('Pop Out', 'Polo G & Lil Tjay'),
    );
    expect(songKey('Halo - Remastered 2011', 'Beyoncé')).toBe('halo|beyonce');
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
      (await app.inject({ method: 'POST', url: '/discover', payload: { songs: [], have: [] } }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/discover',
          headers: auth,
          payload: { seeds: ['Lil Tjay'], have: [] },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/discover',
          headers: auth,
          payload: { songs: seeds, have, vibe: 'polka' },
        })
      ).statusCode,
    ).toBe(400);
    const ok = await app.inject({
      method: 'POST',
      url: '/discover',
      headers: auth,
      payload: { songs: seeds, have },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().songs[0].song.title).toBe('RAPSTAR');
    const hide = await app.inject({
      method: 'POST',
      url: '/discover/hide',
      headers: auth,
      payload: { id: 'dz:track:101', name: 'RAPSTAR · Polo G' },
    });
    expect(hide.statusCode).toBe(204);
    expect(stores.hidden.list(sahil.id)).toEqual([
      { id: 'dz:track:101', name: 'RAPSTAR · Polo G' },
    ]);
    await app.close();
  });
});
