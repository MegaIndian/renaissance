import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import type { Artist } from '../src/models';
import {
  LIKED_SONGS_PATH,
  SPOTIFY_SCOPES,
  SpotifyError,
  abortableSleep,
  authorizeUrl,
  base64url,
  codeChallenge,
  createSpotifyClient,
  createState,
  createVerifier,
  exchangeCode,
  isSpotifyClientId,
  matchFollowedArtists,
  playlistItemsPath,
  readAll,
  readCallback,
  readSources,
  retryAfterSeconds,
  sameState,
  spotifyAcceptsRedirect,
  spotifyRows,
  spotifyTrackToRow,
} from '../src/spotify';

const token = { accessToken: 'tok', expiresAt: Date.now() + 3_600_000 };
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });

describe('PKCE helpers', () => {
  it('base64url has no padding or + and /', () => {
    expect(base64url(new Uint8Array([251, 255, 191]))).toBe('-_-_');
    expect(base64url(new Uint8Array([1]))).toBe('AQ');
  });

  it('the verifier is 86 characters of the unreserved set, from 64 random bytes', () => {
    const verifier = createVerifier();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(createVerifier()).not.toBe(verifier);
    const random = vi.fn((bytes: Uint8Array<ArrayBuffer>) => bytes.fill(7));
    createVerifier(random);
    expect(random.mock.calls[0]?.[0]).toHaveLength(64);
  });

  it('state is 32 random bytes', () => {
    expect(createState()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createState()).not.toBe(createState());
  });

  it('the challenge is base64url(SHA-256(verifier)), the RFC 7636 appendix B example', async () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    expect(await codeChallenge(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    const v = createVerifier();
    expect(await codeChallenge(v)).toBe(createHash('sha256').update(v).digest('base64url'));
  });

  it('the authorize URL asks for code with S256 and the four read scopes, nothing else', () => {
    const url = new URL(
      authorizeUrl({
        clientId: 'abc',
        redirectUri: 'https://music.example/import',
        state: 's1',
        challenge: 'c1',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://accounts.spotify.com/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'abc',
      response_type: 'code',
      redirect_uri: 'https://music.example/import',
      scope: 'playlist-read-private playlist-read-collaborative user-library-read user-follow-read',
      state: 's1',
      code_challenge_method: 'S256',
      code_challenge: 'c1',
    });
    expect(SPOTIFY_SCOPES).toHaveLength(4);
    expect(
      authorizeUrl({
        clientId: 'a',
        redirectUri: 'r',
        state: 's',
        challenge: 'c',
        accountsUrl: 'http://127.0.0.1:8790',
      }),
    ).toMatch(/^http:\/\/127\.0\.0\.1:8790\/authorize\?/);
  });

  it('reads the redirect: a code, a refusal, or nothing', () => {
    expect(readCallback('?code=c&state=s')).toEqual({ kind: 'code', code: 'c', state: 's' });
    expect(readCallback('?error=access_denied&state=s')).toEqual({
      kind: 'error',
      error: 'access_denied',
      state: 's',
    });
    expect(readCallback('?code=c')).toEqual({ kind: 'none' });
    expect(readCallback('?state=s')).toEqual({ kind: 'none' });
    expect(readCallback('')).toEqual({ kind: 'none' });
  });

  it('compares state exactly, and an empty state never matches', () => {
    expect(sameState('abc', 'abc')).toBe(true);
    expect(sameState('abc', 'abd')).toBe(false);
    expect(sameState('abc', 'abcd')).toBe(false);
    expect(sameState('', '')).toBe(false);
  });

  it('client ids are 32 hex characters', () => {
    expect(isSpotifyClientId('0123456789abcdef0123456789ABCDEF')).toBe(true);
    expect(isSpotifyClientId(' 0123456789abcdef0123456789abcdef ')).toBe(true);
    expect(isSpotifyClientId('0123456789abcdef')).toBe(false);
    expect(isSpotifyClientId('0123456789abcdef0123456789abcdeg')).toBe(false);
  });

  it('knows which redirect addresses Spotify accepts', () => {
    expect(spotifyAcceptsRedirect('https://music.example/import')).toBe(true);
    expect(spotifyAcceptsRedirect('http://127.0.0.1:5173/import')).toBe(true);
    expect(spotifyAcceptsRedirect('http://[::1]:5173/import')).toBe(true);
    expect(spotifyAcceptsRedirect('http://localhost:5173/import')).toBe(false);
    expect(spotifyAcceptsRedirect('http://100.64.0.2:5173/import')).toBe(false);
    expect(spotifyAcceptsRedirect('not a url')).toBe(false);
  });
});

describe('exchangeCode', () => {
  it('posts the code and the verifier, no secret, and keeps only the access token', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      json({ access_token: 'A', refresh_token: 'R', expires_in: 3600, token_type: 'Bearer' }),
    );
    const got = await exchangeCode({
      clientId: 'id',
      code: 'C',
      redirectUri: 'https://x/import',
      verifier: 'V',
      fetch: fetch as unknown as typeof globalThis.fetch,
      now: () => 1000,
    });
    expect(got).toEqual({ accessToken: 'A', expiresAt: 1000 + 3_600_000 });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://accounts.spotify.com/api/token');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('omit');
    const body = new URLSearchParams(String(init?.body));
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'authorization_code',
      code: 'C',
      redirect_uri: 'https://x/import',
      client_id: 'id',
      code_verifier: 'V',
    });
    expect(String(init?.body)).not.toMatch(/secret/);
  });

  it('says refused for a 400 (bad code or verifier), server for a 5xx or a bad body, network when offline', async () => {
    const base = { clientId: 'i', code: 'c', redirectUri: 'r', verifier: 'v' };
    const as = (f: () => Promise<Response>) => f as unknown as typeof fetch;
    await expect(
      exchangeCode({
        ...base,
        fetch: as(async () => json({ error: 'invalid_grant' }, { status: 400 })),
      }),
    ).rejects.toMatchObject({ reason: 'refused' });
    await expect(
      exchangeCode({ ...base, fetch: as(async () => new Response('', { status: 503 })) }),
    ).rejects.toMatchObject({ reason: 'server' });
    await expect(
      exchangeCode({ ...base, fetch: as(async () => json({ nope: 1 })) }),
    ).rejects.toMatchObject({ reason: 'server' });
    await expect(
      exchangeCode({
        ...base,
        fetch: as(async () => {
          throw new TypeError('offline');
        }),
      }),
    ).rejects.toMatchObject({ reason: 'network' });
  });

  it('defaults to an hour when Spotify does not say', async () => {
    const got = await exchangeCode({
      clientId: 'i',
      code: 'c',
      redirectUri: 'r',
      verifier: 'v',
      fetch: (async () => json({ access_token: 'A' })) as unknown as typeof fetch,
      now: () => 0,
    });
    expect(got.expiresAt).toBe(3_600_000);
  });
});

