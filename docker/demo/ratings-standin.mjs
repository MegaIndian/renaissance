#!/usr/bin/env node
/**
 * A Jellyfin stand-in for trying star ratings (F18) without writing to a real server.
 *   RENAISSANCE_DEMO_URL=https://… node docker/demo/ratings-standin.mjs   http://127.0.0.1:8796
 *
 * Reads (and sign-in) pass through to the Jellyfin at RENAISSANCE_DEMO_URL. Ratings written through
 * `POST /UserItems/{id}/UserData` and cleared through `DELETE /UserItems/{id}/Rating` are kept here,
 * in memory, and laid over every JSON answer that carries the item's `UserData`, so a reload reads
 * them back as Jellyfin 10.10 would. Every other write (favourites, play reports) is answered here and
 * never sent on. The socket is refused, so no push from the real server undoes a rating made here.
 * Each write is printed; the address and the token never are.
 */
import { createServer } from 'node:http';

const target = process.env.RENAISSANCE_DEMO_URL;
const port = Number(process.env.RATINGS_STANDIN_PORT ?? 8796);
if (!target) {
  console.error('Set RENAISSANCE_DEMO_URL to the Jellyfin to read from.');
  process.exit(1);
}
const base = target.replace(/\/+$/, '');

/** Item id to Jellyfin's 0 to 10 rating, as written here. `null` is a cleared rating. */
const ratings = new Map();

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};

function send(res, status, body) {
  res.writeHead(status, { ...cors, 'Content-Type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

/** Lay the ratings kept here over any item (or list of items) in a Jellyfin answer. */
function overlay(value) {
  if (Array.isArray(value)) return value.forEach(overlay);
  if (!value || typeof value !== 'object') return;
  if (typeof value.Id === 'string' && ratings.has(value.Id)) {
    const userData = (value.UserData ??= {});
    const rating = ratings.get(value.Id);
    if (rating === null) delete userData.Rating;
    else userData.Rating = rating;
  }
  overlay(value.Items);
}

function userData(id) {
  const rating = ratings.get(id);
  return {
    ...(rating === null || rating === undefined ? {} : { Rating: rating }),
    PlaybackPositionTicks: 0,
    PlayCount: 0,
    IsFavorite: false,
    Played: false,
    Key: id,
    ItemId: id,
  };
}

async function forward(req, res, path) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.origin;
  delete headers.referer;
  delete headers['accept-encoding'];
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
  let answer;
  try {
    answer = await fetch(`${base}${path}`, { method: req.method, headers, body });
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
    overlay(json);
    res.writeHead(answer.status, out);
    return res.end(JSON.stringify(json));
  }
  const length = answer.headers.get('content-length');
  if (length) out['Content-Length'] = length;
  res.writeHead(answer.status, out);
  if (!answer.body) return res.end();
  const reader = answer.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!res.write(value)) await new Promise((r) => res.once('drain', r));
  }
  res.end();
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://standin');
  const path = `${url.pathname}${url.search}`;
  if (req.method === 'OPTIONS') return send(res, 204);
  const rate = url.pathname.match(/^\/UserItems\/([^/]+)\/(UserData|Rating)$/i);
  if (rate && req.method === 'POST' && rate[2].toLowerCase() === 'userdata') {
    const id = decodeURIComponent(rate[1]);
    let dto;
    try {
      dto = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch {
      return send(res, 400, { error: 'not JSON' });
    }
    if (typeof dto.Rating === 'number') {
      if (dto.Rating < 0 || dto.Rating > 10) return send(res, 400, { error: '0 to 10' });
      ratings.set(id, dto.Rating);
      console.log(`rated ${id} ${dto.Rating}/10 (${dto.Rating / 2} stars)`);
    }
    return send(res, 200, userData(id));
  }
  if (rate && req.method === 'DELETE' && rate[2].toLowerCase() === 'rating') {
    const id = decodeURIComponent(rate[1]);
    ratings.set(id, null);
    console.log(`cleared ${id}`);
    return send(res, 200, userData(id));
  }
  // Sign-in and Quick Connect are the only writes sent on; anything else stays here.
  const signIn = /^\/(Users\/AuthenticateByName|QuickConnect\/)/i.test(url.pathname);
  if (req.method !== 'GET' && req.method !== 'HEAD' && !signIn) {
    await readBody(req);
    console.log(`kept here, not sent: ${req.method} ${url.pathname}`);
    return send(res, 204);
  }
  return forward(req, res, path);
});

// No socket: the real server's pushes would carry its own (missing) ratings over the ones made here.
server.on('upgrade', (_req, socket) => socket.destroy());

server.listen(port, '127.0.0.1', () => {
  console.log(`ratings stand-in on http://127.0.0.1:${port}; reads pass through, writes stay here`);
});
