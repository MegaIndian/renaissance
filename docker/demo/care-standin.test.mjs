import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';

import { STANDIN_KEY, createCareStandin } from './care-standin.mjs';

describe('care stand-in Jellyfin', () => {
  const writes = [];
  const { state, handle } = createCareStandin((line) => writes.push(line));
  const server = createServer((req, res) => void handle(req, res));
  let base = '';
  const key = { authorization: `MediaBrowser Client="test", Token="${STANDIN_KEY}"` };

  before(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  it('lists the seeded songs and albums with the hub key only', async () => {
    const songs = await fetch(`${base}/Items?IncludeItemTypes=Audio`, { headers: key });
    const body = await songs.json();
    assert.equal(body.Items.length, 11);
    assert.ok(body.Items.some((i) => i.Id === 'halo-mp3'));
    const albums = await (
      await fetch(`${base}/Items?IncludeItemTypes=MusicAlbum`, { headers: key })
    ).json();
    assert.equal(albums.Items.find((a) => a.Id === 'album-21').ImageTags.Primary, undefined);
    const anon = await fetch(`${base}/Items?IncludeItemTypes=Audio`);
    assert.equal(anon.status, 401);
  });

  it('answers who is asking: a member token and any other user token', async () => {
    const me = async (token) =>
      (await fetch(`${base}/Users/Me`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal((await me('member')).Policy.IsAdministrator, false);
    assert.equal((await me('anything')).Policy.IsAdministrator, true);
  });

  it('answers the lock fields only under Settings, and unlocks on an update without them', async () => {
    const read = async (fields) =>
      (
        await (
          await fetch(`${base}/Items?Ids=lemonade-4&Fields=${fields}`, { headers: key })
        ).json()
      ).Items[0];
    const byName = await read('LockData,LockedFields,ForcedSortName');
    assert.equal(byName.LockData, undefined);
    assert.equal(byName.ForcedSortName, undefined);
    const settings = await read('Path,Settings');
    assert.equal(settings.LockData, true);
    assert.deepEqual(settings.LockedFields, ['Name']);
    assert.equal(settings.ForcedSortName, 'Lemonade 04');

    const post = (body) =>
      fetch(`${base}/Items/lemonade-4`, {
        method: 'POST',
        headers: { ...key, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    await post(settings);
    assert.equal(state.items.get('lemonade-4').LockData, true);
    assert.equal(state.items.get('lemonade-4').ForcedSortName, 'Lemonade 04');
    await post(byName);
    assert.equal(state.items.get('lemonade-4').LockData, false);
    assert.equal(state.items.get('lemonade-4').ForcedSortName, undefined);
    writes.length = 0;
  });

  it('keeps an update the way Jellyfin does, and covers and policies in memory', async () => {
    const [item] = (
      await (await fetch(`${base}/Items?Ids=lemonade-4&Fields=Settings`, { headers: key })).json()
    ).Items;
    const res = await fetch(`${base}/Items/lemonade-4`, {
      method: 'POST',
      headers: { ...key, 'content-type': 'application/json' },
      body: JSON.stringify({ ...item, AlbumArtists: [{ Name: 'Beyoncé' }] }),
    });
    assert.equal(res.status, 204);
    assert.equal(state.items.get('lemonade-4').AlbumArtist, 'Beyoncé');

    const cover = await fetch(
      `${base}/Items/album-21/RemoteImages/Download?Type=Primary&ImageUrl=${encodeURIComponent('https://x/21.jpg')}`,
      { method: 'POST', headers: key },
    );
    assert.equal(cover.status, 204);
    assert.equal(state.items.get('album-21').ImageTags.Primary, 'downloaded');
    await fetch(`${base}/Items/album-21/Images/Primary`, { method: 'DELETE', headers: key });
    assert.equal(state.items.get('album-21').ImageTags.Primary, undefined);

    const users = await (await fetch(`${base}/Users`, { headers: key })).json();
    await fetch(`${base}/Users/${users[1].Id}/Policy`, {
      method: 'POST',
      headers: { ...key, 'content-type': 'application/json' },
      body: JSON.stringify({ ...users[1].Policy, BlockedTags: ['x'] }),
    });
    assert.deepEqual(state.users[1].Policy.BlockedTags, ['x']);
    assert.equal(writes.length, 4);
  });
});
