/**
 * A local stand-in for Last.fm's and ListenBrainz's APIs (F60), so scrobbling can be tried and
 * tested without anyone's real account. It checks Last.fm signatures with its own API secret,
 * approves every Last.fm auth at once (the real page asks the person), and keeps what it receives.
 *
 *   node --import tsx test/scrobble-standin.ts            # from apps/hub; port 8799
 *
 * Then start the hub with
 *   LASTFM_API_KEY=standin-key LASTFM_API_SECRET=standin-secret
 *   LASTFM_API_URL=http://127.0.0.1:8799/lastfm/2.0/ LASTFM_AUTH_URL=http://127.0.0.1:8799/lastfm/auth/
 *   LISTENBRAINZ_API_URL=http://127.0.0.1:8799/listenbrainz
 * and paste `standin-lb-token` as the ListenBrainz token. `GET /_standin/received` lists what came in.
 * The ListenBrainz side also answers the reads of the "From ListenBrainz" mix (F49,
 * `listenbrainz-reads-standin.ts`).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';

import { listenBrainzRead } from './listenbrainz-reads-standin.js';

export const STANDIN_API_KEY = 'standin-key';
export const STANDIN_API_SECRET = 'standin-secret';
export const STANDIN_LB_TOKEN = 'standin-lb-token';

export interface Received {
  service: 'lastfm' | 'listenbrainz';
  kind: 'now_playing' | 'scrobble';
  artist: string;
  title: string;
  album?: string;
  timestamp?: number;
}

export interface Standin {
  url: string;
  received: Received[];
  /** ListenBrainz read paths answered (F49 mix), in order. */
  reads: string[];
  /** The next `n` scrobbling calls of a service fail this way. */
  fail(service: 'lastfm' | 'listenbrainz', n: number, how: 'down' | 'revoked' | 'busy'): void;
  /** Every Last.fm session key stops working (the person revoked the app). */
  revokeSessions(): void;
  close(): Promise<void>;
}

