import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  discoveryCandidates,
  findServers,
  hubJellyfinAddress,
  isPlainHttp,
  isPrivateName,
  parseAddress,
  probeServer,
  resolveAddress,
  serverFromUrl,
  worstFailure,
} from '../src/discovery';
import type { ProbeResult } from '../src/discovery';
import type { Server } from '../src/models';

/** The URLs `parseAddress` would try, in order, or the kind when it is not an address. */
function tries(input: string): string[] | string {
  const parsed = parseAddress(input);
  if (parsed.kind !== 'address') return parsed.kind;
  return parsed.candidates.map((s) => s.url);
}

describe('parseAddress: anything a person might paste', () => {
  it.each([
    // A bare name or IP on the home network: Jellyfin's own http port first, then https.
    ['truenas-scale', ['http://truenas-scale:8096', 'https://truenas-scale']],
    ['192.168.86.5', ['http://192.168.86.5:8096', 'https://192.168.86.5']],
    ['  192.168.86.5  ', ['http://192.168.86.5:8096', 'https://192.168.86.5']],
    ['192.168.86.5 : 8096', ['http://192.168.86.5:8096', 'https://192.168.86.5:8096']],
    ['jellyfin.local', ['http://jellyfin.local:8096', 'https://jellyfin.local']],
    ['nas.home.arpa', ['http://nas.home.arpa:8096', 'https://nas.home.arpa']],
    ['localhost:8096', ['http://localhost:8096', 'https://localhost:8096']],
    ['[fd00::5]', ['http://[fd00::5]:8096', 'https://[fd00::5]']],
    // Tailscale MagicDNS: Tailscale issues the certificate, so https first.
    [
      'main-hub.tail1234.ts.net',
      ['https://main-hub.tail1234.ts.net', 'http://main-hub.tail1234.ts.net:8096'],
    ],
    [
      'main-hub.tail1234.ts.net:8096',
      ['https://main-hub.tail1234.ts.net:8096', 'http://main-hub.tail1234.ts.net:8096'],
    ],
    // A public name: https first, then Jellyfin's port, then plain port 80 (an older proxy).
    [
      'music.example.com',
      ['https://music.example.com', 'http://music.example.com:8096', 'http://music.example.com'],
    ],
    // A port that names its scheme.
    ['192.168.86.5:8920', ['https://192.168.86.5:8920']],
    ['music.example.com:443', ['https://music.example.com']],
    ['music.example.com:80', ['http://music.example.com']],
    // A typed scheme is kept, with its port and path; slashes and the web client's page go.
    ['https://host:40520/', ['https://host:40520']],
    ['https://music.example.com/jellyfin/', ['https://music.example.com/jellyfin']],
    ['HTTPS://Music.Example.com/jellyfin/web/index.html', ['https://music.example.com/jellyfin']],
    ['http://192.168.86.5:8096/web/index.html#!/home.html', ['http://192.168.86.5:8096']],
    ['http://192.168.86.5:8096/web/#/details?id=abc', ['http://192.168.86.5:8096']],
    ['https://host:40520/web', ['https://host:40520']],
    ['192.168.86.5:8096/web/', ['http://192.168.86.5:8096', 'https://192.168.86.5:8096']],
    ['https://user:secret@music.example.com/', ['https://music.example.com']],
    ['https:// music.example.com', ['https://music.example.com']],
    ['<https://music.example.com>', ['https://music.example.com']],
    [
      '//music.example.com',
      ['https://music.example.com', 'http://music.example.com:8096', 'http://music.example.com'],
    ],
  ])('%s', (input, expected) => {
    expect(tries(input)).toEqual(expected);
  });

  it('tells a Quick Connect code, an empty field and a non-address apart', () => {
    expect(parseAddress('424242')).toEqual({ kind: 'quickConnectCode', code: '424242' });
    expect(parseAddress(' 424 242 ')).toEqual({ kind: 'quickConnectCode', code: '424242' });
    expect(parseAddress('424-242')).toEqual({ kind: 'quickConnectCode', code: '424242' });
    expect(parseAddress('   ')).toEqual({ kind: 'empty' });
    expect(tries('not an address at all')).toBe('invalid');
    expect(tries('12345')).toBe('invalid');
    expect(tries('1234567')).toBe('invalid');
    expect(tries('ftp://music.example.com')).toBe('invalid');
    expect(tries('http://')).toBe('invalid');
    expect(tries('host_name')).toBe('invalid');
    expect(tries('https://[bad')).toBe('invalid');
  });

  it('marks a typed scheme explicit, and gives each candidate its host and port as its id', () => {
    const typed = parseAddress('https://host:40520/');
    expect(typed).toMatchObject({ kind: 'address', explicit: true });
    const bare = parseAddress('truenas-scale');
    expect(bare).toMatchObject({ kind: 'address', explicit: false });
    if (bare.kind !== 'address') throw new Error('unreachable');
    expect(bare.candidates.map((s) => [s.id, s.name])).toEqual([
      ['truenas-scale:8096', 'truenas-scale'],
      ['truenas-scale', 'truenas-scale'],
    ]);
  });
});

