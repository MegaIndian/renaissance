import { describe, expect, it } from 'vitest';

import type { LrclibRecord } from '@renaissance/core/lrclib';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import { loadConfig } from '../src/config.js';
import type { JellyfinLibrary } from '../src/jellyfin/library.js';
import { LYRICS_MISS_TTL_MS, lrclibClient } from '../src/lyrics/service.js';
import type { LrclibClient } from '../src/lyrics/service.js';
import { HttpError } from '../src/http.js';
import { fakeCatalogue } from './fakes.js';
import { buildApp, memoryStores, mom, sahil } from './helpers.js';

const authenticator = staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom });
const auth = (token = 'tok-sahil') => ({ authorization: `Bearer ${token}` });

const carefree = { title: 'Carefree', artist: 'Kevin MacLeod', album: 'Free', duration: 201.4 };

function record(id: number, extra: Partial<LrclibRecord> = {}): LrclibRecord {
  return {
    id,
    trackName: 'Carefree',
    artistName: 'Kevin MacLeod',
    albumName: 'Free',
    duration: 201,
    instrumental: false,
    plainLyrics: 'la',
    syncedLyrics: '[00:01.00]la',
    ...extra,
  };
}

function fakeLrclib(
  answer: { exact?: LrclibRecord | null; found?: LrclibRecord[]; fail?: boolean } = {},
) {
  const calls: { kind: 'get' | 'search'; params: Record<string, string> }[] = [];
  const client: LrclibClient = {
    get: async (params) => {
      calls.push({ kind: 'get', params });
      if (answer.fail) throw new HttpError('lrclib', 500);
      return answer.exact ?? null;
    },
    search: async (params) => {
      calls.push({ kind: 'search', params });
      if (answer.fail) throw new HttpError('lrclib', 500);
      return answer.found ?? [];
    },
  };
  return { client, calls };
}

/** The caller's library: songs by id, and the tokens that asked. */
function fakeSongs(songs: Record<string, typeof carefree>, fail = false) {
  const tokens: string[] = [];
  const library = {
    configured: true,
    song: async (token: string, id: string) => {
      tokens.push(token);
      if (fail) throw new HttpError('jellyfin', 500);
      return songs[id];
    },
  } as unknown as JellyfinLibrary;
  return { library, tokens };
}

async function build(
  options: {
    lrclib?: LrclibClient;
    songs?: ReturnType<typeof fakeSongs>;
    env?: Record<string, string>;
  } = {},
) {
  const stores = memoryStores();
  const songs = options.songs ?? fakeSongs({ t1: carefree });
  const app = await buildApp({
    config: loadConfig({
      RENAISSANCE_HUB_DB: ':memory:',
      JELLYFIN_URL: 'http://jf.test',
      JELLYFIN_API_KEY: 'k',
      ...options.env,
    }),
    stores,
    authenticator,
    library: songs.library,
    catalogue: fakeCatalogue(),
    ...(options.lrclib ? { lrclib: options.lrclib } : {}),
    startRunner: false,
    tagTickMs: 0,
    discoverTickMs: 0,
  });
  await app.ready();
  return { app, stores, songs };
}

