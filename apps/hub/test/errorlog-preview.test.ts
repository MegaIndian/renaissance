import { describe, expect, it } from 'vitest';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import type { DeezerClient, DeezerTrack } from '../src/catalogue/deezer.js';
import { loadConfig } from '../src/config.js';
import { previewExpiry } from '../src/routes/preview.js';
import { fakeCatalogue, fakeLibrary } from './fakes.js';
import { buildApp, memoryStores, sahil } from './helpers.js';

const fresh = (id: number, expSeconds: number): DeezerTrack => ({
  id,
  title: `Song ${id}`,
  duration: 200,
  preview: `https://cdnt-preview.dzcdn.net/p${id}.mp3?hdnea=exp=${expSeconds}~acl=x~hmac=y`,
  artist: { id: 1, name: 'Someone' },
  album: { id: 2, title: 'Album' },
});

async function app(track: (id: number) => Promise<DeezerTrack | null | undefined>) {
  const stores = memoryStores();
  const calls: number[] = [];
  const deezer = {
    track: async (id: number) => (calls.push(id), track(id)),
    chart: async () => [],
  } as unknown as DeezerClient;
  const built = await buildApp({
    config: loadConfig({
      RENAISSANCE_HUB_DB: ':memory:',
      JELLYFIN_URL: 'http://jf.test',
      JELLYFIN_API_KEY: 'k',
    }),
    stores,
    authenticator: staticAuthenticator({ 'tok-sahil': sahil }),
    library: fakeLibrary().library,
    catalogue: fakeCatalogue(),
    deezer,
    libraryWaitMs: 0,
    startRunner: false,
  });
  await built.ready();
  return { app: built, stores, calls };
}

describe('GET /preview/:id (Deezer links expire after 15 minutes)', () => {
  it('reads the expiry out of a Deezer link', () => {
    expect(previewExpiry('https://x/p.mp3?hdnea=exp=1796531356~acl=a')).toBe(1796531356000);
    expect(previewExpiry('https://cdn.test/p1.mp3')).toBeUndefined();
  });

  it('redirects to a fresh link, reuses it while it lasts, and needs no sign-in', async () => {
    const exp = Math.floor(Date.now() / 1000) + 15 * 60;
    const { app: hub, calls } = await app(async (id) => fresh(id, exp));
    const first = await hub.inject({ method: 'GET', url: '/preview/42' });
    expect(first.statusCode).toBe(302);
    expect(first.headers.location).toContain(`p42.mp3?hdnea=exp=${exp}`);
    const second = await hub.inject({ method: 'GET', url: '/preview/42' });
    expect(second.statusCode).toBe(302);
    expect(calls).toEqual([42]);
    expect((await hub.inject({ method: 'GET', url: '/preview/abc' })).statusCode).toBe(400);
  });

  it('answers 404 when Deezer has no preview, asks once per 10 minutes, and keeps it out of the error log', async () => {
    let asked = 0;
    const { app: hub, stores } = await app(async () => {
      asked += 1;
      return null; // Deezer answered: no such song
    });
    expect((await hub.inject({ method: 'GET', url: '/preview/7' })).statusCode).toBe(404);
    expect((await hub.inject({ method: 'GET', url: '/preview/7' })).statusCode).toBe(404);
    expect(asked).toBe(1);
    // Anyone may ask for any id: a miss must not push real problems out of the log.
    expect(stores.errors.list()).toEqual([]);
  });
});

describe('/log (the error log)', () => {
  it('keeps what the player reports, with who, and reads it back newest first', async () => {
    const { app: hub } = await app(async () => undefined);
    const auth = { authorization: 'Bearer tok-sahil' };
    const entry = {
      at: new Date().toISOString(),
      kind: 'sample',
      message: 'a sample would not play',
      detail: { song: 'RAPSTAR — Polo G' },
    };
    expect(
      (await hub.inject({ method: 'POST', url: '/log', payload: { entries: [entry] } })).statusCode,
    ).toBe(401);
    expect(
      (await hub.inject({ method: 'POST', url: '/log', headers: auth, payload: { entries: [] } }))
        .statusCode,
    ).toBe(400);
    const posted = await hub.inject({
      method: 'POST',
      url: '/log',
      headers: auth,
      payload: { entries: [entry], page: '/discover', build: 'abc123' },
    });
    expect(posted.statusCode).toBe(204);
    const read = await hub.inject({ method: 'GET', url: '/log', headers: auth });
    expect(read.statusCode).toBe(200);
    const rows = read.json();
    expect(rows[0]).toMatchObject({
      source: 'web',
      kind: 'sample',
      who: 'Sahil',
      message: 'a sample would not play',
      detail: { song: 'RAPSTAR — Polo G', page: '/discover', build: 'abc123' },
    });
  });
});

describe('GET /preview/:id when Deezer fails', () => {
  it('a failed call is not remembered as "no preview"', async () => {
    let asked = 0;
    const { app: hub } = await app(async () => {
      asked += 1;
      return undefined; // timeout or 5xx
    });
    expect((await hub.inject({ method: 'GET', url: '/preview/8' })).statusCode).toBe(502);
    expect((await hub.inject({ method: 'GET', url: '/preview/8' })).statusCode).toBe(502);
    expect(asked).toBe(2);
  });
});
