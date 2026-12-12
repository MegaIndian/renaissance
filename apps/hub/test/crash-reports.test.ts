import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import { ConfigError, describe as describeConfig, loadConfig } from '../src/config.js';
import type { CatalogueService } from '../src/catalogue/service.js';
import { crashForwarder, parseDsn } from '../src/report/forward.js';
import type { ForwarderOptions } from '../src/report/forward.js';
import { scrubBreadcrumbs, scrubHeaders, scrubRecord, scrubText } from '../src/report/scrub.js';
import { fakeCatalogue, fakeLibrary } from './fakes.js';
import { buildApp, memoryStores, mom, sahil } from './helpers.js';

const TOKEN = '0123456789abcdef0123456789abcdef';

/** A stand-in for Sentry or GlitchTip on a local port: every envelope it receives, parsed. */
async function standIn(status = 200, extraHeaders: Record<string, string> = {}) {
  const received: {
    url: string;
    auth: string;
    type: string;
    header: Record<string, unknown>;
    item: Record<string, unknown>;
    event: Record<string, unknown>;
    raw: string;
  }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const [header, item, event] = body.split('\n');
      received.push({
        url: req.url ?? '',
        auth: String(req.headers['x-sentry-auth'] ?? ''),
        type: String(req.headers['content-type'] ?? ''),
        header: JSON.parse(header ?? '{}') as Record<string, unknown>,
        item: JSON.parse(item ?? '{}') as Record<string, unknown>,
        event: JSON.parse(event ?? '{}') as Record<string, unknown>,
        raw: body,
      });
      res.writeHead(status, extraHeaders).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    received,
    dsn: `http://publickey@127.0.0.1:${port}/42`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

describe('scrubbing what leaves the house', () => {
  it('cuts URLs to their path and blanks tokens in them', () => {
    const text = scrubText(
      `GET https://jellyfin.home.example:8096/Audio/1/universal?api_key=${TOKEN}&UserId=u1 failed`,
    );
    expect(text).toBe('GET <server>/Audio/1/universal failed');
    expect(scrubText(`stream?api_key=${TOKEN}&x=1`)).toBe('stream?api_key=<redacted>&x=1');
    expect(scrubText('http://192.168.87.196:30336/api/v0/searches')).toBe(
      '<server>/api/v0/searches',
    );
    expect(scrubText('connect ECONNREFUSED 192.168.87.196:8096')).toBe(
      'connect ECONNREFUSED <address>',
    );
  });

  it('blanks Jellyfin and bearer credentials, e-mails and long tokens in any text', () => {
    expect(
      scrubText(`MediaBrowser Client="Renaissance", DeviceId="d1", Token="${TOKEN}"`),
    ).not.toContain(TOKEN);
    expect(scrubText(`Bearer ${TOKEN}`)).toBe('Bearer <redacted>');
    expect(scrubText('Basic dXNlcjpwYXNzd29yZA==')).toBe('Basic <redacted>');
    expect(scrubText('mail sahil@example.com now')).toBe('mail <email> now');
    expect(scrubText(`id ${TOKEN}`)).toBe('id <redacted>');
    expect(scrubText('Sahil could not play', { playing: false, redact: ['Sahil'] })).toBe(
      '<redacted> could not play',
    );
  });

  it('drops secret, person and (unless playing) song fields, recursively', () => {
    const detail = {
      reason: 'NotSupportedError',
      token: TOKEN,
      apiKey: 'k',
      Authorization: 'Bearer x',
      who: 'Mom',
      userName: 'Mom',
      song: 'RAPSTAR — Polo G',
      path: '/music/Polo G/Hall of Fame/01 RAPSTAR.flac',
      nested: { url: `http://jf.local/Items/1?api_key=${TOKEN}`, password: 'p', status: 502 },
      list: [`see https://x.test/a?token=${TOKEN}`],
    };
    const off = scrubRecord(detail, { playing: false });
    expect(off).toEqual({
      reason: 'NotSupportedError',
      nested: { url: '<server>/Items/1', status: 502 },
      list: ['see <server>/a'],
    });
    const on = scrubRecord(detail, { playing: true });
    expect(on['song']).toBe('RAPSTAR — Polo G');
    expect(on['who']).toBeUndefined();
    expect(JSON.stringify(on)).not.toContain(TOKEN);
  });

  it('keeps only safe headers', () => {
    expect(
      scrubHeaders({
        'User-Agent': 'Mozilla/5.0',
        authorization: `Bearer ${TOKEN}`,
        'x-emby-token': TOKEN,
        cookie: 'sid=1',
        host: '192.168.1.5:8787',
        'x-forwarded-for': '10.0.0.2',
      }),
    ).toEqual({ 'User-Agent': 'Mozilla/5.0' });
  });

  it('scrubs breadcrumbs: message, category and data', () => {
    const [crumb] = scrubBreadcrumbs(
      [
        {
          category: 'sample',
          message: `fetch https://cdn.test/p.mp3?hdnea=exp=1~hmac=${TOKEN} failed`,
          data: { song: 'RAPSTAR', token: TOKEN, status: 403 },
        },
      ],
      { playing: false },
    );
    expect(crumb).toEqual({
      category: 'sample',
      message: 'fetch <server>/p.mp3 failed',
      data: { status: 403 },
    });
  });
});

describe('scrubbing, the cases the privacy pass found', () => {
  it('blanks host names without a scheme, DNS errors and IPv6', () => {
    for (const [input, out] of [
      ['connect ECONNREFUSED nas.local:8096', 'connect ECONNREFUSED <address>'],
      ['getaddrinfo ENOTFOUND music.example.com', 'getaddrinfo ENOTFOUND <address>'],
      ['jellyfin.smith.lan is slow', '<address> is slow'],
      ['call host.docker.internal:8096 failed', 'call <address> failed'],
      ['peer fe80::1 left', 'peer <address> left'],
      ['https%3A%2F%2Fjellyfin.lan%3A8096%2FItems', '<server>/Items'],
    ])
      expect(scrubText(input!)).toBe(out);
    // Times and ids survive.
    expect(scrubText('at 2026-12-12T04:38:50.000Z')).toBe('at 2026-12-12T04:38:50.000Z');
  });

  it('blanks secrets written as JSON, headers or key: value, any case', () => {
    for (const input of [
      '{"api_key":"s3cr3t","AccessToken":"tok123"}',
      'token: s3cr3t',
      'password: hunter2',
      'X-Emby-Token: shortone',
      'token="abc"',
      'api_key%3Ds3cr3t',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc',
    ]) {
      const out = scrubText(input);
      expect(out, input).not.toMatch(/s3cr3t|tok123|hunter2|shortone|"abc"|eyJ/);
    }
  });

  it('drops close variants of person, song and server fields', () => {
    expect(
      scrubRecord(
        {
          artistName: 'A',
          albumTitle: 'B',
          songTitle: 'C',
          search: 'D',
          displayName: 'E',
          ServerUrl: { x: 1 },
          host: 'music.example.com',
          id: 'dz:track:123',
          status: 404,
        },
        { playing: false },
      ),
    ).toEqual({ status: 404 });
    expect(scrubText('/preview/dz:track:123')).toBe('/preview/dz:track:<id>');
  });

  it('blanks names on word boundaries in any case', () => {
    const scrub = { playing: false, redact: ['Sahil', 'Al'] };
    expect(scrubText('SAHIL and sahil', scrub)).toBe('<redacted> and <redacted>');
    expect(scrubText('Album by Al', scrub)).toBe('Album by <redacted>');
  });

  it('stays quick on a 60 kB value', () => {
    const started = Date.now();
    scrubText('A'.repeat(60_000));
    scrubText(`${'a'.repeat(30_000)}@${'b'.repeat(30_000)}`);
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe('the DSN', () => {
  it('parses Sentry and GlitchTip DSNs, with a path prefix and a port', () => {
    expect(parseDsn('https://abc@o1.ingest.sentry.io/123')).toEqual({
      endpoint: 'https://o1.ingest.sentry.io/api/123/envelope/',
      publicKey: 'abc',
      host: 'o1.ingest.sentry.io',
    });
    expect(parseDsn('http://k@glitchtip.lan:8000/sub/7')?.endpoint).toBe(
      'http://glitchtip.lan:8000/sub/api/7/envelope/',
    );
    expect(parseDsn('https://o1.ingest.sentry.io/123')).toBeUndefined();
    expect(parseDsn('https://k@host/not-a-number')).toBeUndefined();
    expect(parseDsn('ftp://k@host/1')).toBeUndefined();
    expect(parseDsn('nope')).toBeUndefined();
    expect(parseDsn('https://ab%zz@glitchtip.example/1')).toBeUndefined();
  });

  it('is read from the environment; a bad one fails without echoing it', () => {
    expect(loadConfig({}).sentry).toBeUndefined();
    expect(describeConfig(loadConfig({}))['crashReports']).toBe(false);
    const config = loadConfig({
      RENAISSANCE_SENTRY_DSN: 'https://k@glitchtip.example/3',
      RENAISSANCE_SENTRY_SAMPLE_RATE: '0.5',
      RENAISSANCE_SENTRY_PER_MINUTE: '10',
    });
    expect(config.sentry).toMatchObject({ sampleRate: 0.5, perMinute: 10 });
    // Blank numbers copied from .env.example take the defaults.
    expect(
      loadConfig({
        RENAISSANCE_SENTRY_DSN: 'https://k@g.example/3',
        RENAISSANCE_SENTRY_SAMPLE_RATE: '',
        RENAISSANCE_SENTRY_PER_MINUTE: ' ',
      }).sentry,
    ).toMatchObject({ sampleRate: 1, perMinute: 30 });
    expect(describeConfig(config)['crashReports']).toBe(true);
    expect(JSON.stringify(describeConfig(config))).not.toContain('glitchtip');
    let error: unknown;
    try {
      loadConfig({ RENAISSANCE_SENTRY_DSN: 'secret-value-not-a-dsn' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).not.toContain('secret-value');
  });
});

describe('the forwarder', () => {
  function forwarder(dsn: string, over: Partial<ForwarderOptions> = {}) {
    return crashForwarder({
      dsn: parseDsn(dsn)!,
      release: 'hub@1.0.0',
      environment: 'test',
      sampleRate: 1,
      perMinute: 30,
      fetch,
      version: '1.0.0',
      ...over,
    });
  }

  it('posts a scrubbed envelope to the stand-in ingest', async () => {
    const ingest = await standIn();
    closers.push(ingest.close);
    const f = forwarder(ingest.dsn, { redact: () => ['Sahil', 'Mom'] });
    expect(
      f.capture({
        source: 'web',
        level: 'error',
        kind: 'playback',
        message: 'Mom: a song would not play',
        detail: { song: 'RAPSTAR — Polo G', reason: 'decode', id: 'abc' },
        page: '/album/1?token=x',
        release: 'deadbeef',
        headers: { 'user-agent': 'Firefox', authorization: `Bearer ${TOKEN}` },
      }),
    ).toBe(true);
    await f.flush();
    expect(ingest.received).toHaveLength(1);
    const [got] = ingest.received;
    expect(got!.url).toBe('/api/42/envelope/');
    expect(got!.type).toBe('application/x-sentry-envelope');
    expect(got!.auth).toContain('sentry_key=publickey');
    expect(got!.item).toMatchObject({ type: 'event' });
    expect(got!.header['event_id']).toBe(got!.event['event_id']);
    expect(got!.event).toMatchObject({
      level: 'error',
      platform: 'javascript',
      release: 'deadbeef',
      environment: 'test',
      message: { formatted: '<redacted>: a song would not play' },
      tags: { source: 'web', kind: 'playback' },
      // `id` names the song: only with "include what was playing".
      extra: { reason: 'decode' },
      request: { url: '/album/1', headers: { 'user-agent': 'Firefox' } },
    });
    expect(got!.event['user']).toBeUndefined();
    expect(got!.event['server_name']).toBeUndefined();
    expect(got!.raw).not.toContain('RAPSTAR');
    expect(got!.raw).not.toContain(TOKEN);
    expect(got!.raw).not.toContain('Mom');
    expect(f.stats()).toMatchObject({ sent: 1, failed: 0 });
  });

  it("maps an unknown client kind to 'other' and drops a build that is not a SHA", async () => {
    const ingest = await standIn();
    closers.push(ingest.close);
    const f = forwarder(ingest.dsn);
    f.capture({
      source: 'web',
      level: 'error',
      kind: 'Sahil jellyfin.lan:8096',
      message: 'm',
      release: 'jellyfin.lan:8096 token=abc',
    });
    await f.flush();
    const event = ingest.received[0]!.event;
    expect(event['tags']).toEqual({ source: 'web', kind: 'other' });
    expect(event['fingerprint']).toEqual(['web', 'other', 'm']);
    expect(event['release']).toBeUndefined();
  });

  it("keeps only codes from the hub's own lines, and the reason tells failures apart", async () => {
    const ingest = await standIn();
    closers.push(ingest.close);
    const f = forwarder(ingest.dsn);
    for (const reason of ['not_found_in_time', 'import_failed'])
      f.capture({
        source: 'hub',
        level: 'error',
        kind: 'hub',
        message: 'request failed',
        detail: {
          request: 'r1',
          reason,
          detail: 'Lidarr cannot see the file at /music/Radiohead/OK Computer/01 Airbag.flac',
        },
      });
    await f.flush();
    expect(ingest.received).toHaveLength(2);
    expect(ingest.received[0]!.event['extra']).toEqual({ reason: 'not_found_in_time' });
    expect(ingest.received.map((r) => r.raw).join('')).not.toMatch(/Radiohead|Airbag/);
  });

  it('keeps the song when the device said "include what was playing"', async () => {
    const ingest = await standIn();
    closers.push(ingest.close);
    const f = forwarder(ingest.dsn);
    f.capture({
      source: 'web',
      level: 'error',
      kind: 'sample',
      message: 'a sample would not play',
      detail: { song: 'RAPSTAR — Polo G' },
      playing: true,
      breadcrumbs: [{ category: 'playback', message: 'x', data: { song: 'Earlier Song' } }],
    });
    await f.flush();
    const event = ingest.received[0]!.event;
    expect(event['extra']).toEqual({ song: 'RAPSTAR — Polo G' });
    // Earlier problems never keep a song.
    expect(JSON.stringify(event['breadcrumbs'])).not.toContain('Earlier Song');
  });

  it('samples, limits a minute, sends a repeat once a minute and pauses on 429', async () => {
    const ingest = await standIn(429, { 'retry-after': '120' });
    closers.push(ingest.close);
    let t = 1_000_000;
    const now = () => t;
    const sampled = forwarder(ingest.dsn, { sampleRate: 0.5, random: () => 0.7, now });
    expect(sampled.capture({ source: 'hub', level: 'error', kind: 'k', message: 'm' })).toBe(false);
    expect(sampled.stats().sampledOut).toBe(1);
    expect(
      forwarder(ingest.dsn, { sampleRate: 0 }).capture({
        source: 'hub',
        level: 'error',
        kind: 'k',
        message: 'm',
      }),
    ).toBe(false);

    const limited = forwarder(ingest.dsn, { perMinute: 2, now });
    const send = (m: string) =>
      limited.capture({ source: 'hub', level: 'error', kind: 'k', message: m });
    expect(send('one')).toBe(true);
    expect(send('one')).toBe(false); // the same problem within a minute
    expect(send('two')).toBe(true);
    expect(send('three')).toBe(false); // over two a minute
    await limited.flush();
    expect(limited.stats()).toMatchObject({ failed: 2, dropped: 2 });
    // The 429 asked for two minutes: a minute later the bucket is full but the pause holds.
    t += 61_000;
    expect(send('four')).toBe(false);
    t += 60_000;
    expect(send('five')).toBe(true);
    await limited.flush();
  });

  it('counts a service that cannot be reached and never throws', async () => {
    const warnings: string[] = [];
    const f = forwarder('http://k@127.0.0.1:1/1', {
      timeoutMs: 2000,
      log: { info() {}, warn: (_o, m) => warnings.push(m), error() {} },
    });
    expect(f.capture({ source: 'hub', level: 'error', kind: 'k', message: 'm' })).toBe(true);
    await f.flush();
    expect(f.stats().failed).toBe(1);
    expect(warnings).toEqual(['the error service did not take a crash report']);
  });
});

describe('the hub with a DSN', () => {
  async function hub(dsn?: string, catalogue: CatalogueService = fakeCatalogue()) {
    const stores = memoryStores();
    stores.profiles.seen(sahil.id, sahil.name, sahil.role);
    stores.profiles.seen(mom.id, mom.name, mom.role);
    const app = await buildApp({
      config: loadConfig({
        RENAISSANCE_HUB_DB: ':memory:',
        JELLYFIN_URL: 'http://jf.test',
        JELLYFIN_API_KEY: 'k',
        ...(dsn ? { RENAISSANCE_SENTRY_DSN: dsn } : {}),
      }),
      stores,
      authenticator: staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom }),
      library: fakeLibrary().library,
      catalogue,
      libraryWaitMs: 0,
      startRunner: false,
    });
    await app.ready();
    return { app, stores };
  }
  const entry = (share?: 'errors' | 'playing', message = 'a sample would not play') => ({
    at: new Date().toISOString(),
    kind: 'sample',
    message,
    detail: { song: 'RAPSTAR — Polo G', url: 'https://cdn.test/p.mp3' },
    ...(share ? { share } : {}),
  });

  it('forwards only entries the device shared; every entry stays in the log', async () => {
    const ingest = await standIn();
    closers.push(ingest.close);
    const { app, stores } = await hub(ingest.dsn);
    const res = await app.inject({
      method: 'POST',
      url: '/log',
      headers: { authorization: 'Bearer tok-mom' },
      payload: {
        entries: [
          entry(undefined, 'before the yes'),
          entry('errors', 'first'),
          entry('playing', 'second'),
        ],
        page: '/discover',
        build: 'cafe123',
        agent: 'Safari',
      },
    });
    expect(res.statusCode).toBe(204);
    await app.close();
    expect(stores.errors.list().filter((r) => r.source === 'web')).toHaveLength(3);
    const messages = ingest.received.map(
      (r) => (r.event['message'] as { formatted: string }).formatted,
    );
    expect(messages).toEqual(['first', 'second']);
    const [first, second] = ingest.received.map((r) => r.event);
    expect(first!['release']).toBe('cafe123');
    expect(first!['extra']).toEqual({ url: '<server>/p.mp3' });
    expect(second!['extra']).toMatchObject({ song: 'RAPSTAR — Polo G' });
    // The earlier shared problem rides along as a breadcrumb.
    expect(second!['breadcrumbs']).toMatchObject({
      values: [{ category: 'sample', message: 'first' }],
    });
    expect(ingest.received.map((r) => r.raw).join('')).not.toMatch(/Mom|tok-mom|before the yes/);
  });

  it("never sends an earlier entry's song through the breadcrumbs", async () => {
    const ingest = await standIn();
    closers.push(ingest.close);
    const { app } = await hub(ingest.dsn);
    await app.inject({
      method: 'POST',
      url: '/log',
      headers: { authorization: 'Bearer tok-sahil' },
      payload: {
        entries: [
          {
            at: new Date().toISOString(),
            kind: 'crash',
            message: 'crashed while playing Hidden Song',
            detail: { song: 'Hidden Song — Someone' },
            share: 'errors',
          },
          { at: new Date().toISOString(), kind: 'crash', message: 'second', share: 'playing' },
        ],
      },
    });
    await app.close();
    expect(ingest.received).toHaveLength(2);
    expect(ingest.received.map((r) => r.raw).join('')).not.toContain('Hidden Song');
  });

  it("forwards the hub's own errors, scrubbed, and says where reports go", async () => {
    const ingest = await standIn();
    closers.push(ingest.close);
    const broken = {
      ...fakeCatalogue(),
      search: async () => {
        throw new Error(`upstream http://192.168.1.9:8096/x?api_key=${TOKEN} said no to Sahil`);
      },
    } as CatalogueService;
    const { app, stores } = await hub(ingest.dsn, broken);
    const where = await app.inject({
      method: 'GET',
      url: '/log/reporting',
      headers: { authorization: 'Bearer tok-mom' },
    });
    expect(where.json()).toEqual({ forwarding: true, host: '127.0.0.1' });
    expect((await app.inject({ method: 'GET', url: '/log/reporting' })).statusCode).toBe(401);
    const failed = await app.inject({
      method: 'GET',
      url: '/catalogue/search?q=fireman',
      headers: { authorization: 'Bearer tok-sahil' },
    });
    expect(failed.statusCode).toBe(500);
    await app.close();
    expect(stores.errors.list().some((r) => r.source === 'hub' && r.kind === 'route')).toBe(true);
    expect(ingest.received).toHaveLength(1);
    const event = ingest.received[0]!.event;
    expect(event).toMatchObject({
      platform: 'node',
      level: 'error',
      release: expect.stringMatching(/^hub@/) as unknown,
      tags: { source: 'hub', kind: 'route' },
      extra: { status: 500, url: '/catalogue/search' },
    });
    // The log line's free text (`error`) never leaves: titles and paths live there.
    expect(event['extra']).toEqual({ status: 500, url: '/catalogue/search' });
    expect(ingest.received[0]!.raw).not.toContain(TOKEN);
  });

  it('with no DSN keeps everything on the hub and says so', async () => {
    const { app } = await hub();
    const where = await app.inject({
      method: 'GET',
      url: '/log/reporting',
      headers: { authorization: 'Bearer tok-sahil' },
    });
    expect(where.json()).toEqual({ forwarding: false });
    const res = await app.inject({
      method: 'POST',
      url: '/log',
      headers: { authorization: 'Bearer tok-sahil' },
      payload: { entries: [entry('playing')] },
    });
    expect(res.statusCode).toBe(204);
    await app.close();
  });
});
