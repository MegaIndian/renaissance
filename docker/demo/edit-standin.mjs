#!/usr/bin/env node
/**
 * A Jellyfin stand-in for trying tag and metadata editing (F19) without writing to a real server.
 *
 *   RENAISSANCE_DEMO_URL=… RENAISSANCE_DEMO_USER=… RENAISSANCE_DEMO_PASSWORD=… \
 *     node docker/demo/edit-standin.mjs            # http://127.0.0.1:8797, hub key "standin"
 *
 * Reads (and sign-in) pass through to the Jellyfin at RENAISSANCE_DEMO_URL. The hub's key
 * (`standin`) is swapped for a session the stand-in signs in with (the demo user), so the hub reads
 * the demo library too. Item updates (`POST /Items/{id}`) and covers (an upload, a removal, and
 * a picked cover, kept as a placeholder picture since nothing is fetched from a named address)
 * are kept here, in memory, and laid over every JSON answer that carries the item, so a reload
 * reads them back. Every other write is answered here and never sent on, and the socket is
 * refused. Like Jellyfin, a write from a user who is not an administrator is refused with 403: the
 * token `member` is always a member, and `EDIT_STANDIN_ROLE=member` makes every signed-in user one.
 * Each write is printed; the address and the tokens never are.
 */
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export const STANDIN_KEY = 'standin';
export const DEFAULT_PORT = 8797;

/** The item fields an update may change here; the rest of the posted item is ignored. */
export const EDIT_KEYS = [
  'Name',
  'Album',
  'AlbumArtist',
  'AlbumArtists',
  'Artists',
  'ArtistItems',
  'IndexNumber',
  'ParentIndexNumber',
  'ProductionYear',
  'PremiereDate',
  'Genres',
  'GenreItems',
];

/** The hosts a picked cover may come from (as the hub allows): nothing else is fetched. */
export const COVER_HOSTS = [
  'coverartarchive.org',
  'archive.org',
  'cdn-images.dzcdn.net',
  'e-cdns-images.dzcdn.net',
  'cdns-images.dzcdn.net',
];

/** The picture's address rebuilt on a known cover host, or null for any other address. */
export function coverUrl(text) {
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port)
    return null;
  const name = parsed.hostname.toLowerCase();
  const host = COVER_HOSTS.find((h) => name === h);
  if (!host) return null;
  // Built on the listed host itself (a path such as `//other.host/x` stays a path on it); the
  // Cover Art Archive's redirects to its mirrors are followed.
  return `https://${host}/${parsed.pathname.replace(/^\/+/, '')}${parsed.search}`;
}

/** What a picked cover looks like here: a plain square with a note, never the picture itself. */
export const PICKED_COVER =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600"><rect width="600" height="600" fill="#2f5fd0"/><text x="300" y="310" font-family="sans-serif" font-size="40" fill="#fff" text-anchor="middle">picked cover</text></svg>';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};

export function tokenOf(req) {
  const auth = req.headers.authorization ?? '';
  const quoted = /Token="([^"]+)"/i.exec(auth);
  if (quoted) return quoted[1];
  if (/^Bearer /i.test(auth)) return auth.slice(7).trim();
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
 * The request handler. `target` is the Jellyfin to read from, `readToken()` the session for the
 * hub's reads, `fetch` reaches the target (tests pass a fake), `role` what a signed-in user is.
 */
