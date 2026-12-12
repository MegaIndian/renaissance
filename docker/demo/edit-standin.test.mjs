import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';

import { PICKED_COVER, STANDIN_KEY, coverUrl, createEditStandin } from './edit-standin.mjs';

/** A fake demo Jellyfin: one song, and a list of every non-GET it was sent. */
function fakeDemo() {
  const writes = [];
  const seen = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    seen.push({ path: u.pathname, auth: init.headers?.authorization });
    if ((init.method ?? 'GET') !== 'GET') writes.push(`${init.method} ${u.pathname}`);
    if (u.pathname === '/Users/Me')
      return Response.json({ Id: 'u1', Name: 'demo', Policy: { IsAdministrator: false } });
    if (u.pathname === '/Items')
      return Response.json({
        Items: [
          { Id: 'song-1', Name: 'Halo', AlbumId: 'album-1', Genres: ['Pop'] },
          { Id: 'album-1', Name: 'Sasha', ImageTags: { Primary: 'demo-tag' } },
        ],
      });
    if (u.hostname === 'coverartarchive.org')
      return new Response(Buffer.from('jpeg!'), { headers: { 'content-type': 'image/jpeg' } });
    return new Response('nope', { status: 404, headers: { 'content-type': 'text/plain' } });
  };
  return { fetch, writes, seen };
}

describe('edit stand-in', () => {
  const demo = fakeDemo();
  const lines = [];
  const standin = createEditStandin({
    target: 'https://demo.test',
    readToken: async () => 'demo-session',
    fetch: demo.fetch,
    log: (line) => lines.push(line),
  });
  let server;
  let base;
  before(async () => {
    server = createServer((req, res) => void standin.handle(req, res));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());
  const auth = (token) => ({ authorization: `MediaBrowser Client="t", Token="${token}"` });

  it('reads through, swapping the hub key for its own session', async () => {
    const res = await fetch(`${base}/Items?Ids=song-1`, { headers: auth(STANDIN_KEY) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).Items[0].Name, 'Halo');
    assert.match(demo.seen.at(-1).auth, /demo-session/);
  });

  it('keeps an admin’s item update in memory and lays it over later reads', async () => {
    const res = await fetch(`${base}/Items/song-1`, {
      method: 'POST',
      headers: { ...auth('user-token'), 'content-type': 'application/json' },
      body: JSON.stringify({ Id: 'song-1', Name: 'Halo (Live)', Genres: ['Soul'], Overview: 'x' }),
    });
    assert.equal(res.status, 204);
    const items = (await (await fetch(`${base}/Items`, { headers: auth('user-token') })).json())
      .Items;
    assert.equal(items[0].Name, 'Halo (Live)');
    assert.deepEqual(items[0].Genres, ['Soul']);
    assert.equal(items[0].Overview, undefined);
    assert.ok(items[0].DateLastSaved);
    assert.deepEqual(demo.writes, []);
  });

  it('refuses a member’s writes with 403, like Jellyfin', async () => {
    const res = await fetch(`${base}/Items/song-1`, {
      method: 'POST',
      headers: { ...auth('member'), 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 403);
    const me = await (await fetch(`${base}/Users/Me`, { headers: auth('member') })).json();
    assert.equal(me.Policy.IsAdministrator, false);
    assert.ok(lines.some((l) => l.startsWith('refused')));
  });

  it('marks a signed-in user an administrator for the hub check', async () => {
    const me = await (await fetch(`${base}/Users/Me`, { headers: auth('user-token') })).json();
    assert.equal(me.Policy.IsAdministrator, true);
    assert.equal((await fetch(`${base}/Users/Me`, { headers: auth(STANDIN_KEY) })).status, 400);
  });

  it('keeps covers: upload, remote download and removal', async () => {
    let res = await fetch(`${base}/Items/album-1/Images/Primary`, {
      method: 'POST',
      headers: { ...auth(STANDIN_KEY), 'content-type': 'image/png' },
      body: Buffer.from('png!').toString('base64'),
    });
    assert.equal(res.status, 204);
    res = await fetch(`${base}/Items/album-1/Images/Primary?tag=x`);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(await res.text(), 'png!');
    const items = (await (await fetch(`${base}/Items`, { headers: auth('t') })).json()).Items;
    assert.match(items[1].ImageTags.Primary, /^standin-/);
    assert.equal(items[0].AlbumPrimaryImageTag, items[1].ImageTags.Primary);

    res = await fetch(
      `${base}/Items/album-1/RemoteImages/Download?Type=Primary&ImageUrl=${encodeURIComponent('https://coverartarchive.org/release-group/x/front-500')}`,
      { method: 'POST', headers: auth(STANDIN_KEY) },
    );
    assert.equal(res.status, 204);
    // A picked cover is kept as a placeholder; nothing is fetched from the address.
    const picked = await fetch(`${base}/Items/album-1/Images/Primary`);
    assert.equal(picked.headers.get('content-type'), 'image/svg+xml');
    assert.equal(await picked.text(), PICKED_COVER);
    assert.ok(!demo.seen.some((s) => s.path.includes('release-group')));

    res = await fetch(`${base}/Items/album-1/Images/Primary`, {
      method: 'DELETE',
      headers: auth(STANDIN_KEY),
    });
    assert.equal(res.status, 204);
    assert.equal((await fetch(`${base}/Items/album-1/Images/Primary`)).status, 404);
    assert.deepEqual(demo.writes, []);
  });

  it('fetches pictures from the cover hosts only', async () => {
    const res = await fetch(
      `${base}/Items/album-1/RemoteImages/Download?ImageUrl=${encodeURIComponent('http://192.168.1.2/x.jpg')}`,
      { method: 'POST', headers: auth(STANDIN_KEY) },
    );
    assert.equal(res.status, 400);
    assert.equal(coverUrl('https://evil.test/coverartarchive.org'), null);
    assert.equal(coverUrl('https://coverartarchive.org:8443/x'), null);
    assert.equal(
      coverUrl('https://coverartarchive.org//evil.test/x.jpg'),
      'https://coverartarchive.org/evil.test/x.jpg',
    );
    assert.equal(
      coverUrl('https://coverartarchive.org/release-group/x/front-500?a=1'),
      'https://coverartarchive.org/release-group/x/front-500?a=1',
    );
  });

  it('answers other writes itself and refuses the socket', async () => {
    const res = await fetch(`${base}/Sessions/Playing`, { method: 'POST', headers: auth('t') });
    assert.equal(res.status, 204);
    assert.equal((await fetch(`${base}/socket?api_key=t`)).status, 404);
    assert.deepEqual(demo.writes, []);
  });
});
