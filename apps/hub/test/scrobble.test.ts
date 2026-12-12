import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScrobbleSong } from '@renaissance/core/scrobble';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import { loadConfig } from '../src/config.js';
import { recordingLogger } from '../src/log.js';
import { lastfmClient, lastfmErrorKind, lastfmSignature } from '../src/scrobble/lastfm.js';
import { listenBrainzClient } from '../src/scrobble/listenbrainz.js';
import { createSealer, hubSealer, keyFilePath, lazySealer } from '../src/scrobble/sealer.js';
import { MAX_AGE_S, retryDelay, scrobbleService } from '../src/scrobble/service.js';
import { scrobbleStore } from '../src/scrobble/store.js';
import { fakeCatalogue, fakeLibrary } from './fakes.js';
import { buildApp, memoryStores, mom, sahil } from './helpers.js';
import {
  approveLastfm,
  STANDIN_API_KEY,
  STANDIN_API_SECRET,
  STANDIN_LB_TOKEN,
  startStandin,
} from './scrobble-standin.js';
import type { Standin } from './scrobble-standin.js';

const authenticator = staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom });
const auth = (token = 'tok-sahil') => ({ authorization: `Bearer ${token}` });
const APP = 'http://localhost:5173';

const fireman: ScrobbleSong = {
  id: 'jf-fireman',
  title: 'Fireman',
  artist: 'Lil Wayne',
  album: 'Tha Carter II',
  duration: 200,
};

let standin: Standin;
beforeAll(async () => {
  standin = await startStandin();
});
afterAll(async () => {
  await standin.close();
});
afterEach(() => {
  standin.received.length = 0;
  standin.fail('lastfm', 0, 'down');
  standin.fail('listenbrainz', 0, 'down');
});

async function build(env: Record<string, string> = {}, lastfmOn = true) {
  const stores = memoryStores();
  const log = recordingLogger();
  const app = await buildApp({
    config: loadConfig({
      RENAISSANCE_HUB_DB: ':memory:',
      JELLYFIN_URL: 'http://jf.test',
      RENAISSANCE_HUB_SECRET: 'test-secret-that-is-long-enough',
      LISTENBRAINZ_API_URL: `${standin.url}/listenbrainz`,
      ...(lastfmOn
        ? {
            LASTFM_API_KEY: STANDIN_API_KEY,
            LASTFM_API_SECRET: STANDIN_API_SECRET,
            LASTFM_API_URL: `${standin.url}/lastfm/2.0/`,
            LASTFM_AUTH_URL: `${standin.url}/lastfm/auth/`,
          }
        : {}),
      ...env,
    }),
    stores,
    authenticator,
    library: fakeLibrary().library,
    catalogue: fakeCatalogue(),
    startRunner: false,
    libraryWaitMs: 0,
  });
  await app.ready();
  const scrobble = app.hub.scrobble;
  return { app, stores, scrobble, log };
}

type App = Awaited<ReturnType<typeof build>>['app'];

async function connectLastfm(app: App, token = 'tok-sahil') {
  const start = await app.inject({
    method: 'POST',
    url: '/scrobble/lastfm/connect',
    headers: auth(token),
    payload: { callback: `${APP}/settings?scrobble=lastfm` },
  });
  expect(start.statusCode).toBe(200);
  const back = await approveLastfm(start.json().url);
  return app.inject({
    method: 'POST',
    url: '/scrobble/lastfm/session',
    headers: auth(token),
    payload: {
      token: back.searchParams.get('token'),
      state: back.searchParams.get('state'),
    },
  });
}

async function connectListenBrainz(app: App, token = 'tok-sahil') {
  return app.inject({
    method: 'POST',
    url: '/scrobble/listenbrainz',
    headers: auth(token),
    payload: { token: STANDIN_LB_TOKEN },
  });
}

const nowS = () => Math.floor(Date.now() / 1000);
const listen = (app: App, overrides: Record<string, unknown> = {}, token = 'tok-sahil') =>
  app.inject({
    method: 'POST',
    url: '/scrobble/listen',
    headers: auth(token),
    payload: { song: fireman, listenedAt: nowS() - 120, played: 110, ...overrides },
  });

