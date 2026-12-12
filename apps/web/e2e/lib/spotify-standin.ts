/**
 * A stand-in of Spotify's accounts service and Web API for the sign-in import (F59), so it can be
 * tested without anyone's Spotify account or developer app. It checks what Spotify checks: the
 * client id, the S256 challenge against the verifier, the redirect address on both legs, a code
 * used once, no client secret, the bearer token on every API call. It answers in the February 2026
 * shapes (`/playlists/{id}/items`, the song under `item`), pages like Spotify (`next` links,
 * cursors for followed artists) and can answer 429 with Retry-After.
 *
 * Used three ways: unit tests call `handle` through a fake `fetch`, Playwright routes the real
 * Spotify hosts to `handle`, and `node apps/web/e2e/lib/spotify-standin.ts` serves it on
 * http://127.0.0.1:8790 for trying the screen by hand (build the web app with
 * VITE_SPOTIFY_ACCOUNTS_URL=http://127.0.0.1:8790 and VITE_SPOTIFY_API_URL=http://127.0.0.1:8790/v1).
 * Plain erasable TypeScript with node: imports only, so Node runs it as it is.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

export const STANDIN_CLIENT_ID = '0123456789abcdef0123456789abcdef';

export interface StandinTrack {
  name: string;
  artists: string[];
  album: string;
  durationMs: number;
  isrc?: string;
}

export interface StandinPlaylist {
  id: string;
  name: string;
  /** Owned by the signed-in user (readable); otherwise followed only, and its items answer 403. */
  own: boolean;
  tracks: StandinTrack[];
}

export interface StandinOptions {
  clientId?: string;
  /** Redirect addresses registered in the "app"; by default any http://127.0.0.1 or https address. */
  redirectUris?: string[];
  playlists?: StandinPlaylist[];
  liked?: StandinTrack[];
  artists?: string[];
  /** Answer 429 once on the first request whose path and query contain this text. */
  rateLimitOnce?: { match: string; retryAfter: number };
  /** The person presses Cancel on the consent page. */
  deny?: boolean;
}

export interface StandinRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | null;
}

export interface StandinResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const song = (name: string, artist: string, album: string, isrc?: string): StandinTrack => ({
  name,
  artists: [artist],
  album,
  durationMs: 30_000,
  ...(isrc ? { isrc } : {}),
});

/** Songs that the e2e Jellyfin stand-in (`fake-jellyfin.ts`) holds, and some it does not. */
export const DEFAULT_PLAYLISTS: StandinPlaylist[] = [
  {
    id: 'pl-road',
    name: 'Road Trip',
    own: true,
    tracks: [
      song('Monkeys Spinning Monkeys', 'Kevin MacLeod', 'Monkeys and Other Things'),
      song('Sneaky Snitch', 'Kevin MacLeod', 'Monkeys and Other Things'),
      song('Not Here At All', 'Nobody Known', 'Elsewhere'),
    ],
  },
  {
    id: 'pl-big',
    name: 'Everything',
    own: true,
    // 105 entries: two pages of 100.
    tracks: Array.from({ length: 105 }, (_, i) =>
      i === 0
        ? song('Thinking It Over', 'Lee Rosevere', 'Music for Podcasts')
        : song(`Filler ${i}`, 'Filler Band', 'Fillers'),
    ),
  },
  {
    id: 'pl-theirs',
    name: 'Top 50 Global',
    own: false,
    tracks: [song('Somebody Else’s Hit', 'Pop Star', 'Charts')],
  },
];

export const DEFAULT_LIKED: StandinTrack[] = [
  song('Fluffing a Duck', 'Kevin MacLeod', 'Monkeys and Other Things'),
  song('Under Suspicion', 'Lee Rosevere', 'Music for Podcasts'),
  ...Array.from({ length: 58 }, (_, i) => song(`Liked ${i}`, 'Someone', 'Liked Album')),
];

export const DEFAULT_ARTISTS = ['Kevin MacLeod', 'Lee Rosevere', 'Nobody Known'];

const ME = 'standin-user';

function b64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

