import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { LbMixSong } from '@renaissance/core/listenbrainz-mix';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import { loadConfig } from '../src/config.js';
import { cacheStore } from '../src/db/cache.js';
import { createStores } from '../src/db/index.js';
import { ALL_TRACKS_PAGE, jellyfinLibrary } from '../src/jellyfin/library.js';
import type { JellyfinItem } from '../src/jellyfin/library.js';
import { HttpError } from '../src/http.js';
import { silentLogger } from '../src/log.js';
import {
  LB_FETCH_TTL_MS,
  LB_MATCH_TTL_MS,
  listenBrainzMixService,
  matchMix,
} from '../src/listenbrainz/mix.js';
import { ListenBrainzReadError, listenBrainzReader } from '../src/listenbrainz/reader.js';
import type { ListenBrainzReader } from '../src/listenbrainz/reader.js';
import { fakeCatalogue, fakeLibrary } from './fakes.js';
import { buildApp, memoryStores, mom, sahil } from './helpers.js';
import { STANDIN_EXPLORATION_ID, STANDIN_JAMS_ID } from './listenbrainz-reads-standin.js';
import { STANDIN_LB_TOKEN, startStandin } from './scrobble-standin.js';
import type { Standin } from './scrobble-standin.js';

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/listenbrainz/${name}`, import.meta.url), 'utf8'));

const AWAKE = '5b44c236-cbb0-4e54-a8b1-c344b76e1b8f';
const POLYGHOST = '72d364a2-3cfc-432d-8430-1b45efb99bca';
const APRICOTS = '55ae2a14-acdc-4a9d-9888-1cf548964d17';
const JAMS_WEEK = '54cc305b-f68e-4ab8-a2b9-3188727a3b5b';
const EXPLORATION_WEEK = '55f2a01f-3974-46ca-8461-a8a84886eba4';
/** A day inside the recorded playlists' week, before they expired. */
const IN_THE_WEEK = Date.parse('2026-08-25T12:00:00Z');

/** A fetch that answers from the recorded responses and keeps what it was asked. */
function recordedFetch(overrides: Record<string, { status: number; body?: unknown }> = {}) {
  const calls: { url: URL; headers: Record<string, string> }[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const reply = (status: number, body?: unknown) =>
      new Response(status === 204 || body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    for (const [part, answer] of Object.entries(overrides))
      if (url.pathname.includes(part)) return reply(answer.status, answer.body);
    const p = url.pathname;
    if (p.includes('/cf/recommendation/')) return reply(200, fixture('recommendations.json'));
    if (p.endsWith('/playlists/createdfor')) return reply(200, fixture('createdfor.json'));
    if (p.endsWith(`/playlist/${JAMS_WEEK}`)) return reply(200, fixture('weekly-jams.json'));
    if (p.endsWith(`/playlist/${EXPLORATION_WEEK}`))
      return reply(200, fixture('weekly-exploration.json'));
    if (p.endsWith('/metadata/recording/')) {
      const all = fixture('metadata.json') as Record<string, unknown>;
      const ids = (url.searchParams.get('recording_mbids') ?? '').split(',');
      return reply(200, Object.fromEntries(ids.filter((i) => i in all).map((i) => [i, all[i]])));
    }
    return reply(404, { code: 404, error: 'not found' });
  }) as typeof fetch;
  return { fn, calls };
}

const item = (
  Id: string,
  Name: string,
  artist: string,
  ProviderIds: Record<string, string> = {},
): JellyfinItem => ({ Id, Name, Type: 'Audio', Artists: [artist], ProviderIds });

describe('ListenBrainz reader, against recorded responses', () => {
  it('reads recommendations, the playlists made for the user, a playlist and recording names', async () => {
    const { fn, calls } = recordedFetch();
    const reader = listenBrainzReader({ url: 'https://lb.test/', fetch: fn });
    const recs = (await reader.recommendations('lb-test', 'tok', 100)) as {
      payload: { mbids: { recording_mbid: string }[] };
    };
    expect(recs.payload.mbids.map((m) => m.recording_mbid)).toContain(AWAKE);
    expect(calls[0]!.url.pathname).toBe('/1/cf/recommendation/user/lb-test/recording');
    expect(calls[0]!.url.searchParams.get('count')).toBe('100');
    // The token goes in the header, never in the address.
    expect(calls[0]!.headers.authorization).toBe('Token tok');
    expect(calls[0]!.url.toString()).not.toContain('tok&');

    const created = (await reader.createdFor('lb-test', 'tok')) as { playlists: unknown[] };
    expect(created.playlists.length).toBe(4);
    const jams = (await reader.playlist(JAMS_WEEK, 'tok')) as { playlist: { track: unknown[] } };
    expect(jams.playlist.track.length).toBe(4);
    const names = await reader.recordings([AWAKE, POLYGHOST], 'tok');
    expect(Object.keys(names).sort()).toEqual([AWAKE, POLYGHOST].sort());
  });

  it('asks for recording names fifty at a time', async () => {
    const { fn, calls } = recordedFetch();
    const reader = listenBrainzReader({ url: 'https://lb.test', fetch: fn });
    const ids = Array.from(
      { length: 120 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    await reader.recordings(ids, 'tok');
    expect(calls.map((c) => c.url.searchParams.get('recording_mbids')!.split(',').length)).toEqual([
      50, 50, 20,
    ]);
  });

  it('reads "nothing yet" as null and names every failure', async () => {
    const none = listenBrainzReader({
      url: 'https://lb.test',
      fetch: recordedFetch({ '/cf/recommendation/': { status: 204 } }).fn,
    });
    expect(await none.recommendations('new-user', 'tok', 100)).toBeNull();
    const unknown = listenBrainzReader({
      url: 'https://lb.test',
      fetch: recordedFetch({ '/cf/recommendation/': { status: 404, body: { code: 404 } } }).fn,
    });
    expect(await unknown.recommendations('nobody', 'tok', 100)).toBeNull();
    for (const [status, code] of [
      [401, 'reconnect'],
      // A 403 on a read is one private playlist, not a refused token.
      [403, 'failed'],
      [429, 'rate_limited'],
      [503, 'unreachable'],
      [400, 'failed'],
    ] as const) {
      const reader = listenBrainzReader({
        url: 'https://lb.test',
        fetch: recordedFetch({ '/createdfor': { status, body: { code: status } } }).fn,
      });
      const error = await reader.createdFor('lb-test', 'secret-token').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ListenBrainzReadError);
      expect((error as ListenBrainzReadError).code).toBe(code);
      expect((error as Error).message).not.toContain('secret-token');
    }
    const down = listenBrainzReader({
      url: 'https://lb.test',
      fetch: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    await expect(down.playlist(JAMS_WEEK, 'tok')).rejects.toMatchObject({ code: 'unreachable' });
  });
});

describe('reader and library limits', () => {
  it('stops reading a chunked answer past 4 MB', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    let sent = 0;
    const reader = listenBrainzReader({
      url: 'https://lb.test',
      fetch: (async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              sent += 1;
              if (sent > 20) controller.close();
              else controller.enqueue(chunk);
            },
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    await expect(reader.createdFor('lb-test', 'tok')).rejects.toMatchObject({ code: 'failed' });
    expect(sent).toBeLessThan(10);
  });

  it('lists every song when Jellyfin leaves the total out', async () => {
    const pages: string[] = [];
    const lib = jellyfinLibrary({
      url: 'http://jf.test',
      apiKey: 'k',
      fetch: (async (input: string | URL | Request) => {
        const start = Number(new URL(String(input)).searchParams.get('StartIndex'));
        pages.push(String(start));
        const n = start < 2 * ALL_TRACKS_PAGE ? ALL_TRACKS_PAGE : 5;
        return new Response(
          JSON.stringify({
            Items: Array.from({ length: n }, (_, i) => item(`jf-${start + i}`, `S${i}`, 'A')),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    expect(await lib.songsFor('tok')).toHaveLength(2 * ALL_TRACKS_PAGE + 5);
    expect(pages).toEqual(['0', '1000', '2000']);
  });
});

describe('matching the mix to the library', () => {
  const song = (title: string, artist: string, recordingId?: string): LbMixSong => ({
    title,
    artist,
    sources: ['recommended'],
    ...(recordingId ? { recordingId } : {}),
  });

  it('matches by MusicBrainz recording id first, whatever the file calls the song', () => {
    const library = [
      item('jf-1', 'Awake (2014 version)', 'Someone Else', {
        MusicBrainzTrack: AWAKE.toUpperCase(),
      }),
      item('jf-2', 'Polyghost', 'Bonobo', { MusicBrainzRecording: POLYGHOST }),
    ];
    const { inLibrary, missing } = matchMix(
      [song('Awake', 'Tycho', AWAKE), song('Polyghost', 'Bonobo feat. Miguel', POLYGHOST)],
      library,
    );
    expect(inLibrary.map((s) => s.libraryId)).toEqual(['jf-1', 'jf-2']);
    expect(missing).toEqual([]);
  });

  it('then by title and artist, past featured artists and edition tags', () => {
    const library = [
      item('jf-3', 'Come With Me (feat. KAREN HARDING)', 'Röyksopp'),
      item('jf-4', 'Apricots - Remastered 2021', 'Bicep'),
      item('jf-5', 'Lydia', 'Some Other Band'),
    ];
    const { inLibrary, missing } = matchMix(
      [
        song('Come With Me', 'Röyksopp & KAREN HARDING'),
        song('Apricots', 'Bicep', APRICOTS),
        song('Lydia', 'Dauwd'),
      ],
      library,
    );
    expect(inLibrary.map((s) => [s.title, s.libraryId])).toEqual([
      ['Come With Me', 'jf-3'],
      ['Apricots', 'jf-4'],
    ]);
    // Same title, another artist: not the song.
    expect(missing.map((s) => s.title)).toEqual(['Lydia']);
  });

  it('uses a server song once, for the first mix song that names it', () => {
    const library = [item('jf-6', 'Awake', 'Tycho')];
    const { inLibrary, missing } = matchMix(
      [
        song('Awake', 'Tycho', AWAKE),
        song('Awake', 'Tycho', '11111111-1111-4111-8111-111111111111'),
      ],
      library,
    );
    expect(inLibrary).toHaveLength(1);
    expect(missing).toHaveLength(1);
  });
});

describe('the mix service: cache and rebuilds', () => {
  function setup(
    account: ReturnType<Parameters<typeof listenBrainzMixService>[0]['account']> = {
      user: 'lb-test',
      token: 'tok',
    },
  ) {
    let now = IN_THE_WEEK;
    const reads: string[] = [];
    const recorded = listenBrainzReader({ url: 'https://lb.test', fetch: recordedFetch().fn });
    let fail: ListenBrainzReadError | null = null;
    const counted =
      <K extends keyof ListenBrainzReader>(name: K) =>
      (...args: Parameters<ListenBrainzReader[K]>) => {
        reads.push(name);
        if (fail) return Promise.reject(fail);
        return (recorded[name] as (...a: unknown[]) => unknown)(...args);
      };
    const reader = {
      recommendations: counted('recommendations'),
      createdFor: counted('createdFor'),
      playlist: counted('playlist'),
      recordings: counted('recordings'),
    } as ListenBrainzReader;
    const listings: string[] = [];
    let library = [
      item('jf-awake', 'Awake', 'Tycho', { MusicBrainzTrack: AWAKE }),
      item('jf-apricots', 'Apricots', 'Bicep'),
    ];
    const refused: string[] = [];
    const stores = createStores(':memory:');
    const service = listenBrainzMixService({
      reader,
      account: () => account,
      refused: (p, token) => refused.push(`${p}:${token}`),
      librarySongs: async (token) => {
        listings.push(token);
        return library;
      },
      cache: cacheStore(stores.db),
      log: silentLogger,
      now: () => now,
    });
    return {
      service,
      reads,
      listings,
      refused,
      advance: (ms: number) => (now += ms),
      setLibrary: (next: JellyfinItem[]) => (library = next),
      fail: (e: ListenBrainzReadError | null) => (fail = e),
    };
  }

  it('builds the mix from recommendations and both weekly playlists, Weekly Jams first', async () => {
    const s = setup();
    const answer = await s.service.mix('u-sahil', 'jf-token');
    expect(answer.status).toBe('ready');
    if (answer.status !== 'ready') return;
    const { mix } = answer;
    expect(mix.user).toBe('lb-test');
    expect(mix.playlists.map((p) => [p.source, p.url])).toEqual([
      ['weekly-jams', `https://listenbrainz.org/playlist/${JAMS_WEEK}/`],
      ['weekly-exploration', `https://listenbrainz.org/playlist/${EXPLORATION_WEEK}/`],
    ]);
    expect(mix.inLibrary.map((x) => [x.title, x.libraryId, x.sources])).toEqual([
      ['Apricots', 'jf-apricots', ['weekly-jams']],
      ['Awake', 'jf-awake', ['recommended']],
    ]);
    // Everything else ListenBrainz named, once each, in mix order.
    expect(mix.missing.length).toBe(4 + 5 + 4 - 2);
    expect(mix.missing[0]!.sources).toEqual(['weekly-jams']);
    expect(mix.missing.at(-1)!.sources).toEqual(['weekly-exploration']);
    expect(mix.missing.find((x) => x.recordingId === POLYGHOST)?.art).toMatch(
      /^https:\/\/coverartarchive\.org\/release\//,
    );
    expect(s.listings).toEqual(['jf-token']);
  });

  it('answers from the cache for a day, re-matches daily, and asks ListenBrainz again weekly', async () => {
    const s = setup();
    await s.service.mix('u-sahil', 'jf-token');
    const firstReads = s.reads.length;
    await s.service.mix('u-sahil', 'jf-token');
    expect(s.reads.length).toBe(firstReads);
    expect(s.listings).toHaveLength(1);

    // A requested song arrived: the next day's match finds it without asking ListenBrainz.
    s.setLibrary([
      item('jf-awake', 'Awake', 'Tycho', { MusicBrainzTrack: AWAKE }),
      item('jf-apricots', 'Apricots', 'Bicep'),
      item('jf-polyghost', 'Polyghost', 'Bonobo', { MusicBrainzTrack: POLYGHOST }),
    ]);
    s.advance(LB_MATCH_TTL_MS + 1);
    const next = await s.service.mix('u-sahil', 'jf-token');
    expect(s.reads.length).toBe(firstReads);
    expect(s.listings).toHaveLength(2);
    expect(next.status === 'ready' && next.mix.inLibrary.map((x) => x.libraryId)).toContain(
      'jf-polyghost',
    );

    s.advance(LB_FETCH_TTL_MS);
    await s.service.mix('u-sahil', 'jf-token');
    expect(s.reads.length).toBeGreaterThan(firstReads);
  });

  it('builds once when two screens ask at the same time', async () => {
    const s = setup();
    const [a, b] = await Promise.all([
      s.service.mix('u-sahil', 'jf-token'),
      s.service.mix('u-sahil', 'jf-token'),
    ]);
    expect(a).toEqual(b);
    expect(s.reads.filter((r) => r === 'recommendations')).toHaveLength(1);
  });

  it('says not_connected or reconnect without asking anyone', async () => {
    const none = setup(null);
    expect(await none.service.mix('u-mom', 'jf')).toEqual({ status: 'not_connected' });
    const refused = setup('reconnect');
    expect(await refused.service.mix('u-mom', 'jf')).toEqual({ status: 'reconnect' });
    expect([...none.reads, ...refused.reads]).toEqual([]);
  });

  it('marks the account when ListenBrainz refuses the token, and caches no failure', async () => {
    const s = setup();
    s.fail(new ListenBrainzReadError('reconnect', 'ListenBrainz answered 401'));
    expect(await s.service.mix('u-sahil', 'jf')).toEqual({ status: 'reconnect' });
    expect(s.refused).toEqual(['u-sahil:tok']);
    s.fail(new ListenBrainzReadError('unreachable', 'down'));
    await expect(s.service.mix('u-sahil', 'jf')).rejects.toThrow(ListenBrainzReadError);
    s.fail(null);
    expect((await s.service.mix('u-sahil', 'jf')).status).toBe('ready');
  });

  it('keeps the rest of the mix when one playlist fails, and asks again the next day', async () => {
    let now = IN_THE_WEEK;
    const recorded = listenBrainzReader({ url: 'https://lb.test', fetch: recordedFetch().fn });
    let failExploration = true;
    let createdForCalls = 0;
    const reader: ListenBrainzReader = {
      ...recorded,
      createdFor: (...a) => (createdForCalls++, recorded.createdFor(...a)),
      playlist: (id, token) =>
        failExploration && id === EXPLORATION_WEEK
          ? Promise.reject(new ListenBrainzReadError('failed', 'ListenBrainz answered 400'))
          : recorded.playlist(id, token),
    };
    const service = listenBrainzMixService({
      reader,
      account: () => ({ user: 'lb-test', token: 't' }),
      refused: () => undefined,
      librarySongs: async () => [],
      cache: cacheStore(createStores(':memory:').db),
      log: silentLogger,
      now: () => now,
    });
    const first = await service.mix('u-sahil', 'jf');
    expect(first.status).toBe('ready');
    if (first.status !== 'ready') return;
    expect(first.mix.missing.some((x) => x.sources.includes('weekly-jams'))).toBe(true);
    expect(first.mix.missing.some((x) => x.sources.includes('weekly-exploration'))).toBe(false);
    failExploration = false;
    now += LB_MATCH_TTL_MS + 1;
    const next = await service.mix('u-sahil', 'jf');
    expect(createdForCalls).toBe(2);
    expect(
      next.status === 'ready' &&
        next.mix.missing.some((x) => x.sources.includes('weekly-exploration')),
    ).toBe(true);
  });

  it('keeps an account with nothing yet for a day only', async () => {
    let now = IN_THE_WEEK;
    let asked = 0;
    const empty = {
      recommendations: async () => (asked++, null),
      createdFor: async () => ({ playlists: [] }),
      playlist: async () => null,
      recordings: async () => ({}),
    } as ListenBrainzReader;
    const service = listenBrainzMixService({
      reader: empty,
      account: () => ({ user: 'new', token: 't' }),
      refused: () => undefined,
      librarySongs: async () => [],
      cache: cacheStore(createStores(':memory:').db),
      log: silentLogger,
      now: () => now,
    });
    const first = await service.mix('u-mom', 'jf');
    expect(first.status === 'ready' && first.mix.inLibrary.length + first.mix.missing.length).toBe(
      0,
    );
    now += LB_MATCH_TTL_MS + 1;
    await service.mix('u-mom', 'jf');
    expect(asked).toBe(2);
  });
});