describe('address helpers', () => {
  it('reads absolute URLs only, and knows which names are private and which http is in clear', () => {
    expect(serverFromUrl('nope')).toBeNull();
    expect(serverFromUrl('ftp://x.example')).toBeNull();
    expect(serverFromUrl('https://x.example/web/')?.url).toBe('https://x.example');
    expect(serverFromUrl('https://x.example/index.html')?.url).toBe('https://x.example');
    expect(isPrivateName('truenas-scale')).toBe(true);
    expect(isPrivateName('10.0.0.2')).toBe(true);
    expect(isPrivateName('box.lan')).toBe(true);
    expect(isPrivateName('music.example.com')).toBe(false);
    const server = (url: string): Server => serverFromUrl(url)!;
    expect(isPlainHttp(server('http://music.example.com'))).toBe(true);
    expect(isPlainHttp(server('http://localhost:8096'))).toBe(false);
    expect(isPlainHttp(server('http://127.0.0.1:8096'))).toBe(false);
    expect(isPlainHttp(server('https://music.example.com'))).toBe(false);
    expect(isPlainHttp({ id: 'x', kind: 'jellyfin', name: 'x', url: 'http://' })).toBe(true);
  });
});

describe('discoveryCandidates', () => {
  it('lists saved, hub, the page host on 8096 and 443, then jellyfin.local, each once', () => {
    const list = discoveryCandidates({
      pageUrl: 'http://192.168.86.5:3000/sign-in?add=1',
      saved: ['https://main-hub.tail1234.ts.net', 'http://192.168.86.5:8096/', 'junk'],
      hub: 'http://192.168.86.5:8096',
    });
    expect(list.map((c) => [c.source, c.server.url])).toEqual([
      ['saved', 'https://main-hub.tail1234.ts.net'],
      ['saved', 'http://192.168.86.5:8096'],
      ['page', 'http://192.168.86.5:3000'],
      ['page', 'https://192.168.86.5'],
      ['guess', 'http://jellyfin.local:8096'],
    ]);
  });

  it('works with nothing known but the guess', () => {
    expect(discoveryCandidates({}).map((c) => c.server.url)).toEqual([
      'http://jellyfin.local:8096',
    ]);
    expect(
      discoveryCandidates({ pageUrl: 'https://music.example.com/' }).map((c) => c.server.url),
    ).toEqual([
      'https://music.example.com',
      'http://music.example.com:8096',
      'http://jellyfin.local:8096',
    ]);
  });
});

const info = (name: string, version = '10.10.7', id = `id-${name}`) =>
  new Response(
    JSON.stringify({ Id: id, ServerName: name, Version: version, ProductName: 'Jellyfin Server' }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    },
  );

type Handler = (url: string, init?: RequestInit) => Promise<Response>;