describe('Last.fm signing', () => {
  it('signs sorted parameters with the secret, leaving out format and callback', () => {
    const params = { method: 'auth.getSession', api_key: 'xxx', token: 'yyy', format: 'json' };
    expect(lastfmSignature(params, 'ilovecher')).toBe(
      createHash('md5').update('api_keyxxxmethodauth.getSessiontokenyyyilovecher').digest('hex'),
    );
    expect(lastfmSignature({ ...params, callback: 'x' }, 'ilovecher')).toBe(
      lastfmSignature(params, 'ilovecher'),
    );
  });

  it('signs the UTF-8 bytes of names in any script', () => {
    const params = { 'artist[0]': 'પંકજ ઉધાસ', 'track[0]': 'Chitthi Aayi Hai' };
    expect(lastfmSignature(params, 's')).toBe(
      createHash('md5')
        .update(Buffer.from('artist[0]પંકજ ઉધાસtrack[0]Chitthi Aayi Hais', 'utf8'))
        .digest('hex'),
    );
  });

  it('is accepted by the stand-in, which checks signatures, and refused with the wrong secret', async () => {
    const right = lastfmClient({
      apiKey: STANDIN_API_KEY,
      apiSecret: STANDIN_API_SECRET,
      apiUrl: `${standin.url}/lastfm/2.0/`,
      authUrl: `${standin.url}/lastfm/auth/`,
    });
    const back = await approveLastfm(right.authUrl('http://app.test/settings'));
    const session = await right.getSession(back.searchParams.get('token')!);
    expect(session.name).toBe('standin-user');
    expect(await right.scrobble(session.key, fireman, nowS())).toBe('accepted');

    const wrong = lastfmClient({
      apiKey: STANDIN_API_KEY,
      apiSecret: 'not-the-secret',
      apiUrl: `${standin.url}/lastfm/2.0/`,
      authUrl: `${standin.url}/lastfm/auth/`,
    });
    await expect(wrong.scrobble(session.key, fireman, nowS())).rejects.toMatchObject({
      code: 'hub_config',
    });
  });

  it('maps Last.fm error codes to what the queue does', () => {
    expect(lastfmErrorKind(9)).toBe('reconnect');
    expect(lastfmErrorKind(16)).toBe('unreachable');
    expect(lastfmErrorKind(11)).toBe('unreachable');
    expect(lastfmErrorKind(29)).toBe('rate_limited');
    expect(lastfmErrorKind(6)).toBe('rejected');
    expect(lastfmErrorKind(8)).toBe('failed');
    // The hub's own key or secret: neither the person's fault nor a reason to drop anything.
    expect(lastfmErrorKind(10)).toBe('hub_config');
    expect(lastfmErrorKind(13)).toBe('hub_config');
    expect(lastfmErrorKind(26)).toBe('hub_config');
  });

  it('says unreachable when nothing answers', async () => {
    const client = lastfmClient({
      apiKey: 'k',
      apiSecret: 's',
      apiUrl: 'http://127.0.0.1:1/2.0/',
      authUrl: 'http://127.0.0.1:1/auth/',
      timeoutMs: 2000,
    });
    await expect(client.updateNowPlaying('sk', fireman)).rejects.toMatchObject({
      code: 'unreachable',
    });
  });
});