export function createEditStandin({
  target,
  readToken,
  fetch: doFetch = fetch,
  role = 'admin',
  log = () => undefined,
}) {
  const base = target.replace(/\/+$/, '');
  /** Item id to the edited fields, as last written here. */
  const edits = new Map();
  /** Album id to its cover: `{ type, bytes, tag }`, or null once removed here. */
  const covers = new Map();
  let saved = 0;

  const isAdmin = (token) => token === STANDIN_KEY || (token !== 'member' && role === 'admin');

  function send(res, status, body) {
    res.writeHead(status, { ...cors, 'Content-Type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }

  function overlay(value) {
    if (Array.isArray(value)) return value.forEach(overlay);
    if (!value || typeof value !== 'object') return;
    if (typeof value.Id === 'string') {
      const edit = edits.get(value.Id);
      if (edit) Object.assign(value, edit);
      if (covers.has(value.Id)) {
        const cover = covers.get(value.Id);
        const tags = (value.ImageTags ??= {});
        if (cover) tags.Primary = cover.tag;
        else delete tags.Primary;
      }
      if (typeof value.AlbumId === 'string' && covers.has(value.AlbumId)) {
        const cover = covers.get(value.AlbumId);
        if (cover) value.AlbumPrimaryImageTag = cover.tag;
        else delete value.AlbumPrimaryImageTag;
      }
    }
    if (Array.isArray(value.Items)) overlay(value.Items);
  }

  async function forward(req, res, url, token) {
    const headers = { ...req.headers };
    for (const name of ['host', 'origin', 'referer', 'accept-encoding', 'content-length'])
      delete headers[name];
    if (token === STANDIN_KEY) {
      const session = await readToken();
      headers.authorization = `MediaBrowser Client="Renaissance edit stand-in", Token="${session}"`;
      delete headers['x-emby-token'];
    }
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
    let answer;
    try {
      answer = await doFetch(`${base}${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body,
      });
    } catch {
      return send(res, 502, { error: 'the server to read from did not answer' });
    }
    const type = answer.headers.get('content-type') ?? '';
    const out = { ...cors, 'Content-Type': type || 'application/octet-stream' };
    for (const name of ['content-range', 'accept-ranges', 'cache-control', 'etag']) {
      const value = answer.headers.get(name);
      if (value) out[name] = value;
    }
    if (type.includes('json')) {
      const text = await answer.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        res.writeHead(answer.status, out);
        return res.end(text);
      }
      if (url.pathname.toLowerCase() === '/users/me' && json?.Policy) {
        json.Policy.IsAdministrator = role === 'admin';
      }
      overlay(json);
      res.writeHead(answer.status, out);
      return res.end(JSON.stringify(json));
    }
    const bytes = Buffer.from(await answer.arrayBuffer());
    out['Content-Length'] = String(bytes.length);
    res.writeHead(answer.status, out);
    res.end(bytes);
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://standin');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (method === 'OPTIONS') return send(res, 204);
    if (/^\/socket/i.test(path)) return send(res, 404);
    const token = tokenOf(req);

    if (method === 'GET' && path.toLowerCase() === '/users/me') {
      if (token === 'member')
        return send(res, 200, {
          Id: 'standin-member',
          Name: 'Member',
          Policy: { IsAdministrator: false },
        });
      // Jellyfin answers an API key's /Users/Me with 400: a key is not a user.
      if (token === STANDIN_KEY) return send(res, 400);
      return forward(req, res, url, token);
    }

    const image = /^\/Items\/([^/]+)\/Images\/Primary(?:\/0)?$/i.exec(path);
    if (image && (method === 'GET' || method === 'HEAD')) {
      const id = decodeURIComponent(image[1]);
      if (covers.has(id)) {
        const cover = covers.get(id);
        if (!cover) return send(res, 404);
        res.writeHead(200, {
          ...cors,
          'Content-Type': cover.type,
          'Content-Length': String(cover.bytes.length),
          'Cache-Control': 'no-cache',
        });
        return res.end(method === 'HEAD' ? undefined : cover.bytes);
      }
      return forward(req, res, url, token);
    }

    if (method !== 'GET' && method !== 'HEAD') {
      const item = /^\/Items\/([^/]+)$/i.exec(path);
      const download = /^\/Items\/([^/]+)\/RemoteImages\/Download$/i.exec(path);
      if (item || image || download) {
        if (!token) return send(res, 401);
        if (!isAdmin(token)) {
          await readBody(req);
          log(`refused (not an administrator): ${method} ${path}`);
          return send(res, 403, { error: 'forbidden' });
        }
      }
      if (item && method === 'POST') {
        const id = decodeURIComponent(item[1]);
        let dto;
        try {
          dto = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        } catch {
          return send(res, 400, { error: 'not JSON' });
        }
        const edit = { DateLastSaved: new Date(Date.now() + saved++).toISOString() };
        for (const key of EDIT_KEYS) if (key in dto) edit[key] = dto[key];
        edits.set(id, edit);
        log(`edited ${id}: ${JSON.stringify(edit.Name ?? '')}`);
        return send(res, 204);
      }
      if (image && method === 'POST') {
        const id = decodeURIComponent(image[1]);
        const text = (await readBody(req)).toString('utf8');
        const bytes = Buffer.from(text, 'base64');
        if (!bytes.length) return send(res, 400, { error: 'no image' });
        const type = (req.headers['content-type'] ?? 'image/jpeg').split(';')[0].trim();
        covers.set(id, { type, bytes, tag: `standin-${Date.now().toString(36)}-${saved++}` });
        log(`cover uploaded for ${id} (${bytes.length} bytes)`);
        return send(res, 204);
      }
      if (image && method === 'DELETE') {
        const id = decodeURIComponent(image[1]);
        covers.set(id, null);
        log(`cover removed for ${id}`);
        return send(res, 204);
      }
      if (download && method === 'POST') {
        const id = decodeURIComponent(download[1]);
        const from = coverUrl(url.searchParams.get('ImageUrl') ?? '');
        if (!from) return send(res, 400, { error: 'ImageUrl must be a cover host' });
        // Nothing is fetched from an address a caller named: the stand-in keeps a placeholder
        // picture in its place, and Undo puts back what was there before.
        covers.set(id, {
          type: 'image/svg+xml',
          bytes: Buffer.from(PICKED_COVER),
          tag: `standin-${Date.now().toString(36)}-${saved++}`,
        });
        log(`cover picked for ${id} from ${new URL(from).hostname} (a placeholder is kept here)`);
        return send(res, 204);
      }
      // Sign-in and Quick Connect are the only writes sent on; anything else stays here.
      if (/^\/(Users\/AuthenticateByName|QuickConnect\/)/i.test(path))
        return forward(req, res, url, token);
      await readBody(req);
      log(`kept here, not sent: ${method} ${path}`);
      return send(res, 204);
    }
    return forward(req, res, url, token);
  }

  return { handle, edits, covers };
}

/** Signs in to the target as the demo user once, and again when the session is refused. */
export function demoSession({ target, user, password, fetch: doFetch = fetch }) {
  let session;
  return async () => {
    if (session) return session;
    const res = await doFetch(`${target.replace(/\/+$/, '')}/Users/AuthenticateByName`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization:
          'MediaBrowser Client="Renaissance edit stand-in", Device="stand-in", DeviceId="renaissance-edit-standin", Version="1"',
      },
      body: JSON.stringify({ Username: user, Pw: password }),
    });
    if (!res.ok) throw new Error(`sign-in to the demo failed (${res.status})`);
    session = (await res.json()).AccessToken;
    return session;
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const target = process.env.RENAISSANCE_DEMO_URL;
  const user = process.env.RENAISSANCE_DEMO_USER;
  const password = process.env.RENAISSANCE_DEMO_PASSWORD;
  if (!target || !user || !password) {
    console.error(
      'Set RENAISSANCE_DEMO_URL, RENAISSANCE_DEMO_USER and RENAISSANCE_DEMO_PASSWORD to read from.',
    );
    process.exit(1);
  }
  const port = Number(process.env.EDIT_STANDIN_PORT ?? process.argv[2] ?? DEFAULT_PORT);
  const role = process.env.EDIT_STANDIN_ROLE === 'member' ? 'member' : 'admin';
  const { handle } = createEditStandin({
    target,
    role,
    readToken: demoSession({ target, user, password }),
    log: (line) => console.log(line),
  });
  createServer((req, res) => void handle(req, res)).listen(port, '127.0.0.1', () => {
    console.log(
      `Edit stand-in on http://127.0.0.1:${port} (hub key "${STANDIN_KEY}", users are ${role}s)`,
    );
  });
}