/** A fetch that answers per origin; an origin with no handler never answers (until aborted). */
function fakeFetch(routes: Record<string, Handler>) {
  const calls: string[] = [];
  const fetch = ((input: string, init?: RequestInit) => {
    calls.push(input);
    const origin = Object.keys(routes).find((prefix) => input.startsWith(prefix));
    if (origin) return routes[origin]!(input, init);
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () =>
        reject(new DOMException('The operation was aborted.', 'AbortError')),
      );
    });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const tlsError = () => {
  const error = new TypeError('fetch failed');
  (error as { cause?: unknown }).cause = { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' };
  return Promise.reject(error);
};
const refused = () => Promise.reject(new TypeError('Failed to fetch'));

describe('probeServer', () => {
  afterEach(() => vi.useRealTimers());

  it('reads the public info into a card: name, version, address, server id', async () => {
    const { fetch, calls } = fakeFetch({
      'http://nas:8096': () => Promise.resolve(info('Main-HUB')),
    });
    const result = await probeServer(serverFromUrl('http://nas:8096')!, { fetch });
    expect(calls).toEqual(['http://nas:8096/System/Info/Public']);
    expect(result).toEqual({
      ok: true,
      found: {
        server: serverFromUrl('http://nas:8096'),
        name: 'Main-HUB',
        version: '10.10.7',
        serverId: 'id-Main-HUB',
      },
    });
    // No name of its own: the host stands in.
    const nameless = fakeFetch({
      'http://nas:8096': () => Promise.resolve(new Response(JSON.stringify({ Id: 'x' }))),
    });
    const r = await probeServer(serverFromUrl('http://nas:8096')!, { fetch: nameless.fetch });
    expect(r.ok && [r.found.name, r.found.version]).toEqual(['nas', null]);
  });

  it('times out on its own deadline', async () => {
    vi.useFakeTimers();
    const { fetch } = fakeFetch({});
    const pending = probeServer(serverFromUrl('http://10.255.255.1:8096')!, {
      fetch,
      timeoutMs: 3000,
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await pending).toMatchObject({ ok: false, failure: 'timeout' });
  });

  it('blocks plain http on an https page without sending anything, except to this machine', async () => {
    const { fetch, calls } = fakeFetch({
      'http://localhost:8096': () => Promise.resolve(info('dev')),
    });
    const blocked = await probeServer(serverFromUrl('http://192.168.86.5:8096')!, {
      fetch,
      pageProtocol: 'https:',
    });
    expect(blocked).toMatchObject({ ok: false, failure: 'needsHttps' });
    expect(calls).toEqual([]);
    const local = await probeServer(serverFromUrl('http://localhost:8096')!, {
      fetch,
      pageProtocol: 'https:',
    });
    expect(local.ok).toBe(true);
  });

  it('tells a certificate failure from nothing answering', async () => {
    const { fetch } = fakeFetch({
      'https://nas.example.com': tlsError,
      'https://192.168.86.5:8920': refused,
      'https://gone.example.com': refused,
      'http://192.168.86.6:8096': refused,
    });
    const probe = (url: string, expected?: boolean) =>
      probeServer(serverFromUrl(url)!, { fetch, ...(expected ? { expected } : {}) });
    // Node and React Native name the TLS error.
    expect(await probe('https://nas.example.com')).toMatchObject({ failure: 'certificate' });
    // A browser does not: an https address known to serve Jellyfin on a private name.
    expect(await probe('https://192.168.86.5:8920', true)).toMatchObject({
      failure: 'certificate',
    });
    expect(await probe('https://192.168.86.5:8920')).toMatchObject({ failure: 'unreachable' });
    expect(await probe('https://gone.example.com', true)).toMatchObject({
      failure: 'unreachable',
    });
    expect(await probe('http://192.168.86.6:8096', true)).toMatchObject({
      failure: 'unreachable',
    });
  });

  it('says when what answered is not Jellyfin', async () => {
    const { fetch } = fakeFetch({
      'http://a': () => Promise.resolve(new Response('<!doctype html>', { status: 200 })),
      'http://b': () => Promise.resolve(new Response('nope', { status: 404 })),
      'http://c': () => Promise.resolve(new Response(JSON.stringify({ hello: 1 }))),
      'http://d': () =>
        Promise.resolve(new Response(JSON.stringify({ Id: 'e', ProductName: 'Emby Server' }))),
    });
    for (const host of ['a', 'b', 'c', 'd']) {
      expect(await probeServer(serverFromUrl(`http://${host}`)!, { fetch })).toMatchObject({
        ok: false,
        failure: 'notJellyfin',
      });
    }
  });

  it('names a server error (5xx) with its status, apart from something that is not Jellyfin', async () => {
    const { fetch } = fakeFetch({
      'https://starting.example.com': () =>
        Promise.resolve(new Response('Jellyfin is starting', { status: 503 })),
    });
    expect(await probeServer(serverFromUrl('https://starting.example.com')!, { fetch })).toEqual({
      ok: false,
      server: serverFromUrl('https://starting.example.com'),
      failure: 'serverError',
      status: 503,
    });
  });

  it('a body cut off by the caller is a timeout, not a wrong answer', async () => {
    const controller = new AbortController();
    const fetch = (() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => {
          controller.abort();
          return Promise.reject(new DOMException('aborted', 'AbortError'));
        },
      } as unknown as Response)) as unknown as typeof globalThis.fetch;
    expect(
      await probeServer(serverFromUrl('http://slow:8096')!, { fetch, signal: controller.signal }),
    ).toMatchObject({ failure: 'timeout' });
  });

  it('stops when the caller aborts, even before it starts', async () => {
    const { fetch } = fakeFetch({});
    const controller = new AbortController();
    controller.abort();
    expect(
      await probeServer(serverFromUrl('http://x')!, { fetch, signal: controller.signal }),
    ).toMatchObject({ failure: 'timeout' });
  });
});