describe('the Web API reader', () => {
  it('sends the bearer token, never cookies, to the API base', async () => {
    const fetch = vi.fn(async (_u: string, _i?: RequestInit) => json({ id: 'me' }));
    const client = createSpotifyClient({
      token,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    expect(await client.get('/me')).toEqual({ id: 'me' });
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.spotify.com/v1/me');
    expect(fetch.mock.calls[0]?.[1]?.headers).toEqual({ authorization: 'Bearer tok' });
    expect(fetch.mock.calls[0]?.[1]?.credentials).toBe('omit');
  });

  it('never sends the token to another host, whatever a next link says', async () => {
    const fetch = vi.fn(async () => json({}));
    const client = createSpotifyClient({
      token,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    await expect(client.get('https://evil.example/v1/me')).rejects.toMatchObject({
      reason: 'server',
    });
    await expect(client.get('https://api.spotify.com/elsewhere')).rejects.toMatchObject({
      reason: 'server',
    });
    await expect(client.get('https://api.spotify.com/v1evil/me')).rejects.toMatchObject({
      reason: 'server',
    });
    await expect(client.get('::nonsense')).rejects.toMatchObject({ reason: 'server' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('waits out a 429 for Retry-After seconds, says so, then carries on', async () => {
    const answers = [
      new Response('', { status: 429, headers: { 'retry-after': '3' } }),
      json({ ok: true }),
    ];
    const sleep = vi.fn(async () => undefined);
    const onWait = vi.fn();
    const client = createSpotifyClient({
      token,
      fetch: (async () => answers.shift()!) as unknown as typeof fetch,
      sleep,
      onWait,
    });
    expect(await client.get('/me')).toEqual({ ok: true });
    expect(sleep).toHaveBeenCalledWith(3000, undefined);
    expect(onWait).toHaveBeenCalledWith(3);
  });

  it('gives up with rateLimited when Spotify asks for a longer wait than allowed', async () => {
    const client = createSpotifyClient({
      token,
      fetch: (async () =>
        new Response('', {
          status: 429,
          headers: { 'retry-after': '86400' },
        })) as unknown as typeof fetch,
      sleep: async () => undefined,
    });
    const error = await client.get('/me').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SpotifyError);
    expect(error).toMatchObject({ reason: 'rateLimited', retryAfter: 86400 });
  });

  it('waits at least a second on Retry-After 0, and stops after ten 429s in a row', async () => {
    const fetch = vi.fn(
      async () => new Response('', { status: 429, headers: { 'retry-after': '0' } }),
    );
    const sleep = vi.fn(async () => undefined);
    const client = createSpotifyClient({
      token,
      fetch: fetch as unknown as typeof globalThis.fetch,
      sleep,
    });
    await expect(client.get('/me')).rejects.toMatchObject({ reason: 'rateLimited', retryAfter: 1 });
    expect(fetch).toHaveBeenCalledTimes(11);
    expect(sleep).toHaveBeenCalledTimes(10);
    expect(new Set(sleep.mock.calls.map((c) => (c as unknown[])[0]))).toEqual(new Set([1000]));
  });

  it('retries a 5xx three times with growing waits, then says server', async () => {
    const fetch = vi.fn(async () => new Response('', { status: 502 }));
    const sleep = vi.fn(async () => undefined);
    const client = createSpotifyClient({
      token,
      fetch: fetch as unknown as typeof globalThis.fetch,
      sleep,
    });
    await expect(client.get('/me')).rejects.toMatchObject({ reason: 'server' });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([1000, 2000, 4000]);
  });

  it('names 401, 403, 404 and other failures', async () => {
    const reasonFor = async (status: number) =>
      createSpotifyClient({
        token,
        fetch: (async () => new Response('', { status })) as unknown as typeof fetch,
      })
        .get('/me')
        .catch((e: SpotifyError) => e.reason);
    expect(await reasonFor(401)).toBe('unauthorized');
    expect(await reasonFor(403)).toBe('forbidden');
    expect(await reasonFor(404)).toBe('forbidden');
    expect(await reasonFor(400)).toBe('server');
  });

  it('a cancel during a wait or a request says cancelled', async () => {
    const controller = new AbortController();
    const client = createSpotifyClient({
      token,
      signal: controller.signal,
      fetch: (async () =>
        new Response('', {
          status: 429,
          headers: { 'retry-after': '30' },
        })) as unknown as typeof fetch,
    });
    const pending = client.get('/me');
    controller.abort();
    await expect(pending).rejects.toMatchObject({ reason: 'cancelled' });
    await expect(client.get('/me')).rejects.toMatchObject({ reason: 'cancelled' });
    const offline = createSpotifyClient({
      token,
      fetch: (async () => {
        throw new TypeError('down');
      }) as unknown as typeof fetch,
    });
    await expect(offline.get('/me')).rejects.toMatchObject({ reason: 'network' });
    const badBody = createSpotifyClient({
      token,
      fetch: (async () => new Response('not json')) as unknown as typeof fetch,
    });
    await expect(badBody.get('/me')).rejects.toMatchObject({ reason: 'server' });
  });

  it('abortableSleep resolves after the wait and rejects at once on an aborted signal', async () => {
    vi.useFakeTimers();
    const done = abortableSleep(1000);
    vi.advanceTimersByTime(1000);
    await expect(done).resolves.toBeUndefined();
    vi.useRealTimers();
    const controller = new AbortController();
    controller.abort();
    await expect(abortableSleep(1000, controller.signal)).rejects.toMatchObject({
      reason: 'cancelled',
    });
  });

  it('reads Retry-After as seconds or a date, 5 s otherwise', () => {
    expect(retryAfterSeconds('2')).toBe(2);
    expect(retryAfterSeconds('1.2')).toBe(2);
    expect(retryAfterSeconds(new Date(10_000).toUTCString(), 0)).toBe(10);
    expect(retryAfterSeconds(null)).toBe(5);
    expect(retryAfterSeconds('soon')).toBe(5);
  });
});

/** A paged endpoint of `n` numbered items, `size` a page, as Spotify links them. */
function pagedFetch(n: number, size: number) {
  return vi.fn(async (input: string) => {
    const url = new URL(input);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const items = Array.from({ length: Math.min(size, n - offset) }, (_, i) => offset + i);
    const next =
      offset + size < n
        ? `https://api.spotify.com/v1${url.pathname.slice(3)}?offset=${offset + size}`
        : null;
    return json({ items, next, total: n });
  });
}

describe('readAll', () => {
  it('follows next to the end and reports progress', async () => {
    const fetch = pagedFetch(250, 100);
    const client = createSpotifyClient({
      token,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    const onPage = vi.fn();
    const items = await readAll(client, '/me/tracks', { onPage });
    expect(items).toHaveLength(250);
    expect(items[249]).toBe(249);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(onPage.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      { read: 100, total: 250 },
      { read: 200, total: 250 },
      { read: 250, total: 250 },
    ]);
  });

  it('fails at maxPages when next never ends, rather than hand back a list cut short', async () => {
    const loop = createSpotifyClient({
      token,
      fetch: (async () =>
        json({
          items: [1],
          next: 'https://api.spotify.com/v1/me/tracks',
        })) as unknown as typeof fetch,
    });
    await expect(readAll(loop, '/me/tracks', { maxPages: 3 })).rejects.toMatchObject({
      reason: 'server',
    });
    const bad = createSpotifyClient({
      token,
      fetch: (async () => json({ nope: true })) as unknown as typeof fetch,
    });
    await expect(readAll(bad, '/me/tracks')).rejects.toMatchObject({ reason: 'server' });
  });

  it('a 429 in the middle of paging waits and resumes on the same page', async () => {
    const inner = pagedFetch(150, 100);
    let limited = false;
    const fetch = vi.fn(async (input: string) => {
      if (input.includes('offset=100') && !limited) {
        limited = true;
        return new Response('', { status: 429, headers: { 'retry-after': '1' } });
      }
      return inner(input);
    });
    const client = createSpotifyClient({
      token,
      fetch: fetch as unknown as typeof globalThis.fetch,
      sleep: async () => undefined,
    });
    expect(await readAll(client, '/me/tracks')).toHaveLength(150);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

const spotifyTrack = (over: Record<string, unknown> = {}) => ({
  type: 'track',
  id: 'sp1',
  name: 'Monkeys Spinning Monkeys',
  uri: 'spotify:track:sp1',
  duration_ms: 125_000,
  is_local: false,
  artists: [{ name: 'Kevin MacLeod' }, { name: ' Guest ' }],
  album: { name: 'Monkeys and Other Things' },
  external_ids: { isrc: 'us-rw1-14-00001' },
  ...over,
});

describe('mapping Spotify items to import rows', () => {
  it('maps a playlist entry (item, since February 2026) to the CSV import row shape', () => {
    expect(spotifyTrackToRow({ added_at: 'x', item: spotifyTrack() }, 4)).toEqual({
      index: 4,
      title: 'Monkeys Spinning Monkeys',
      artists: ['Kevin MacLeod', 'Guest'],
      album: 'Monkeys and Other Things',
      durationMs: 125_000,
      isrc: 'USRW11400001',
      uri: 'spotify:track:sp1',
    });
  });

  it('reads the older `track` key and a bare track too', () => {
    expect(spotifyTrackToRow({ track: spotifyTrack() }, 0)?.title).toBe('Monkeys Spinning Monkeys');
    expect(spotifyTrackToRow(spotifyTrack(), 0)?.title).toBe('Monkeys Spinning Monkeys');
  });

  it('keeps a local file or a track without ISRC (removed from some responses), with what it has', () => {
    const local = spotifyTrackToRow(
      {
        item: spotifyTrack({
          id: null,
          is_local: true,
          uri: 'spotify:local:a:b:c:1',
          external_ids: null,
          album: null,
          duration_ms: 0,
        }),
      },
      1,
    );
    expect(local).toEqual({
      index: 1,
      title: 'Monkeys Spinning Monkeys',
      artists: ['Kevin MacLeod', 'Guest'],
      album: '',
      uri: 'spotify:local:a:b:c:1',
    });
    expect(
      spotifyTrackToRow({ item: spotifyTrack({ external_ids: { isrc: 'nonsense' } }) }, 0),
    ).not.toHaveProperty('isrc');
  });

  it('skips episodes, removed tracks and nameless ones', () => {
    expect(spotifyTrackToRow({ item: spotifyTrack({ type: 'episode' }) }, 0)).toBeNull();
    expect(spotifyTrackToRow({ item: null }, 0)).toBeNull();
    expect(spotifyTrackToRow({ item: spotifyTrack({ name: '  ' }) }, 0)).toBeNull();
    expect(spotifyTrackToRow('junk', 0)).toBeNull();
  });

  it('numbers the kept rows in order and counts the skipped ones', () => {
    const { tracks, skipped } = spotifyRows([
      { item: spotifyTrack({ name: 'A' }) },
      { item: null },
      { item: spotifyTrack({ type: 'episode' }) },
      { item: spotifyTrack({ name: 'B' }) },
    ]);
    expect(tracks.map((t) => [t.index, t.title])).toEqual([
      [0, 'A'],
      [1, 'B'],
    ]);
    expect(skipped).toBe(2);
  });

  it('builds the paths for playlist items and Liked Songs', () => {
    expect(playlistItemsPath('a/b')).toBe('/playlists/a%2Fb/items?limit=100');
    expect(LIKED_SONGS_PATH).toBe('/me/tracks?limit=50');
  });
});

describe('readSources', () => {
  it('reads me, every page of playlists, the liked total and every followed artist', async () => {
    const playlists = Array.from({ length: 60 }, (_, i) => ({
      id: `p${i}`,
      name: i === 0 ? '  ' : `List ${i}`,
      collaborative: i === 2,
      owner: { id: i % 2 ? 'me' : 'someone' },
      ...(i === 3 ? { tracks: { total: 9 } } : { items: { total: i } }),
    }));
    const artists = [
      { id: 'a1', name: 'Kevin MacLeod' },
      { id: 'a2', name: '' },
      { id: 'a3', name: 'Lee Rosevere' },
    ];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      if (url.pathname === '/v1/me') return json({ id: 'me' });
      if (url.pathname === '/v1/me/playlists')
        return json({
          items: playlists.slice(offset, offset + 50),
          next: offset ? null : 'https://api.spotify.com/v1/me/playlists?offset=50',
          total: 60,
        });
      if (url.pathname === '/v1/me/tracks') return json({ items: [{}], next: null, total: 321 });
      if (url.pathname === '/v1/me/following') {
        expect(url.searchParams.get('type')).toBe('artist');
        const after = url.searchParams.get('after');
        return json({
          artists: {
            items: after ? artists.slice(2) : artists.slice(0, 2),
            next: after ? null : 'https://api.spotify.com/v1/me/following?type=artist&after=a2',
            total: 3,
          },
        });
      }
      return new Response('', { status: 404 });
    });
    const client = createSpotifyClient({
      token,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    const sources = await readSources(client);
    expect(sources.playlists).toHaveLength(60);
    // Readable first (own or collaborative), then the rest, each in Spotify's order.
    expect(sources.playlists.slice(0, 3).map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
    expect(sources.playlists.find((p) => p.id === 'p0')).toEqual({
      id: 'p0',
      name: 'p0',
      total: 0,
      readable: false,
    });
    expect(sources.playlists.find((p) => p.id === 'p3')?.total).toBe(9);
    expect(sources.likedTotal).toBe(321);
    expect(sources.artists).toEqual([
      { id: 'a1', name: 'Kevin MacLeod' },
      { id: 'a3', name: 'Lee Rosevere' },
    ]);
  });

  it('a refused followed-artists read leaves that list empty and keeps the rest', async () => {
    const client = createSpotifyClient({
      token,
      fetch: (async (input: string) => {
        const path = new URL(input).pathname;
        if (path === '/v1/me') return json({ id: 'me' });
        if (path === '/v1/me/tracks') return json({ items: [], total: 4, next: null });
        if (path === '/v1/me/following') return new Response('', { status: 403 });
        return json({ items: [{ id: 'p', name: 'P', owner: { id: 'me' } }], next: null });
      }) as unknown as typeof globalThis.fetch,
    });
    const sources = await readSources(client);
    expect(sources.artists).toEqual([]);
    expect(sources.likedTotal).toBe(4);
    expect(sources.playlists.map((p) => p.id)).toEqual(['p']);
  });

  it('a refused Liked Songs count leaves it at 0 and keeps the rest', async () => {
    const fetch = vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      if (path === '/v1/me') return json({ id: 'me' });
      if (path === '/v1/me/tracks') return new Response('', { status: 403 });
      if (path === '/v1/me/following') return json({ artists: { items: [], next: null } });
      return json({ items: [{ id: 'p', name: 'P', owner: { id: 'me' } }], next: null });
    });
    const client = createSpotifyClient({
      token,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    const sources = await readSources(client);
    expect(sources.likedTotal).toBe(0);
    expect(sources.playlists.map((p) => p.id)).toEqual(['p']);
    const failing = createSpotifyClient({
      token,
      fetch: (async (input: string) =>
        new URL(input).pathname === '/v1/me/tracks'
          ? new Response('', { status: 401 })
          : fetch(input)) as unknown as typeof globalThis.fetch,
    });
    await expect(readSources(failing)).rejects.toMatchObject({ reason: 'unauthorized' });
  });

  it('fails when /me is not a user', async () => {
    const client = createSpotifyClient({
      token,
      fetch: (async () => json({})) as unknown as typeof fetch,
    });
    await expect(readSources(client)).rejects.toMatchObject({ reason: 'server' });
  });
});

const artist = (id: string, name: string, over: Partial<Artist> = {}): Artist => ({
  id,
  name,
  isFavorite: false,
  playCount: 0,
  ...over,
});

describe('matchFollowedArtists', () => {
  it('finds followed artists in the library by normalized name, the rest stay missing in order', () => {
    const result = matchFollowedArtists(
      [
        { id: 's1', name: 'Beyoncé' },
        { id: 's2', name: 'Nobody Here' },
        { id: 's3', name: 'Simon & Garfunkel' },
        { id: 's1', name: 'Beyoncé' },
        { id: 's4', name: 'Also Missing' },
      ],
      [artist('j1', 'Beyonce'), artist('j2', 'Simon and Garfunkel'), artist('j3', '')],
    );
    expect(result.inLibrary.map((m) => [m.spotify.id, m.artist.id])).toEqual([
      ['s1', 'j1'],
      ['s3', 'j2'],
    ]);
    expect(result.missing.map((a) => a.id)).toEqual(['s2', 's4']);
  });

  it('two followed artists of one name are one library artist, listed once', () => {
    const result = matchFollowedArtists(
      [
        { id: 'us', name: 'Nirvana' },
        { id: 'uk', name: 'Nirvana' },
      ],
      [artist('n', 'Nirvana')],
    );
    expect(result.inLibrary.map((m) => m.spotify.id)).toEqual(['us']);
    expect(result.missing).toEqual([]);
  });

  it('with two library artists of one name, picks the favourite, then the one played more', () => {
    const followed = [{ id: 's', name: 'Twin' }];
    expect(
      matchFollowedArtists(followed, [
        artist('a', 'Twin', { playCount: 9 }),
        artist('b', 'Twin', { isFavorite: true }),
      ]).inLibrary[0]?.artist.id,
    ).toBe('b');
    expect(
      matchFollowedArtists(followed, [
        artist('a', 'Twin', { playCount: 1 }),
        artist('b', 'Twin', { playCount: 5 }),
      ]).inLibrary[0]?.artist.id,
    ).toBe('b');
  });
});