export function createSpotifyStandin(options: StandinOptions = {}) {
  const clientId = options.clientId ?? STANDIN_CLIENT_ID;
  const playlists = options.playlists ?? DEFAULT_PLAYLISTS;
  const liked = options.liked ?? DEFAULT_LIKED;
  const artists = options.artists ?? DEFAULT_ARTISTS;
  const codes = new Map<string, { challenge: string; redirectUri: string; clientId: string }>();
  const tokens = new Set<string>();
  let limited = false;
  /** Every request, for tests to read: method, path and query, and whether it carried a bearer. */
  const log: { method: string; path: string; bearer: boolean }[] = [];

  const registered = (uri: string): boolean =>
    options.redirectUris
      ? options.redirectUris.includes(uri)
      : /^(https:\/\/|http:\/\/127\.0\.0\.1[:/])/.test(uri);

  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  };
  const json = (status: number, body: unknown, extra: Record<string, string> = {}) => ({
    status,
    headers: { 'content-type': 'application/json', ...cors, ...extra },
    body: JSON.stringify(body),
  });

  const trackObject = (t: StandinTrack, id: string) => ({
    type: 'track',
    id,
    name: t.name,
    uri: `spotify:track:${id}`,
    duration_ms: t.durationMs,
    is_local: false,
    artists: t.artists.map((name) => ({ name })),
    album: { name: t.album },
    ...(t.isrc ? { external_ids: { isrc: t.isrc } } : {}),
  });

  const page = (url: URL, all: unknown[], defaultLimit: number) => {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const limit = Math.min(Number(url.searchParams.get('limit') ?? defaultLimit), defaultLimit);
    const next = new URL(url);
    next.searchParams.set('offset', String(offset + limit));
    next.searchParams.set('limit', String(limit));
    return {
      items: all.slice(offset, offset + limit),
      total: all.length,
      limit,
      offset,
      next: offset + limit < all.length ? next.toString() : null,
    };
  };

  function api(url: URL, path: string): StandinResponse {
    if (path === '/v1/me') return json(200, { id: ME, display_name: 'Stand-in' });
    if (path === '/v1/me/playlists') {
      const all = playlists.map((p) => ({
        id: p.id,
        name: p.name,
        collaborative: false,
        owner: { id: p.own ? ME : 'spotify' },
        items: { href: `${url.origin}/v1/playlists/${p.id}/items`, total: p.tracks.length },
      }));
      return json(200, page(url, all, 50));
    }
    const items = /^\/v1\/playlists\/([^/]+)\/items$/.exec(path);
    if (items) {
      const playlist = playlists.find((p) => p.id === decodeURIComponent(items[1] ?? ''));
      if (!playlist) return json(404, { error: { status: 404, message: 'Not found' } });
      if (!playlist.own) return json(403, { error: { status: 403, message: 'Forbidden' } });
      const all = playlist.tracks.map((t, i) => ({
        added_at: '2026-01-01T00:00:00Z',
        item: trackObject(t, `${playlist.id}-${i}`),
      }));
      return json(200, page(url, all, 100));
    }
    if (path === '/v1/me/tracks') {
      const all = liked.map((t, i) => ({
        added_at: '2026-01-01T00:00:00Z',
        track: trackObject(t, `liked-${i}`),
      }));
      return json(200, page(url, all, 50));
    }
    if (path === '/v1/me/following' && url.searchParams.get('type') === 'artist') {
      const all = artists.map((name, i) => ({ id: `artist-${i}`, name, type: 'artist' }));
      const after = url.searchParams.get('after');
      const start = after ? all.findIndex((a) => a.id === after) + 1 : 0;
      const limit = 2;
      const slice = all.slice(start, start + limit);
      const last = slice.at(-1);
      const next = new URL(url);
      if (last) next.searchParams.set('after', last.id);
      return json(200, {
        artists: {
          items: slice,
          total: all.length,
          cursors: { after: last?.id ?? null },
          next: start + limit < all.length ? next.toString() : null,
        },
      });
    }
    return json(404, { error: { status: 404, message: 'Service not found' } });
  }

  async function handle(request: StandinRequest): Promise<StandinResponse> {
    const url = new URL(request.url);
    const path = url.pathname;
    const headers = Object.fromEntries(
      Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const bearer = /^Bearer (.+)$/.exec(headers['authorization'] ?? '')?.[1];
    log.push({ method: request.method, path: `${path}${url.search}`, bearer: !!bearer });
    if (request.method === 'OPTIONS') return { status: 204, headers: cors, body: '' };

    if (path === '/authorize') {
      const q = url.searchParams;
      const redirectUri = q.get('redirect_uri') ?? '';
      if (
        q.get('client_id') !== clientId ||
        q.get('response_type') !== 'code' ||
        !registered(redirectUri)
      ) {
        return { status: 400, headers: { 'content-type': 'text/plain' }, body: 'INVALID_CLIENT' };
      }
      const back = new URL(redirectUri);
      back.searchParams.set('state', q.get('state') ?? '');
      const scopes = new Set((q.get('scope') ?? '').split(' '));
      const wanted = [
        'playlist-read-private',
        'playlist-read-collaborative',
        'user-library-read',
        'user-follow-read',
      ];
      if (options.deny) back.searchParams.set('error', 'access_denied');
      else if (
        q.get('code_challenge_method') !== 'S256' ||
        !q.get('code_challenge') ||
        !wanted.every((s) => scopes.has(s))
      ) {
        back.searchParams.set('error', 'invalid_request');
      } else {
        const code = b64url(randomBytes(24));
        codes.set(code, { challenge: q.get('code_challenge') ?? '', redirectUri, clientId });
        back.searchParams.set('code', code);
      }
      return { status: 302, headers: { location: back.toString() }, body: '' };
    }

    if (path === '/api/token' && request.method === 'POST') {
      const form = new URLSearchParams(request.body ?? '');
      const code = form.get('code') ?? '';
      const grant = codes.get(code);
      codes.delete(code);
      const verifier = form.get('code_verifier') ?? '';
      const ok =
        grant &&
        form.get('grant_type') === 'authorization_code' &&
        form.get('client_id') === grant.clientId &&
        form.get('redirect_uri') === grant.redirectUri &&
        !form.has('client_secret') &&
        !headers['authorization'] &&
        b64url(createHash('sha256').update(verifier).digest()) === grant.challenge;
      if (!ok) return json(400, { error: 'invalid_grant' });
      const token = b64url(randomBytes(24));
      tokens.add(token);
      return json(200, {
        access_token: token,
        token_type: 'Bearer',
        scope:
          'playlist-read-private playlist-read-collaborative user-library-read user-follow-read',
        expires_in: 3600,
        refresh_token: b64url(randomBytes(24)),
      });
    }

    if (path.startsWith('/v1/')) {
      if (!bearer || !tokens.has(bearer)) {
        return json(401, { error: { status: 401, message: 'Invalid access token' } });
      }
      const rule = options.rateLimitOnce;
      if (rule && !limited && `${path}${url.search}`.includes(rule.match)) {
        limited = true;
        return json(
          429,
          { error: { status: 429, message: 'API rate limit exceeded' } },
          {
            'retry-after': String(rule.retryAfter),
            'access-control-expose-headers': 'retry-after',
          },
        );
      }
      return api(url, path);
    }
    return json(404, { error: 'not found' });
  }

  /** A `fetch` that answers from the stand-in, for unit tests. */
  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const answer = await handle({
      method: init.method ?? 'GET',
      url,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: typeof init.body === 'string' ? init.body : null,
    });
    return new Response(answer.status === 204 ? null : answer.body, {
      status: answer.status,
      headers: answer.headers,
    });
  };

  return { handle, fetch, log, tokens };
}

/** Serve the stand-in over HTTP, for trying the screen by hand. */
export function serveSpotifyStandin(port = 8790, options: StandinOptions = {}) {
  const standin = createSpotifyStandin(options);
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void standin
        .handle({
          method: req.method ?? 'GET',
          url: `http://127.0.0.1:${port}${req.url ?? '/'}`,
          headers: Object.fromEntries(
            Object.entries(req.headers).map(([k, v]) => [
              k,
              Array.isArray(v) ? v.join(',') : (v ?? ''),
            ]),
          ),
          body: Buffer.concat(chunks).toString('utf8'),
        })
        .then((answer) => {
          res.writeHead(answer.status, answer.headers);
          res.end(answer.body);
        });
    });
  });
  server.listen(port, '127.0.0.1');
  return server;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const port = Number(process.env['PORT'] ?? 8790);
  serveSpotifyStandin(port, {
    rateLimitOnce: { match: '/me/tracks?limit=50&offset=50', retryAfter: 2 },
  });
  console.log(`Spotify stand-in on http://127.0.0.1:${port}; client id ${STANDIN_CLIENT_ID}`);
}