function sign(params: Record<string, string>, secret: string): string {
  const text = Object.keys(params)
    .filter((k) => k !== 'format' && k !== 'callback' && k !== 'api_sig')
    .sort()
    .map((k) => `${k}${params[k]}`)
    .join('');
  return createHash('md5')
    .update(text + secret, 'utf8')
    .digest('hex');
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export async function startStandin(port = 0): Promise<Standin> {
  const tokens = new Set<string>();
  const sessions = new Set<string>();
  const received: Received[] = [];
  const reads: string[] = [];
  const failures: Record<
    'lastfm' | 'listenbrainz',
    { n: number; how: 'down' | 'revoked' | 'busy' }
  > = { lastfm: { n: 0, how: 'down' }, listenbrainz: { n: 0, how: 'down' } };
  const takeFailure = (service: 'lastfm' | 'listenbrainz') => {
    const f = failures[service];
    if (f.n <= 0) return null;
    f.n -= 1;
    return f.how;
  };

  async function lastfmApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
    if (params.api_key !== STANDIN_API_KEY)
      return json(res, 403, { error: 10, message: 'Invalid API key' });
    if (params.api_sig !== sign(params, STANDIN_API_SECRET))
      return json(res, 403, { error: 13, message: 'Invalid method signature supplied' });
    if (params.method === 'auth.getSession') {
      if (!params.token || !tokens.delete(params.token))
        return json(res, 403, { error: 14, message: 'Unauthorized Token' });
      const key = `standin-sk-${randomBytes(8).toString('hex')}`;
      sessions.add(key);
      return json(res, 200, { session: { name: 'standin-user', key, subscriber: 0 } });
    }
    const failure = takeFailure('lastfm');
    if (failure === 'down')
      return json(res, 503, { error: 16, message: 'Temporarily unavailable' });
    if (failure === 'busy') return json(res, 429, { error: 29, message: 'Rate limit exceeded' });
    if (failure === 'revoked' || !params.sk || !sessions.has(params.sk))
      return json(res, 403, { error: 9, message: 'Invalid session key' });
    if (params.method === 'track.updateNowPlaying') {
      received.push({
        service: 'lastfm',
        kind: 'now_playing',
        artist: params.artist ?? '',
        title: params.track ?? '',
        ...(params.album ? { album: params.album } : {}),
      });
      return json(res, 200, { nowplaying: {} });
    }
    if (params.method === 'track.scrobble') {
      received.push({
        service: 'lastfm',
        kind: 'scrobble',
        artist: params['artist[0]'] ?? '',
        title: params['track[0]'] ?? '',
        ...(params['album[0]'] ? { album: params['album[0]'] } : {}),
        timestamp: Number(params['timestamp[0]']),
      });
      return json(res, 200, { scrobbles: { '@attr': { accepted: 1, ignored: 0 } } });
    }
    return json(res, 400, { error: 3, message: 'Invalid Method' });
  }

  async function listenBrainzApi(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    query: URLSearchParams,
  ): Promise<void> {
    const token = (req.headers.authorization ?? '').replace(/^Token\s+/i, '');
    if (path === '/1/validate-token') {
      const failure = takeFailure('listenbrainz');
      if (failure === 'revoked') return json(res, 403, { code: 403, error: 'Forbidden' });
      if (failure === 'down') return json(res, 503, { code: 503, error: 'down' });
      return token === STANDIN_LB_TOKEN
        ? json(res, 200, {
            code: 200,
            message: 'Token valid.',
            valid: true,
            user_name: 'standin-lb',
          })
        : json(res, 200, { code: 200, message: 'Token invalid.', valid: false });
    }
    if (path === '/1/submit-listens' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req)) as {
        listen_type: string;
        payload: {
          listened_at?: number;
          track_metadata: { artist_name: string; track_name: string; release_name?: string };
        }[];
      };
      const failure = takeFailure('listenbrainz');
      if (failure === 'down') return json(res, 503, { code: 503, error: 'down' });
      if (failure === 'busy') return json(res, 429, { code: 429, error: 'slow down' });
      if (failure === 'revoked' || token !== STANDIN_LB_TOKEN)
        return json(res, 401, { code: 401, error: 'Invalid authorization token.' });
      for (const listen of body.payload)
        received.push({
          service: 'listenbrainz',
          kind: body.listen_type === 'playing_now' ? 'now_playing' : 'scrobble',
          artist: listen.track_metadata.artist_name,
          title: listen.track_metadata.track_name,
          ...(listen.track_metadata.release_name
            ? { album: listen.track_metadata.release_name }
            : {}),
          ...(listen.listened_at ? { timestamp: listen.listened_at } : {}),
        });
      return json(res, 200, { status: 'ok' });
    }
    if (req.method === 'GET') {
      // The mix's reads (F49): the person's token, as the hub sends it; a wrong one is refused.
      const read = listenBrainzRead(path, query);
      if (read) {
        const failure = takeFailure('listenbrainz');
        if (failure === 'down') return json(res, 503, { code: 503, error: 'down' });
        if (failure === 'busy') return json(res, 429, { code: 429, error: 'slow down' });
        if (failure === 'revoked' || token !== STANDIN_LB_TOKEN)
          return json(res, 401, { code: 401, error: 'Invalid authorization token.' });
        reads.push(path);
        return json(res, read.status, read.body);
      }
    }
    return json(res, 404, { code: 404, error: 'not found' });
  }

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://standin');
    void (async () => {
      if (url.pathname === '/lastfm/auth/' || url.pathname === '/lastfm/auth') {
        const cb = url.searchParams.get('cb');
        if (url.searchParams.get('api_key') !== STANDIN_API_KEY || !cb)
          return json(res, 400, { error: 'bad auth request' });
        const token = `standin-token-${randomBytes(8).toString('hex')}`;
        tokens.add(token);
        const back = new URL(cb);
        back.searchParams.set('token', token);
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (url.pathname.startsWith('/lastfm/2.0')) return lastfmApi(req, res);
      if (url.pathname.startsWith('/listenbrainz'))
        return listenBrainzApi(
          req,
          res,
          url.pathname.slice('/listenbrainz'.length),
          url.searchParams,
        );
      if (url.pathname === '/_standin/received') return json(res, 200, received);
      return json(res, 404, { error: 'not found' });
    })().catch((error: unknown) => json(res, 500, { error: String(error) }));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  const actual = typeof address === 'object' && address ? address.port : port;
  return {
    url: `http://127.0.0.1:${actual}`,
    received,
    reads,
    fail(service, n, how) {
      failures[service] = { n, how };
    },
    revokeSessions: () => sessions.clear(),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Pass a callback to `authUrl` and get back the token Last.fm would hand the browser. */
export async function approveLastfm(authUrl: string): Promise<URL> {
  const res = await fetch(authUrl, { redirect: 'manual' });
  return new URL(res.headers.get('location') ?? '');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const standin = await startStandin(Number(process.env.STANDIN_PORT ?? 8799));
  console.log(`Last.fm and ListenBrainz stand-in on ${standin.url}`);
}