describe('resolveAddress and worstFailure', () => {
  const s = (url: string) => serverFromUrl(url)!;
  it('takes the first candidate in order that answers, even when a later one is quicker', async () => {
    const order: string[] = [];
    const probe = async (server: Server): Promise<ProbeResult> => {
      if (server.url.startsWith('http:')) await new Promise((r) => setTimeout(r, 20));
      order.push(server.url);
      return { ok: true, found: { server, name: 'x', version: null, serverId: 'x' } };
    };
    const result = await resolveAddress([s('http://nas:8096'), s('https://nas')], probe);
    expect(order).toEqual(['https://nas', 'http://nas:8096']);
    expect(result.ok && result.found.server.url).toBe('http://nas:8096');
  });

  it('leaves out a blocked http fallback once https was tried, but keeps a preferred http one', async () => {
    const blockHttp = (server: Server): Promise<ProbeResult> =>
      Promise.resolve(
        server.url.startsWith('http:')
          ? { ok: false, server, failure: 'needsHttps' }
          : { ok: false, server, failure: 'unreachable' },
      );
    const publicName = await resolveAddress(
      [s('https://music.example.com'), s('http://music.example.com:8096')],
      blockHttp,
    );
    expect(!publicName.ok && worstFailure(publicName.failures)?.failure).toBe('unreachable');
    const privateName = await resolveAddress([s('http://nas:8096'), s('https://nas')], blockHttp);
    expect(!privateName.ok && worstFailure(privateName.failures)?.server.url).toBe(
      'http://nas:8096',
    );
  });

  it('collects every failure, a thrown probe counting as unreachable, and names the one to show', async () => {
    const result = await resolveAddress([s('http://nas:8096'), s('https://nas')], (server) =>
      server.url.startsWith('https:')
        ? Promise.resolve({ ok: false, server, failure: 'certificate' })
        : Promise.reject(new Error('boom')),
    );
    expect(result).toEqual({
      ok: false,
      failures: [
        { server: s('http://nas:8096'), failure: 'unreachable' },
        { server: s('https://nas'), failure: 'certificate' },
      ],
    });
    if (result.ok) throw new Error('unreachable');
    expect(worstFailure(result.failures)?.failure).toBe('certificate');
    expect(worstFailure([])).toBeNull();
    expect(
      worstFailure([
        { failure: 'unreachable' as const },
        { failure: 'timeout' as const },
        { failure: 'needsHttps' as const },
      ])?.failure,
    ).toBe('needsHttps');
  });
});