describe('GET /lyrics/:trackId', () => {
  it('needs a signed-in profile', async () => {
    const { app } = await build({ lrclib: fakeLrclib().client });
    expect((await app.inject({ url: '/lyrics/t1' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/lyrics/t1', headers: auth('nope') })).statusCode).toBe(401);
  });

  it('answers the ranked matches and lets an admin save them', async () => {
    const lrclib = fakeLrclib({
      exact: record(1),
      found: [record(1), record(2, { syncedLyrics: null }), record(3, { trackName: 'Other' })],
    });
    const { app, songs } = await build({ lrclib: lrclib.client });
    const res = await app.inject({ url: '/lyrics/t1', headers: auth() });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.canSave).toBe(true);
    expect(body.matches.map((m: { id: number }) => m.id)).toEqual([1, 2]);
    expect(body.matches[0]).toMatchObject({ synced: true, text: '[00:01.00]la' });
    // The song comes from Jellyfin with the caller's own token, never from the app.
    expect(songs.tokens).toEqual(['tok-sahil']);
    expect(lrclib.calls).toEqual([
      {
        kind: 'get',
        params: {
          track_name: 'Carefree',
          artist_name: 'Kevin MacLeod',
          album_name: 'Free',
          duration: '201',
        },
      },
      { kind: 'search', params: { track_name: 'Carefree', artist_name: 'Kevin MacLeod' } },
    ]);
  });

  it('tells a member they may not save', async () => {
    const { app } = await build({ lrclib: fakeLrclib({ exact: record(1) }).client });
    const res = await app.inject({ url: '/lyrics/t1', headers: auth('tok-mom') });
    expect(res.json()).toMatchObject({ canSave: false, matches: [{ id: 1 }] });
  });

  it('asks LrcLib once per song for the whole house, misses included', async () => {
    const lrclib = fakeLrclib();
    const { app, stores } = await build({ lrclib: lrclib.client });
    const [a, b] = await Promise.all([
      app.inject({ url: '/lyrics/t1', headers: auth() }),
      app.inject({ url: '/lyrics/t1', headers: auth('tok-mom') }),
    ]);
    expect(a.json().matches).toEqual([]);
    expect(b.json().matches).toEqual([]);
    await app.inject({ url: '/lyrics/t1', headers: auth() });
    expect(lrclib.calls).toHaveLength(2);
    // A miss is asked again after three days.
    expect(stores.cache.get('lrclib:t1', Date.now() + LYRICS_MISS_TTL_MS + 1)).toBeUndefined();
  });

  it('is a 404 for a song the caller cannot see, before LrcLib is asked', async () => {
    const lrclib = fakeLrclib({ exact: record(1) });
    const { app } = await build({ lrclib: lrclib.client });
    const res = await app.inject({ url: '/lyrics/t9', headers: auth() });
    expect(res.statusCode).toBe(404);
    expect(lrclib.calls).toEqual([]);
  });

  it('refuses an id that is not one', async () => {
    const { app } = await build({ lrclib: fakeLrclib().client });
    const res = await app.inject({ url: '/lyrics/a%20b', headers: auth() });
    expect(res.statusCode).toBe(400);
  });

  it('says which service failed and remembers nothing', async () => {
    const down = fakeLrclib({ fail: true });
    const { app, stores } = await build({ lrclib: down.client });
    const res = await app.inject({ url: '/lyrics/t1', headers: auth() });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'upstream_error', service: 'lrclib' });
    expect(stores.cache.get('lrclib:t1')).toBeUndefined();
    const jf = await build({ lrclib: fakeLrclib().client, songs: fakeSongs({}, true) });
    const res2 = await jf.app.inject({ url: '/lyrics/t1', headers: auth() });
    expect(res2.json()).toEqual({ error: 'upstream_error', service: 'jellyfin' });
  });

  it('answers what one lookup found when the other fails, without caching it', async () => {
    const half: LrclibClient = {
      get: async () => {
        throw new HttpError('lrclib', 500);
      },
      search: async () => [record(4)],
    };
    const { app, stores } = await build({ lrclib: half });
    const res = await app.inject({ url: '/lyrics/t1', headers: auth() });
    expect(res.json().matches.map((m: { id: number }) => m.id)).toEqual([4]);
    expect(stores.cache.get('lrclib:t1')).toBeUndefined();
  });

  it('is a failure, not a cached miss, when one lookup fails and the other finds nothing', async () => {
    const half: LrclibClient = {
      get: async () => null,
      search: async () => {
        throw new HttpError('lrclib', 429);
      },
    };
    const { app, stores } = await build({ lrclib: half });
    const res = await app.inject({ url: '/lyrics/t1', headers: auth() });
    expect(res.statusCode).toBe(502);
    expect(stores.cache.get('lrclib:t1')).toBeUndefined();
  });

  it('is off for the house with RENAISSANCE_LRCLIB_URL=off', async () => {
    const { app } = await build({ env: { RENAISSANCE_LRCLIB_URL: 'off' } });
    const res = await app.inject({ url: '/lyrics/t1', headers: auth() });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'lrclib_off' });
  });
});

describe('lrclibClient', () => {
  it('names the app, reads a 404 as no match, and validates the answers', async () => {
    const seen: { url: string; agent: string | null }[] = [];
    const client = lrclibClient({
      url: 'https://lrclib.test',
      version: '1.2.3',
      fetch: async (input, init) => {
        const url = String(input);
        seen.push({ url, agent: new Headers(init?.headers).get('user-agent') });
        if (url.includes('/api/get')) return new Response('{"code":404}', { status: 404 });
        if (url.includes('bad')) return new Response('{"nope":1}', { status: 200 });
        return new Response(JSON.stringify([record(1)]), { status: 200 });
      },
    });
    expect(await client.get({ track_name: 'Carefree' })).toBeNull();
    expect(await client.search({ track_name: 'Carefree' })).toEqual([record(1)]);
    await expect(client.search({ track_name: 'bad' })).rejects.toBeInstanceOf(HttpError);
    expect(seen[0]?.url).toBe('https://lrclib.test/api/get?track_name=Carefree');
    expect(seen[0]?.agent).toBe('Renaissance/1.2.3 (https://github.com/MegaIndian/renaissance)');
  });

  it('reads one record from /api/get', async () => {
    const client = lrclibClient({
      url: 'https://lrclib.test',
      version: '1',
      fetch: async () => new Response(JSON.stringify(record(7)), { status: 200 }),
    });
    expect(await client.get({})).toMatchObject({ id: 7 });
  });
});

describe('the lyrics config', () => {
  it('defaults to lrclib.net and can be turned off', () => {
    expect(loadConfig({}).lrclibUrl).toBe('https://lrclib.net');
    expect(loadConfig({ RENAISSANCE_LRCLIB_URL: 'http://127.0.0.1:9999/' }).lrclibUrl).toBe(
      'http://127.0.0.1:9999',
    );
    expect(loadConfig({ RENAISSANCE_LRCLIB_URL: 'OFF' }).lrclibUrl).toBeUndefined();
  });
});