describe('GET /profiles/:profile/listenbrainz-mix', () => {
  let standin: Standin;
  beforeAll(async () => {
    standin = await startStandin();
  });
  afterAll(async () => {
    await standin.close();
  });
  afterEach(() => {
    standin.reads.length = 0;
    standin.fail('listenbrainz', 0, 'down');
  });

  async function build(failLibrary = false) {
    const stores = memoryStores();
    const songs = [
      item('jf-monkeys', 'Monkeys Spinning Monkeys', 'Kevin MacLeod'),
      item('jf-awake', 'Awake', 'Tycho', { MusicBrainzTrack: AWAKE }),
    ];
    const library = {
      ...fakeLibrary().library,
      songsFor: async () => {
        if (failLibrary) throw new HttpError('jellyfin', 401, 'jellyfin answered 401 on /Items');
        return songs;
      },
    };
    const app = await buildApp({
      config: loadConfig({
        RENAISSANCE_HUB_DB: ':memory:',
        JELLYFIN_URL: 'http://jf.test',
        RENAISSANCE_HUB_SECRET: 'test-secret-that-is-long-enough',
        LISTENBRAINZ_API_URL: `${standin.url}/listenbrainz`,
      }),
      stores,
      authenticator: staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom }),
      library,
      catalogue: fakeCatalogue(),
      startRunner: false,
      libraryWaitMs: 0,
      lastfm: null,
    });
    await app.ready();
    return app;
  }
  const auth = (token = 'tok-sahil') => ({ authorization: `Bearer ${token}` });
  type App = Awaited<ReturnType<typeof build>>;
  const connect = (app: App, token = 'tok-sahil') =>
    app.inject({
      method: 'POST',
      url: '/scrobble/listenbrainz',
      headers: auth(token),
      payload: { token: STANDIN_LB_TOKEN },
    });
  const get = (app: App, profile: string, token = 'tok-sahil') =>
    app.inject({
      method: 'GET',
      url: `/profiles/${profile}/listenbrainz-mix`,
      headers: auth(token),
    });

  it('says not_connected until ListenBrainz is connected in Settings', async () => {
    const app = await build();
    const res = await get(app, sahil.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'not_connected' });
    expect(standin.reads).toEqual([]);
    await app.close();
  });

  it("answers the profile's own mix, matched to what it can see, and never the token", async () => {
    const app = await build();
    expect((await connect(app)).statusCode).toBe(200);
    const res = await get(app, sahil.id);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ready');
    expect(body.mix.user).toBe('standin-lb');
    expect(body.mix.playlists.map((p: { url: string }) => p.url)).toEqual([
      `https://listenbrainz.org/playlist/${STANDIN_JAMS_ID}/`,
      `https://listenbrainz.org/playlist/${STANDIN_EXPLORATION_ID}/`,
    ]);
    expect(body.mix.inLibrary.map((s: LbMixSong) => s.libraryId)).toEqual([
      'jf-monkeys',
      'jf-awake',
    ]);
    expect(body.mix.missing.length).toBeGreaterThan(5);
    expect(res.body).not.toContain(STANDIN_LB_TOKEN);
    // A second open is the cache.
    const reads = standin.reads.length;
    await get(app, sahil.id);
    expect(standin.reads.length).toBe(reads);
    await app.close();
  });

  it("refuses another profile's mix (403) and an unknown profile (404), admins included", async () => {
    const app = await build();
    await connect(app);
    await connect(app, 'tok-mom');
    const momAsks = await get(app, sahil.id, 'tok-mom');
    expect(momAsks.statusCode).toBe(403);
    expect(momAsks.body).not.toContain('standin-lb');
    const adminAsks = await get(app, mom.id, 'tok-sahil');
    expect(adminAsks.statusCode).toBe(403);
    expect((await get(app, 'u-nobody')).statusCode).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/profiles/${sahil.id}/listenbrainz-mix` }))
        .statusCode,
    ).toBe(401);
    expect(standin.reads).toEqual([]);
    await app.close();
  });

  it('answers 502 when ListenBrainz is down, and reconnect when it refuses the token', async () => {
    const app = await build();
    await connect(app);
    standin.fail('listenbrainz', 2, 'down');
    const down = await get(app, sahil.id);
    expect(down.statusCode).toBe(502);
    expect(down.json().error).toBe('listenbrainz_unreachable');
    standin.fail('listenbrainz', 2, 'revoked');
    const refused = await get(app, sahil.id);
    expect(refused.json()).toEqual({ status: 'reconnect' });
    const status = await app.inject({ method: 'GET', url: '/scrobble', headers: auth() });
    expect(status.json().listenbrainz.error).toBe('reconnect');
    await app.close();
  });

  it('answers 502 library_unreachable when Jellyfin fails during the match', async () => {
    const app = await build(true);
    await connect(app);
    const res = await get(app, sahil.id);
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe('library_unreachable');
    await app.close();
  });

  it('leaves a reconnected account alone when the old token is refused mid-build', async () => {
    const app = await build();
    await connect(app);
    // The service is told the old token failed; the stored one is the stand-in's.
    app.hub.scrobble.listenBrainzRefused(sahil.id, 'an-older-token');
    const status = await app.inject({ method: 'GET', url: '/scrobble', headers: auth() });
    expect(status.json().listenbrainz.error).toBeUndefined();
    app.hub.scrobble.listenBrainzRefused(sahil.id, STANDIN_LB_TOKEN);
    const after = await app.inject({ method: 'GET', url: '/scrobble', headers: auth() });
    expect(after.json().listenbrainz.error).toBe('reconnect');
    await app.close();
  });
});
