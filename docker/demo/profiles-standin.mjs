#!/usr/bin/env node
/**
 * A Jellyfin stand-in with two users, for trying family profiles (F73) without creating a user or
 * writing anything on a real server.
 *
 *   RENAISSANCE_DEMO_URL=… RENAISSANCE_DEMO_USER=… RENAISSANCE_DEMO_PASSWORD=… \
 *     node docker/demo/profiles-standin.mjs           # http://127.0.0.1:8798
 *
 * Two users sign in here: the demo account (its own user name and password, checked against the
 * demo server) and a second, non-administrator user, "Kid" with the password "kid" (both can be
 * changed with PROFILES_STANDIN_KID_NAME and _PASSWORD). Quick Connect works too: the code is
 * approved as Kid after five seconds. Each sign-in gets a stand-in token; the demo server's own
 * token never leaves this process.
 *
 * Reads pass through to the demo server with the stand-in's one session, Kid's user id swapped for
 * the demo user's. Each user's favourites and plays are kept here, in memory, and laid over every
 * answer, so the two users see their own hearts and play counts. Every write (favourites, play
 * reports, sign-out) is answered here and never sent on. About a quarter of the songs (by id) are
 * rated "Explicit", so a kid-safe profile has something to hide. `POST /standin/end?user=Kid` ends
 * that user's tokens, as an administrator would in the dashboard. The socket is refused. Each
 * write is printed; the address and the tokens never are.
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export const DEFAULT_PORT = 8798;
export const KID_ID = '6b1d0000000000000000000000000001';

/** A song id this stand-in rates "Explicit": about one in four, the same every run. */
export function explicitById(id) {
  return /[0-3]$/i.test(id);
}

export function tokenOf(req) {
  const auth = req.headers.authorization ?? '';
  const quoted = /Token="([^"]+)"/i.exec(auth);
  if (quoted) return quoted[1];
  const emby = req.headers['x-emby-token'];
  if (typeof emby === 'string' && emby) return emby;
  const url = new URL(req.url ?? '/', 'http://standin');
  return url.searchParams.get('api_key') ?? url.searchParams.get('ApiKey') ?? undefined;
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

/**
 * The handler. `target` is the demo server, `demo` its account ({ user, password }), `fetch`
 * reaches it (tests pass a fake), `kid` the second user's name and password.
 */
