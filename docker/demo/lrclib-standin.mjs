#!/usr/bin/env node
/**
 * A stand-in for LrcLib (F41), for trying the online lyrics with the demo songs: LrcLib knows them
 * only as instrumentals, so the real one never answers with lyrics for them. Every `/api/get` and
 * `/api/search` here answers with the demo's Carefree lyrics under the title, artist, album and
 * length asked for, so any song the server has no lyrics for gets a match. Point the hub at it with
 * `RENAISSANCE_LRCLIB_URL=http://127.0.0.1:8790`.
 *
 *   node docker/demo/lrclib-standin.mjs    # port 8790, or LRCLIB_STANDIN_PORT
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const port = Number(process.env.LRCLIB_STANDIN_PORT ?? 8790);
const synced = readFileSync(
  new URL('./music/Kevin MacLeod - Carefree.lrc', import.meta.url),
  'utf8',
);
const plain = synced
  .split(/\r?\n/)
  .map((line) => line.replace(/^\[[^\]]*\]/, '').trim())
  .join('\n');

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const q = (name) => url.searchParams.get(name) ?? '';
  const record = (id, extra = {}) => ({
    id,
    trackName: q('track_name'),
    artistName: q('artist_name'),
    albumName: q('album_name') || 'Stand-in',
    duration: Number(q('duration')) || null,
    instrumental: false,
    plainLyrics: plain,
    syncedLyrics: synced,
    ...extra,
  });
  let body;
  if (url.pathname === '/api/get') body = record(1);
  else if (url.pathname === '/api/search')
    body = [
      record(1),
      record(2, {
        syncedLyrics: null,
        plainLyrics: 'A plain second match\nTo try with Wrong lyrics?',
      }),
    ];
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body ?? { code: 404 }));
}).listen(port, '127.0.0.1', () => console.log(`LrcLib stand-in on http://127.0.0.1:${port}`));