describe('a service that stalls', () => {
  it('times out a body that never finishes, so the queue is never stuck', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"scrob');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      const fm = lastfmClient({
        apiKey: 'k',
        apiSecret: 's',
        apiUrl: `http://127.0.0.1:${port}/2.0/`,
        authUrl: `http://127.0.0.1:${port}/auth/`,
        timeoutMs: 200,
      });
      await expect(fm.scrobble('sk', fireman, 1)).rejects.toMatchObject({ code: 'unreachable' });
      const lb = listenBrainzClient({ url: `http://127.0.0.1:${port}`, timeoutMs: 200 });
      await expect(lb.listen('t', fireman, 1)).rejects.toMatchObject({ code: 'unreachable' });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('ListenBrainz client', () => {
  it('validates a token and submits listens with the Token header', async () => {
    const client = listenBrainzClient({ url: `${standin.url}/listenbrainz/` });
    expect(await client.validate(STANDIN_LB_TOKEN)).toBe('standin-lb');
    expect(await client.validate('wrong')).toBeNull();
    await client.playingNow(STANDIN_LB_TOKEN, fireman);
    await client.listen(STANDIN_LB_TOKEN, fireman, 1_700_000_000);
    expect(standin.received.map((r) => r.kind)).toEqual(['now_playing', 'scrobble']);
    await expect(client.listen('wrong', fireman, 1)).rejects.toMatchObject({ code: 'reconnect' });
  });
});

describe('credential sealing', () => {
  it('round-trips, and does not open for another profile or another key', () => {
    const sealer = createSealer('one-secret');
    const sealed = sealer.seal('session-key', 'u-sahil:lastfm');
    expect(sealed).not.toContain('session-key');
    expect(sealer.open(sealed, 'u-sahil:lastfm')).toBe('session-key');
    expect(sealer.open(sealed, 'u-mom:lastfm')).toBeNull();
    expect(createSealer('another').open(sealed, 'u-sahil:lastfm')).toBeNull();
    expect(sealer.open('v1:junk', 'u-sahil:lastfm')).toBeNull();
    expect(sealer.open('plain', 'u-sahil:lastfm')).toBeNull();
  });

  it('makes a key file beside the database once, and only when first used', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-seal-'));
    try {
      const db = join(dir, 'data', 'hub.sqlite');
      const lazy = lazySealer(() => hubSealer(undefined, db));
      expect(existsSync(keyFilePath(db))).toBe(false);
      const sealed = lazy.seal('x', 'c');
      expect(existsSync(keyFilePath(db))).toBe(true);
      const key = readFileSync(keyFilePath(db), 'utf8');
      // A restart reads the same key and opens what was sealed before.
      expect(hubSealer(undefined, db).open(sealed, 'c')).toBe('x');
      expect(readFileSync(keyFilePath(db), 'utf8')).toBe(key);
      if (process.platform !== 'win32') expect(statSync(keyFilePath(db)).mode & 0o077).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe('/scrobble routes', () => {
  it('needs a signed-in profile on every route', async () => {
    const { app } = await build();
    const routes: [string, string][] = [
      ['GET', '/scrobble'],
      ['POST', '/scrobble/settings'],
      ['POST', '/scrobble/lastfm/connect'],
      ['POST', '/scrobble/lastfm/session'],
      ['POST', '/scrobble/listenbrainz'],
      ['DELETE', '/scrobble/lastfm'],
      ['POST', '/scrobble/now-playing'],
      ['POST', '/scrobble/listen'],
    ];
    for (const [method, url] of routes) {
      const res = await app.inject({ method: method as 'GET', url, payload: {} });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      const bad = await app.inject({ method: method as 'GET', url, headers: auth('nope') });
      expect(bad.statusCode, `${method} ${url}`).toBe(401);
    }
    await app.close();
  });

  it('says Last.fm is not offered when the hub has no API key, and refuses to connect', async () => {
    const { app } = await build({}, false);
    const status = await app.inject({ url: '/scrobble', headers: auth() });
    expect(status.json()).toMatchObject({
      enabled: true,
      lastfm: { available: false, connected: false },
      listenbrainz: { connected: false },
      queued: 0,
    });
    const connect = await app.inject({
      method: 'POST',
      url: '/scrobble/lastfm/connect',
      headers: auth(),
      payload: { callback: `${APP}/settings` },
    });
    expect(connect.statusCode).toBe(409);
    expect(connect.json().error).toBe('lastfm_not_configured');
    await app.close();
  });

  it('connects Last.fm through the web auth flow; the secret and session key never reach the browser', async () => {
    const { app, stores } = await build();
    const start = await app.inject({
      method: 'POST',
      url: '/scrobble/lastfm/connect',
      headers: auth(),
      payload: { callback: `${APP}/settings?scrobble=lastfm` },
    });
    const url = new URL(start.json().url);
    expect(url.searchParams.get('api_key')).toBe(STANDIN_API_KEY);
    expect(start.body).not.toContain(STANDIN_API_SECRET);
    expect(new URL(url.searchParams.get('cb')!).searchParams.get('state')).toMatch(
      /^[0-9a-f]{32}$/,
    );

    const back = await approveLastfm(start.json().url);
    const done = await app.inject({
      method: 'POST',
      url: '/scrobble/lastfm/session',
      headers: auth(),
      payload: { token: back.searchParams.get('token'), state: back.searchParams.get('state') },
    });
    expect(done.statusCode).toBe(200);
    expect(done.json().lastfm).toMatchObject({ connected: true, user: 'standin-user' });
    expect(done.body).not.toMatch(/standin-sk-|standin-secret/);
    // At rest the session key is sealed, never in the clear.
    const row = stores.db
      .prepare("SELECT credential FROM scrobble_accounts WHERE service = 'lastfm'")
      .get() as { credential: string };
    expect(row.credential.startsWith('v1:')).toBe(true);
    expect(row.credential).not.toContain('standin-sk-');
    await app.close();
  });

  it("refuses a Last.fm return with a wrong, reused or other profile's state", async () => {
    const { app } = await build();
    const start = await app.inject({
      method: 'POST',
      url: '/scrobble/lastfm/connect',
      headers: auth(),
      payload: { callback: `${APP}/settings` },
    });
    const back = await approveLastfm(start.json().url);
    const payload = {
      token: back.searchParams.get('token'),
      state: back.searchParams.get('state'),
    };
    // Mom cannot finish Sahil's connection (a link he was sent cannot connect her either way).
    const other = await app.inject({
      method: 'POST',
      url: '/scrobble/lastfm/session',
      headers: auth('tok-mom'),
      payload,
    });
    expect(other.statusCode).toBe(400);
    expect(other.json().error).toBe('lastfm_state');
    const wrong = await app.inject({
      method: 'POST',
      url: '/scrobble/lastfm/session',
      headers: auth(),
      payload: { ...payload, state: 'f'.repeat(32) },
    });
    expect(wrong.statusCode).toBe(400);
    // The wrong try used the state up: the right one no longer works either.
    const reused = await app.inject({
      method: 'POST',
      url: '/scrobble/lastfm/session',
      headers: auth(),
      payload,
    });
    expect(reused.statusCode).toBe(400);
    await app.close();
  });

  it('only sends Last.fm back to a page of this app', async () => {
    const { app } = await build();
    const res = await app.inject({
      method: 'POST',
      url: '/scrobble/lastfm/connect',
      headers: auth(),
      payload: { callback: 'https://evil.example/steal' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('callback_not_allowed');
    const js = await app.inject({
      method: 'POST',
      url: '/scrobble/lastfm/connect',
      headers: auth(),
      payload: { callback: 'javascript:alert(1)' },
    });
    expect(js.statusCode).toBe(400);
    await app.close();
  });

  it('connects ListenBrainz with a token kept on the hub and never answered back', async () => {
    const { app, stores } = await build();
    const bad = await app.inject({
      method: 'POST',
      url: '/scrobble/listenbrainz',
      headers: auth(),
      payload: { token: 'not-a-token' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('listenbrainz_token');
    // A token ListenBrainz refuses outright is the token's fault, not "did not answer".
    standin.fail('listenbrainz', 1, 'revoked');
    const refused = await app.inject({
      method: 'POST',
      url: '/scrobble/listenbrainz',
      headers: auth(),
      payload: { token: 'not-a-token' },
    });
    expect(refused.json().error).toBe('listenbrainz_token');
    standin.fail('listenbrainz', 0, 'down');
    const good = await connectListenBrainz(app);
    expect(good.statusCode).toBe(200);
    expect(good.json().listenbrainz).toMatchObject({ connected: true, user: 'standin-lb' });
    const status = await app.inject({ url: '/scrobble', headers: auth() });
    expect(status.body).not.toContain(STANDIN_LB_TOKEN);
    const raw = JSON.stringify(stores.db.prepare('SELECT * FROM scrobble_accounts').all());
    expect(raw).not.toContain(STANDIN_LB_TOKEN);
    await app.close();
  });

  it('keeps each profile to its own connections, switch and queue', async () => {
    const { app, scrobble } = await build();
    await connectListenBrainz(app);
    expect((await listen(app)).json().result).toBe('queued');
    await scrobble.flush();
    const momStatus = await app.inject({ url: '/scrobble', headers: auth('tok-mom') });
    expect(momStatus.json()).toMatchObject({
      listenbrainz: { connected: false },
      queued: 0,
    });
    // Mom has nothing connected: her listens go nowhere, and her disconnect touches nothing of his.
    expect((await listen(app, {}, 'tok-mom')).json().result).toBe('off');
    await app.inject({ method: 'DELETE', url: '/scrobble/listenbrainz', headers: auth('tok-mom') });
    const mine = await app.inject({ url: '/scrobble', headers: auth() });
    expect(mine.json().listenbrainz).toMatchObject({ connected: true });
    expect(mine.json().listenbrainz.lastScrobble).toBe('Fireman — Lil Wayne');
    await app.close();
  });

  it('sends now playing to every connected service without making the player wait', async () => {
    const { app } = await build();
    await connectLastfm(app);
    await connectListenBrainz(app);
    const res = await app.inject({
      method: 'POST',
      url: '/scrobble/now-playing',
      headers: auth(),
      payload: { song: fireman },
    });
    expect(res.statusCode).toBe(204);
    await expect.poll(() => standin.received.length).toBe(2);
    expect(standin.received.every((r) => r.kind === 'now_playing')).toBe(true);
    await app.close();
  });

  it('queues a listen for each service and sends it, once', async () => {
    const { app, scrobble } = await build();
    await connectLastfm(app);
    await connectListenBrainz(app);
    const at = nowS() - 150;
    const first = await listen(app, { listenedAt: at });
    expect(first.statusCode).toBe(202);
    await scrobble.flush();
    expect(standin.received.filter((r) => r.kind === 'scrobble')).toHaveLength(2);
    expect(standin.received[0]).toMatchObject({ title: 'Fireman', timestamp: at });
    // The same play again (a retry, a second tab a few seconds apart) is not counted twice.
    expect((await listen(app, { listenedAt: at })).json().result).toBe('duplicate');
    expect((await listen(app, { listenedAt: at + 10 })).json().result).toBe('duplicate');
    await scrobble.flush();
    expect(standin.received.filter((r) => r.kind === 'scrobble')).toHaveLength(2);
    // A later play of the same song is a new scrobble.
    expect((await listen(app, { listenedAt: at + 200 })).json().result).toBe('queued');
    await scrobble.flush();
    const status = (await app.inject({ url: '/scrobble', headers: auth() })).json();
    expect(status.lastfm.lastScrobbleAt).toBeTruthy();
    await app.close();
  });

  it('skips plays that do not meet the rule, and everything while switched off', async () => {
    const { app } = await build();
    await connectListenBrainz(app);
    expect((await listen(app, { played: 50 })).json().result).toBe('skipped');
    expect(
      (await listen(app, { song: { ...fireman, duration: 30 }, played: 30 })).json().result,
    ).toBe('skipped');
    expect((await listen(app, { listenedAt: nowS() + 3600 })).json().result).toBe('skipped');
    expect((await listen(app, { listenedAt: nowS() - MAX_AGE_S - 60 })).json().result).toBe(
      'skipped',
    );
    const off = await app.inject({
      method: 'POST',
      url: '/scrobble/settings',
      headers: auth(),
      payload: { enabled: false },
    });
    expect(off.json().enabled).toBe(false);
    expect((await listen(app)).json().result).toBe('off');
    await app.inject({
      method: 'POST',
      url: '/scrobble/now-playing',
      headers: auth(),
      payload: { song: fireman },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(standin.received).toHaveLength(0);
    await app.close();
  });

  it('rejects bad bodies and unknown services', async () => {
    const { app } = await build();
    const bad = await app.inject({
      method: 'POST',
      url: '/scrobble/listen',
      headers: auth(),
      payload: { song: { id: 'x' } },
    });
    expect(bad.statusCode).toBe(400);
    const unknown = await app.inject({
      method: 'DELETE',
      url: '/scrobble/spotify',
      headers: auth(),
    });
    expect(unknown.statusCode).toBe(404);
    await app.close();
  });

  it("disconnecting drops that service's queue and keeps nothing of the credential", async () => {
    const { app, stores } = await build();
    await connectListenBrainz(app);
    standin.fail('listenbrainz', 5, 'down');
    await listen(app);
    await app.hub.scrobble.flush();
    expect(app.hub.scrobble.status(sahil.id).queued).toBe(1);
    const res = await app.inject({
      method: 'DELETE',
      url: '/scrobble/listenbrainz',
      headers: auth(),
    });
    expect(res.json()).toMatchObject({ listenbrainz: { connected: false }, queued: 0 });
    expect(stores.db.prepare('SELECT COUNT(*) AS n FROM scrobble_accounts').get()).toEqual({
      n: 0,
    });
    await app.close();
  });
});

describe('the scrobble queue', () => {
  function service(now: { t: number }) {
    const stores = memoryStores();
    const log = recordingLogger();
    const sealer = createSealer('s');
    const svc = scrobbleService({
      store: scrobbleStore(stores.db),
      sealer,
      cache: stores.cache,
      lastfm: lastfmClient({
        apiKey: STANDIN_API_KEY,
        apiSecret: STANDIN_API_SECRET,
        apiUrl: `${standin.url}/lastfm/2.0/`,
        authUrl: `${standin.url}/lastfm/auth/`,
      }),
      listenbrainz: listenBrainzClient({ url: `${standin.url}/listenbrainz` }),
      log,
      now: () => now.t,
    });
    return { svc, stores, log };
  }
  const due = (stores: ReturnType<typeof memoryStores>) =>
    stores.db.prepare('SELECT attempts, next_attempt_at, last_error FROM scrobble_queue').all() as {
      attempts: number;
      next_attempt_at: number;
      last_error: string | null;
    }[];

  it('backs off from a minute, doubling, to at most six hours', () => {
    expect(retryDelay(0)).toBe(60_000);
    expect(retryDelay(1)).toBe(120_000);
    expect(retryDelay(3)).toBe(480_000);
    expect(retryDelay(20)).toBe(6 * 60 * 60_000);
  });

  it('keeps a scrobble when the service is down and sends it on a later pass', async () => {
    const now = { t: Date.now() };
    const { svc, stores, log } = service(now);
    await svc.listenBrainzConnect(sahil.id, STANDIN_LB_TOKEN);
    await svc.flush();
    standin.fail('listenbrainz', 2, 'down');
    expect(
      svc.listen(sahil.id, {
        song: fireman,
        listenedAt: Math.floor(now.t / 1000) - 100,
        played: 100,
      }),
    ).toBe('queued');
    await svc.flush();
    expect(due(stores)).toEqual([
      { attempts: 1, next_attempt_at: now.t + 60_000, last_error: 'unreachable' },
    ]);
    expect(svc.status(sahil.id).listenbrainz.error).toBe('unreachable');
    expect(log.lines.join('\n')).not.toContain(STANDIN_LB_TOKEN);
    // Not due yet: nothing is sent.
    await svc.flush();
    expect(due(stores)[0]!.attempts).toBe(1);
    now.t += 60_000;
    await svc.flush();
    expect(due(stores)[0]).toMatchObject({ attempts: 2, next_attempt_at: now.t + 120_000 });
    now.t += 120_000;
    await svc.flush();
    expect(due(stores)).toEqual([]);
    expect(standin.received.filter((r) => r.kind === 'scrobble')).toHaveLength(1);
    const status = svc.status(sahil.id);
    expect(status.listenbrainz.error).toBeUndefined();
    expect(status.queued).toBe(0);
  });

  it('holds the queue when the service no longer accepts the connection, until it is connected again', async () => {
    const now = { t: Date.now() };
    const { svc, stores } = service(now);
    const back = await approveLastfm(svc.lastfmConnectUrl(sahil.id, `${APP}/settings`));
    await svc.lastfmSession(
      sahil.id,
      back.searchParams.get('token')!,
      back.searchParams.get('state')!,
    );
    await svc.flush();
    standin.revokeSessions();
    const at = Math.floor(now.t / 1000) - 100;
    svc.listen(sahil.id, { song: fireman, listenedAt: at, played: 100 });
    svc.listen(sahil.id, { song: { ...fireman, id: 'other' }, listenedAt: at + 1, played: 100 });
    await svc.flush();
    expect(svc.status(sahil.id).lastfm.error).toBe('reconnect');
    expect(svc.status(sahil.id).queued).toBe(2);
    // Held: a pass a day later still sends nothing and does not ask Last.fm again.
    now.t += 24 * 60 * 60_000;
    await svc.flush();
    expect(standin.received).toHaveLength(0);
    // Connected again: the held rows go.
    const again = await approveLastfm(svc.lastfmConnectUrl(sahil.id, `${APP}/settings`));
    await svc.lastfmSession(
      sahil.id,
      again.searchParams.get('token')!,
      again.searchParams.get('state')!,
    );
    await svc.flush();
    expect(standin.received.filter((r) => r.kind === 'scrobble')).toHaveLength(2);
    expect(svc.status(sahil.id)).toMatchObject({ queued: 0, lastfm: { connected: true } });
    expect(svc.status(sahil.id).lastfm.error).toBeUndefined();
    expect(due(stores)).toEqual([]);
  });

  it('one failure leaves the rest of the queue due, not held', async () => {
    const now = { t: Date.now() };
    const { svc, stores } = service(now);
    await svc.listenBrainzConnect(sahil.id, STANDIN_LB_TOKEN);
    await svc.flush();
    const at = Math.floor(now.t / 1000) - 300;
    standin.fail('listenbrainz', 1, 'down');
    // Straight into the table, so one pass meets all three.
    for (const id of ['a', 'b', 'c'])
      scrobbleStore(stores.db).enqueue(sahil.id, 'listenbrainz', { ...fireman, id }, at, now.t);
    await svc.flush();
    const rows = due(stores);
    expect(rows).toHaveLength(3);
    // Only the row that failed waits a minute; the others are still due now, never held for a year.
    expect(rows.filter((r) => r.next_attempt_at > now.t + 24 * 60 * 60_000)).toHaveLength(0);
    expect(rows.filter((r) => r.attempts === 1)).toHaveLength(1);
    now.t += 60_000;
    await svc.flush();
    expect(due(stores)).toEqual([]);
    expect(standin.received.filter((r) => r.kind === 'scrobble')).toHaveLength(3);
  });

  it("keeps the queue when Last.fm refuses the hub's own key, and says so", async () => {
    const now = { t: Date.now() };
    const { svc, stores, log } = service(now);
    const back = await approveLastfm(svc.lastfmConnectUrl(sahil.id, `${APP}/settings`));
    await svc.lastfmSession(
      sahil.id,
      back.searchParams.get('token')!,
      back.searchParams.get('state')!,
    );
    await svc.flush();
    const broken = scrobbleService({
      store: scrobbleStore(stores.db),
      sealer: createSealer('s'),
      cache: stores.cache,
      lastfm: lastfmClient({
        apiKey: STANDIN_API_KEY,
        apiSecret: 'mistyped-secret',
        apiUrl: `${standin.url}/lastfm/2.0/`,
        authUrl: `${standin.url}/lastfm/auth/`,
      }),
      listenbrainz: listenBrainzClient({ url: `${standin.url}/listenbrainz` }),
      log,
      now: () => now.t,
    });
    broken.listen(sahil.id, {
      song: fireman,
      listenedAt: Math.floor(now.t / 1000) - 100,
      played: 100,
    });
    await broken.flush();
    expect(broken.status(sahil.id).lastfm.error).toBe('hub_config');
    expect(broken.status(sahil.id).queued).toBe(1);
    expect(log.lines.some((l) => l.startsWith('error') && l.includes("hub's own lastfm key"))).toBe(
      true,
    );
    // Fixed: the kept scrobble goes on the next due pass.
    now.t += 60_000;
    await svc.flush();
    expect(svc.status(sahil.id).queued).toBe(0);
  });

  it('leaves Last.fm rows due while the hub has no Last.fm keys, and sends them once it has', async () => {
    const now = { t: Date.now() };
    const { svc, stores } = service(now);
    const back = await approveLastfm(svc.lastfmConnectUrl(sahil.id, `${APP}/settings`));
    await svc.lastfmSession(
      sahil.id,
      back.searchParams.get('token')!,
      back.searchParams.get('state')!,
    );
    svc.listen(sahil.id, {
      song: fireman,
      listenedAt: Math.floor(now.t / 1000) - 100,
      played: 100,
    });
    // The listen's own pass may already have sent it; queue another for the keyless hub.
    await svc.flush();
    const keyless = scrobbleService({
      store: scrobbleStore(stores.db),
      sealer: createSealer('s'),
      cache: stores.cache,
      listenbrainz: listenBrainzClient({ url: `${standin.url}/listenbrainz` }),
      log: recordingLogger(),
      now: () => now.t,
    });
    scrobbleStore(stores.db).enqueue(
      sahil.id,
      'lastfm',
      { ...fireman, id: 'later' },
      Math.floor(now.t / 1000) - 50,
      now.t,
    );
    await keyless.flush();
    expect(due(stores)).toEqual([{ attempts: 0, next_attempt_at: now.t, last_error: null }]);
    await svc.flush();
    expect(due(stores)).toEqual([]);
  });

  it('accepts a listen measured a fraction under half a song of fractional length', async () => {
    const now = { t: Date.now() };
    const { svc } = service(now);
    await svc.listenBrainzConnect(sahil.id, STANDIN_LB_TOKEN);
    expect(
      svc.listen(sahil.id, {
        song: { ...fireman, duration: 200.5 },
        listenedAt: Math.floor(now.t / 1000) - 120,
        played: 100,
      }),
    ).toBe('queued');
    await svc.flush();
  });

  it('logs a failed pass instead of letting it reach the process', async () => {
    const now = { t: Date.now() };
    const { svc, stores, log } = service(now);
    stores.db.exec('DROP TABLE scrobble_sent');
    svc.kick();
    await vi.waitFor(() =>
      expect(log.lines.some((l) => l.includes('a scrobble queue pass failed'))).toBe(true),
    );
  });

  it('lets go of scrobbles older than two weeks', async () => {
    const now = { t: Date.now() };
    const { svc } = service(now);
    await svc.listenBrainzConnect(sahil.id, STANDIN_LB_TOKEN);
    standin.fail('listenbrainz', 100, 'down');
    svc.listen(sahil.id, { song: fireman, listenedAt: Math.floor(now.t / 1000) - 60, played: 100 });
    await svc.flush();
    now.t += (MAX_AGE_S + 60) * 1000;
    await svc.flush();
    expect(svc.status(sahil.id).queued).toBe(0);
  });

  it('asks for a reconnect when a credential no longer opens (the hub secret changed)', async () => {
    const now = { t: Date.now() };
    const { svc, stores } = service(now);
    await svc.listenBrainzConnect(sahil.id, STANDIN_LB_TOKEN);
    stores.db.prepare("UPDATE scrobble_accounts SET credential = 'v1:a:b:c'").run();
    svc.listen(sahil.id, { song: fireman, listenedAt: Math.floor(now.t / 1000) - 60, played: 100 });
    await svc.flush();
    expect(svc.status(sahil.id).listenbrainz.error).toBe('reconnect');
    expect(svc.status(sahil.id).queued).toBe(1);
  });

  it('survives a restart: what was queued is still there for the next hub', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-scrobble-'));
    try {
      const env = {
        RENAISSANCE_HUB_DB: join(dir, 'hub.sqlite'),
        JELLYFIN_URL: 'http://jf.test',
        LISTENBRAINZ_API_URL: `${standin.url}/listenbrainz`,
      };
      const first = await buildApp({
        config: loadConfig(env),
        authenticator,
        library: fakeLibrary().library,
        catalogue: fakeCatalogue(),
        startRunner: false,
      });
      await first.ready();
      // The real authenticator files the profile on its first call; the static one does not.
      first.hub.stores.profiles.seen(sahil.id, sahil.name, sahil.role);
      expect((await connectListenBrainz(first)).statusCode).toBe(200);
      standin.fail('listenbrainz', 1, 'down');
      await listen(first);
      await first.hub.scrobble.flush();
      expect(first.hub.scrobble.status(sahil.id).queued).toBe(1);
      await first.close();

      const second = await buildApp({
        config: loadConfig(env),
        authenticator,
        library: fakeLibrary().library,
        catalogue: fakeCatalogue(),
        startRunner: true,
        scrobbleTickMs: 60_000,
        discoverTickMs: 0,
        tagTickMs: 0,
      });
      await second.ready();
      // The start pass finds the row; it is not due for a minute, so push it forward.
      second.hub.stores.db.prepare('UPDATE scrobble_queue SET next_attempt_at = 0').run();
      await second.hub.scrobble.flush();
      expect(second.hub.scrobble.status(sahil.id).queued).toBe(0);
      expect(standin.received.filter((r) => r.kind === 'scrobble')).toHaveLength(1);
      await second.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // Windows can hold the SQLite file a moment past close; a leftover temp folder is harmless.
      }
    }
  });
});