export function createProfilesStandin({
  target,
  demo,
  kid = { name: 'Kid', password: 'kid' },
  fetch: doFetch = fetch,
  log = () => undefined,
  quickConnectDelayMs = 5000,
}) {
  const base = target.replace(/\/+$/, '');
  /** The stand-in's own session on the demo server, made on first use. */
  let upstream = null;
  /** Stand-in token -> user record. */
  const tokens = new Map();
  /** User id -> { favorites: Set, plays: Map<id, { count, last }> }. */
  const state = new Map();
  /** Quick Connect secret -> { code, started }. */
  const quick = new Map();

  const userState = (id) => {
    if (!state.has(id)) state.set(id, { favorites: new Set(), plays: new Map() });
    return state.get(id);
  };

  async function signInUpstream() {
    if (upstream) return upstream;
    const res = await doFetch(`${base}/Users/AuthenticateByName`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization:
          'MediaBrowser Client="Renaissance profiles stand-in", Device="stand-in", DeviceId="renaissance-profiles-standin", Version="1"',
      },
      body: JSON.stringify({ Username: demo.user, Pw: demo.password }),
    });
    if (!res.ok) throw new Error(`demo sign-in answered ${res.status}`);
    const body = await res.json();
    upstream = { token: body.AccessToken, userId: body.User.Id, userName: body.User.Name };
    return upstream;
  }

  function issue(user) {
    const token = `standin-${randomBytes(16).toString('hex')}`;
    tokens.set(token, user);
    return {
      User: {
        Id: user.id,
        Name: user.name,
        ServerId: 'standin',
        Policy: { IsAdministrator: user.admin, EnableContentDeletion: false },
      },
      AccessToken: token,
      ServerId: 'standin',
    };
  }

  const kidUser = { id: KID_ID, name: kid.name, admin: false };

  function send(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }

  /** Lay this user's hearts and plays over every item, and the stand-in's ratings over songs. */
  function overlay(value, user) {
    if (Array.isArray(value)) return value.forEach((v) => overlay(v, user));
    if (!value || typeof value !== 'object') return;
    if (typeof value.Id === 'string' && (value.Type || value.UserData)) {
      const mine = userState(user.id);
      const play = mine.plays.get(value.Id);
      value.UserData = {
        ...(value.UserData ?? {}),
        IsFavorite: mine.favorites.has(value.Id),
        PlayCount: play?.count ?? 0,
        LastPlayedDate: play?.last ?? null,
        Played: !!play,
        PlaybackPositionTicks: 0,
      };
      if (value.Type === 'Audio' && explicitById(value.Id)) value.OfficialRating = 'Explicit';
    }
    for (const key of ['Items', 'SearchHints'])
      if (Array.isArray(value[key])) overlay(value[key], user);
  }

  function swapUser(text, user, up) {
    return user.id === up.userId ? text : text.split(user.id).join(up.userId);
  }

  async function forward(req, res, url, user) {
    const up = await signInUpstream();
    const path = swapUser(url.pathname, user, up);
    const query = new URLSearchParams();
    for (const [k, v] of url.searchParams) {
      if (/^(api_?key)$/i.test(k)) query.set(k, up.token);
      else query.set(k, swapUser(v, user, up));
    }
    const headers = {
      Authorization: `MediaBrowser Client="Renaissance profiles stand-in", Device="stand-in", DeviceId="renaissance-profiles-standin", Version="1", Token="${up.token}"`,
    };
    if (req.headers.range) headers.Range = req.headers.range;
    if (req.headers.accept) headers.Accept = req.headers.accept;
    const qs = query.toString();
    const upstreamRes = await doFetch(`${base}${path}${qs ? `?${qs}` : ''}`, {
      method: 'GET',
      headers,
    });
    const type = upstreamRes.headers.get('content-type') ?? '';
    if (type.includes('application/json')) {
      const body = await upstreamRes.json();
      overlay(body, user);
      if (body && typeof body === 'object' && body.Id === up.userId && 'Policy' in body) {
        // `/Users/{id}` for Kid: Kid, not the demo user.
        Object.assign(body, { Id: user.id, Name: user.name });
        body.Policy = { ...body.Policy, IsAdministrator: user.admin };
      }
      return send(res, upstreamRes.status, body);
    }
    const out = {};
    for (const name of [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'etag',
      'cache-control',
    ])
      if (upstreamRes.headers.get(name)) out[name] = upstreamRes.headers.get(name);
    res.writeHead(upstreamRes.status, out);
    if (!upstreamRes.body) return res.end();
    for await (const chunk of upstreamRes.body) res.write(chunk);
    res.end();
  }

  /** Writes, answered here. */
  function write(req, res, url, user, body) {
    const mine = userState(user.id);
    const fav = /\/FavoriteItems\/([^/]+)$/.exec(url.pathname);
    if (fav) {
      if (req.method === 'POST') mine.favorites.add(fav[1]);
      else mine.favorites.delete(fav[1]);
      log(`favourite ${req.method === 'POST' ? 'added' : 'removed'} for ${user.name}`);
      return send(res, 200, { IsFavorite: req.method === 'POST', PlayCount: 0 });
    }
    if (url.pathname === '/Sessions/Playing/Stopped' || url.pathname === '/Sessions/Playing') {
      const item = (() => {
        try {
          return JSON.parse(body.toString() || '{}').ItemId ?? null;
        } catch {
          return null;
        }
      })();
      if (item && url.pathname === '/Sessions/Playing') {
        const play = mine.plays.get(item) ?? { count: 0, last: null };
        mine.plays.set(item, { count: play.count + 1, last: new Date().toISOString() });
        log(`play started for ${user.name}`);
      }
      return send(res, 204);
    }
    if (url.pathname === '/Sessions/Logout') {
      for (const [t, u] of tokens) if (u === user && t === tokenOf(req)) tokens.delete(t);
      log(`signed out: ${user.name}`);
      return send(res, 204);
    }
    log(`write kept here: ${req.method} ${url.pathname.replace(/[0-9a-f]{32}/gi, '<id>')}`);
    return send(res, 204);
  }

  return async function handle(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://standin');
      const body = req.method === 'GET' ? Buffer.alloc(0) : await readBody(req);
      if (url.pathname === '/standin/end' && req.method === 'POST') {
        const name = url.searchParams.get('user') ?? kid.name;
        let ended = 0;
        for (const [t, u] of tokens)
          if (u.name === name) {
            tokens.delete(t);
            ended += 1;
          }
        log(`ended ${ended} token(s) of ${name}`);
        return send(res, 200, { ended });
      }
      if (url.pathname === '/System/Info/Public') {
        return send(res, 200, {
          ServerName: 'Renaissance stand-in',
          Version: '10.10.7',
          Id: 'standin',
        });
      }
      if (url.pathname === '/Users/AuthenticateByName' && req.method === 'POST') {
        const { Username, Pw } = JSON.parse(body.toString() || '{}');
        if (Username === kid.name && Pw === kid.password) {
          log(`signed in: ${kid.name}`);
          return send(res, 200, issue(kidUser));
        }
        if (Username === demo.user && Pw === demo.password) {
          const up = await signInUpstream();
          log('signed in: the demo user');
          return send(res, 200, issue({ id: up.userId, name: up.userName, admin: true }));
        }
        return send(res, 401);
      }
      if (url.pathname === '/QuickConnect/Enabled') return send(res, 200, true);
      if (url.pathname === '/QuickConnect/Initiate' && req.method === 'POST') {
        const secret = randomBytes(16).toString('hex');
        const code = String(100000 + (randomBytes(3).readUIntBE(0, 3) % 900000));
        quick.set(secret, { code, started: Date.now() });
        log(
          `quick connect code ${code} (approved as ${kid.name} in ${quickConnectDelayMs / 1000} s)`,
        );
        return send(res, 200, { Code: code, Secret: secret, Authenticated: false });
      }
      if (url.pathname === '/QuickConnect/Connect') {
        const entry = quick.get(url.searchParams.get('secret') ?? '');
        if (!entry) return send(res, 404);
        const ok = Date.now() - entry.started >= quickConnectDelayMs;
        return send(res, 200, { Code: entry.code, Secret: 'x', Authenticated: ok });
      }
      if (url.pathname === '/Users/AuthenticateWithQuickConnect' && req.method === 'POST') {
        const { Secret } = JSON.parse(body.toString() || '{}');
        const entry = quick.get(Secret ?? '');
        if (!entry || Date.now() - entry.started < quickConnectDelayMs) return send(res, 401);
        quick.delete(Secret);
        log(`signed in with quick connect: ${kid.name}`);
        return send(res, 200, issue(kidUser));
      }
      if (url.pathname === '/socket') return send(res, 404);
      const user = tokens.get(tokenOf(req) ?? '');
      if (!user && req.method === 'GET' && /^\/Items\/[^/]+\/Images\//.test(url.pathname)) {
        // Pictures are anonymous on Jellyfin.
        const up = await signInUpstream();
        return await forward(req, res, url, { id: up.userId, name: 'anonymous', admin: false });
      }
      if (!user) return send(res, 401);
      if (url.pathname === '/Users/Me') {
        return send(res, 200, {
          Id: user.id,
          Name: user.name,
          Policy: { IsAdministrator: user.admin },
        });
      }
      if (req.method !== 'GET') return write(req, res, url, user, body);
      return await forward(req, res, url, user);
    } catch (error) {
      log(`error: ${error instanceof Error ? error.message : 'unknown'}`);
      if (!res.headersSent) send(res, 502);
      else res.end();
    }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const target = process.env.RENAISSANCE_DEMO_URL;
  const user = process.env.RENAISSANCE_DEMO_USER;
  const password = process.env.RENAISSANCE_DEMO_PASSWORD;
  if (!target || !user || !password) {
    console.error('Set RENAISSANCE_DEMO_URL, RENAISSANCE_DEMO_USER and RENAISSANCE_DEMO_PASSWORD.');
    process.exit(1);
  }
  const port = Number(process.env.PROFILES_STANDIN_PORT ?? DEFAULT_PORT);
  const handler = createProfilesStandin({
    target,
    demo: { user, password },
    kid: {
      name: process.env.PROFILES_STANDIN_KID_NAME ?? 'Kid',
      password: process.env.PROFILES_STANDIN_KID_PASSWORD ?? 'kid',
    },
    log: (line) => console.log(`[profiles stand-in] ${line}`),
  });
  createServer((req, res) => void handler(req, res)).listen(port, '127.0.0.1', () => {
    console.log(`[profiles stand-in] http://127.0.0.1:${port}`);
  });
}