describe('hubJellyfinAddress', () => {
  it('reads the address the hub names, and null for no hub, no address or a bad answer', async () => {
    const answer =
      (body: unknown, status = 200) =>
      () =>
        Promise.resolve(new Response(JSON.stringify(body), { status }));
    const cases: Array<[Handler | undefined, string | null]> = [
      [answer({ jellyfin: { url: 'http://192.168.86.5:8096' } }), 'http://192.168.86.5:8096'],
      [answer({ jellyfin: { url: null } }), null],
      [answer({ nope: true }), null],
      [answer({}, 500), null],
      [refused, null],
    ];
    for (const [handler, expected] of cases) {
      const { fetch, calls } = fakeFetch(handler ? { 'http://hub:8787': handler } : {});
      expect(await hubJellyfinAddress('http://hub:8787/', { fetch })).toBe(expected);
      expect(calls).toEqual(['http://hub:8787/server-info']);
    }
  });
});

describe('findServers', () => {
  afterEach(() => vi.useRealTimers());

  it('probes everything at once with one 3 s cap, adds the hub’s address, and returns cards', async () => {
    vi.useFakeTimers();
    const { fetch, calls } = fakeFetch({
      'http://192.168.86.5:8096': () => Promise.resolve(info('Main-HUB')),
      'https://main-hub.tail1234.ts.net': () =>
        Promise.resolve(info('Main-HUB', '10.10.7', 'id-Main-HUB')),
      'http://jellyfin.local:8096': refused,
      'http://hub:8787': () =>
        Promise.resolve(
          new Response(JSON.stringify({ jellyfin: { url: 'http://192.168.86.5:8096' } })),
        ),
      'https://192.168.86.7': tlsError,
    });
    const pending = findServers({
      candidates: [
        { server: serverFromUrl('https://main-hub.tail1234.ts.net')!, source: 'saved' },
        { server: serverFromUrl('https://192.168.86.7')!, source: 'saved' },
        { server: serverFromUrl('http://silent:8096')!, source: 'page' },
        { server: serverFromUrl('http://jellyfin.local:8096')!, source: 'guess' },
      ],
      hub: (signal) => hubJellyfinAddress('http://hub:8787', { fetch, signal }),
      fetch,
    });
    await vi.advanceTimersByTimeAsync(3000);
    const result = await pending;
    expect(result.found.map((f) => [f.source, f.name, f.version, f.server.url])).toEqual([
      ['saved', 'Main-HUB', '10.10.7', 'https://main-hub.tail1234.ts.net'],
      ['hub', 'Main-HUB', '10.10.7', 'http://192.168.86.5:8096'],
    ]);
    expect(result.failures.map((f) => [f.source, f.failure, f.server.url])).toEqual([
      ['saved', 'certificate', 'https://192.168.86.7'],
      ['page', 'timeout', 'http://silent:8096'],
      ['guess', 'unreachable', 'http://jellyfin.local:8096'],
    ]);
    expect(calls).toContain('http://hub:8787/server-info');
  });

  it('skips a hub address already in the list, and lives without a hub', async () => {
    const { fetch, calls } = fakeFetch({ 'http://nas:8096': () => Promise.resolve(info('NAS')) });
    const candidates = [{ server: serverFromUrl('http://nas:8096')!, source: 'saved' as const }];
    const result = await findServers({
      candidates,
      hub: () => Promise.resolve('http://nas:8096/'),
      fetch,
      pageProtocol: 'http:',
      timeoutMs: 50,
    });
    expect(result.found).toHaveLength(1);
    expect(calls).toEqual(['http://nas:8096/System/Info/Public']);
    const failingHub = await findServers({
      candidates,
      hub: () => Promise.reject(new Error('no hub')),
      fetch,
      timeoutMs: 50,
    });
    expect(failingHub.found).toHaveLength(1);
    const noHub = await findServers({ candidates: [], fetch, timeoutMs: 50 });
    expect(noHub).toEqual({ found: [], failures: [] });
  });
});
