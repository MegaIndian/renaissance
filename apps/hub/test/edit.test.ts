/**
 * Tag editing (F19) end to end: the real hub, pointed at the edit stand-in
 * (`docker/demo/edit-standin.mjs`), which reads through to a fake demo Jellyfin and keeps every
 * write in memory. Nothing here reaches a real server.
 */
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { stampOf } from '@renaissance/core/edit';
import type { EditResult, EditView, ItemDto } from '@renaissance/core/edit';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createEditStandin } from '../../../docker/demo/edit-standin.mjs';
import { loadConfig } from '../src/config.js';
import { createStores } from '../src/db/index.js';
import type { editJellyfin } from '../src/edit/jellyfin.js';
import { EditError, editService } from '../src/edit/service.js';
import { buildApp } from './helpers.js';

const song = (id: string, over: Partial<ItemDto>): ItemDto => ({
  Id: id,
  Type: 'Audio',
  Name: id,
  Album: 'Lemonade',
  AlbumId: 'album-1',
  AlbumArtist: 'Beyoncé',
  AlbumArtists: [{ Name: 'Beyoncé', Id: 'artist-b' }],
  Artists: ['Beyoncé'],
  ArtistItems: [{ Name: 'Beyoncé', Id: 'artist-b' }],
  ProductionYear: 2016,
  ParentIndexNumber: 1,
  Genres: ['Pop'],
  GenreItems: [{ Name: 'Pop', Id: 'g-pop' }],
  Tags: ['keep me'],
  ProviderIds: { MusicBrainzTrack: `mb-${id}` },
  People: [{ Name: 'Writer', Type: 'Composer' }],
  Overview: 'Notes',
  Path: `/music/${id}.flac`,
  LockedFields: ['Name'],
  LockData: true,
  ForcedSortName: `sort ${id}`,
  ...over,
});

/** The demo library the stand-in reads through to. */
function demoLibrary() {
  const items = new Map<string, ItemDto>(
    [
      song('hold-up', { Name: 'Hold Up', IndexNumber: 2 }),
      song('pray', { Name: 'Pray You Catch Me', IndexNumber: 1 }),
      song('sorry', { Name: 'Sorry', IndexNumber: 4 }),
      {
        Id: 'album-1',
        Type: 'MusicAlbum',
        Name: 'Lemonade',
        AlbumArtist: 'Beyoncé',
        AlbumArtists: [{ Name: 'Beyoncé', Id: 'artist-b' }],
        ProductionYear: 2016,
        Genres: ['Pop'],
        ImageTags: { Primary: 'demo-cover' },
      },
      { Id: 'artist-b', Type: 'MusicArtist', Name: 'Beyoncé', Genres: ['Pop'] },
    ].map((i) => [i.Id, i]),
  );
  const writes: string[] = [];
  const demoFetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if ((init.method ?? 'GET') !== 'GET') writes.push(`${init.method} ${url.pathname}`);
    if (url.pathname === '/Users/Me')
      return Response.json({ Id: 'u-sahil', Name: 'Sahil', Policy: { IsAdministrator: false } });
    if (url.pathname === '/Items') {
      const ids = url.searchParams.get('Ids');
      const parent = url.searchParams.get('ParentId');
      const list = ids
        ? ids.split(',').flatMap((id) => (items.has(id) ? [structuredClone(items.get(id)!)] : []))
        : [...items.values()]
            .filter((i) => i['AlbumId'] === parent && i['Type'] === 'Audio')
            .sort((a, b) => Number(a['IndexNumber'] ?? 0) - Number(b['IndexNumber'] ?? 0))
            .map((i) => structuredClone(i));
      return Response.json({ Items: list, TotalRecordCount: list.length });
    }
    if (/^\/Items\/album-1\/Images\/Primary$/.test(url.pathname))
      return new Response(Buffer.from('old cover'), { headers: { 'content-type': 'image/jpeg' } });
    if (url.hostname === 'coverartarchive.org')
      return new Response(Buffer.from('caa cover'), { headers: { 'content-type': 'image/jpeg' } });
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { items, writes, fetch: demoFetch };
}

let demo: ReturnType<typeof demoLibrary>;
let standin: ReturnType<typeof createEditStandin>;
let server: Server;
let base: string;
let app: FastifyInstance;
/** Every call the hub made, with the bodies it sent. */
let hubCalls: { method: string; path: string; body: unknown }[];

const ADMIN = { authorization: 'Bearer admin-token' };
const MEMBER = { authorization: 'Bearer member' };

beforeAll(async () => {
  server = createServer((req, res) => void standin.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(async () => {
  demo = demoLibrary();
  standin = createEditStandin({
    target: 'https://demo.test',
    readToken: async () => 'demo-session',
    fetch: demo.fetch,
  });
  hubCalls = [];
  const recording = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.origin === base) {
      let body: unknown = init.body;
      try {
        body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
      } catch {
        /* a cover upload is base64 text */
      }
      hubCalls.push({ method: init.method ?? 'GET', path: url.pathname, body });
      return fetch(input, init);
    }
    // The catalogue: one release group and one Deezer album.
    if (url.hostname === 'musicbrainz.org')
      return Response.json({
        'release-groups': [
          {
            id: 'rg-1',
            title: 'Lemonade',
            'first-release-date': '2016-04-23',
            'artist-credit': [{ name: 'Beyoncé' }],
          },
        ],
      });
    if (url.hostname === 'api.deezer.com')
      return Response.json({
        data: [
          {
            id: 1,
            title: 'Lemonade',
            cover_medium: 'https://cdn-images.dzcdn.net/images/cover/a/250x250.jpg',
            cover_big: 'https://cdn-images.dzcdn.net/images/cover/a/500x500.jpg',
            artist: { id: 2, name: 'Beyoncé' },
            release_date: '2016-04-23',
          },
          {
            id: 2,
            title: 'Elsewhere',
            cover_big: 'https://evil.test/x.jpg',
            artist: { id: 3, name: 'X' },
          },
        ],
      });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  // The stand-in sits behind the server started above; the handler is swapped per test.
  server.removeAllListeners('request');
  server.on('request', (req, res) => void standin.handle(req, res));
  app = await buildApp({
    config: loadConfig({
      JELLYFIN_URL: base,
      JELLYFIN_API_KEY: 'standin',
      RENAISSANCE_HUB_DB: ':memory:',
      RENAISSANCE_HUB_RATE_LIMIT: '0',
    }),
    fetch: recording,
    startRunner: false,
    tagTickMs: 0,
    discoverTickMs: 0,
  });
});
afterEach(() => app.close());

const open = async (id: string, kind = 'song'): Promise<EditView> =>
  (
    await app.inject({ method: 'GET', url: `/edit/items/${id}?kind=${kind}`, headers: ADMIN })
  ).json();
const save = (id: string, body: unknown, headers = ADMIN) =>
  app.inject({ method: 'POST', url: `/edit/items/${id}`, headers, payload: body as object });
const posted = () => hubCalls.filter((c) => c.method === 'POST' && /^\/Items\/[^/]+$/.test(c.path));

describe('admin gating', () => {
  it('refuses a member on every route with 403, and the stand-in refuses their writes', async () => {
    const routes: [string, string, object?][] = [
      ['GET', '/edit/access'],
      ['GET', '/edit/items/hold-up?kind=song'],
      ['POST', '/edit/items/hold-up', { kind: 'song', stamp: 'x', fields: { title: 'x' } }],
      ['GET', '/edit/albums/album-1'],
      ['POST', '/edit/albums/album-1/songs', { albumStamp: 'x', stamps: {}, set: {} }],
      ['GET', '/edit/albums/album-1/covers'],
      ['POST', '/edit/albums/album-1/cover', { stamp: 'x', url: 'https://coverartarchive.org/x' }],
      ['POST', '/edit/undo/00000000-0000-0000-0000-000000000000'],
    ];
    for (const [method, url, payload] of routes) {
      const res = await app.inject({
        method: method as 'GET',
        url,
        headers: MEMBER,
        ...(payload ? { payload } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
    expect((await app.inject({ method: 'GET', url: '/edit/access' })).statusCode).toBe(401);
    // Jellyfin itself (here, the stand-in) refuses a member writing the item directly.
    const direct = await fetch(`${base}/Items/hold-up`, {
      method: 'POST',
      headers: { authorization: 'MediaBrowser Token="member"', 'content-type': 'application/json' },
      body: JSON.stringify(demo.items.get('hold-up')),
    });
    expect(direct.status).toBe(403);
    expect(standin.edits.size).toBe(0);
    expect(posted()).toEqual([]);
  });

  it('tells an admin they may edit', async () => {
    const res = await app.inject({ method: 'GET', url: '/edit/access', headers: ADMIN });
    expect(res.json()).toEqual({ admin: true });
  });
});

describe('saving an item', () => {
  it('writes the whole item back with only the edited fields changed', async () => {
    const view = await open('hold-up');
    expect(view.fields).toMatchObject({ title: 'Hold Up', track: 2, genres: ['Pop'] });
    const res = await save('hold-up', {
      kind: 'song',
      stamp: view.stamp,
      fields: { ...view.fields, title: 'Hold Up (Live)', genres: ['Pop', 'Soul'] },
    });
    expect(res.statusCode).toBe(200);
    const result = res.json() as EditResult;
    expect(result.undoId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.items[0]?.fields).toMatchObject({
      title: 'Hold Up (Live)',
      genres: ['Pop', 'Soul'],
    });
    const [write] = posted();
    const sent = write!.body as ItemDto;
    const original = demo.items.get('hold-up')!;
    // No field lost: everything Jellyfin gave comes back, the edited ones changed.
    for (const key of Object.keys(original)) expect(sent).toHaveProperty(key);
    expect(sent['Tags']).toEqual(['keep me']);
    expect(sent['People']).toEqual(original['People']);
    expect(sent['ProviderIds']).toEqual(original['ProviderIds']);
    expect(sent['GenreItems']).toEqual([{ Name: 'Pop', Id: 'g-pop' }, { Name: 'Soul' }]);
    // A locked item stays locked, with its forced sort name: the read asks for `Settings`.
    expect(sent['LockData']).toBe(true);
    expect(sent['LockedFields']).toEqual(['Name']);
    expect(sent['ForcedSortName']).toBe('sort hold-up');
    const read = hubCalls.find((c) => c.method === 'GET' && c.path === '/Items');
    expect(read).toBeDefined();
    // The demo was never written to.
    expect(demo.writes).toEqual([]);
  });

  it('refuses a save when the item changed since it was opened', async () => {
    const view = await open('hold-up');
    // Someone else renames it first.
    const other = await save('hold-up', {
      kind: 'song',
      stamp: view.stamp,
      fields: { title: 'Renamed elsewhere' },
    });
    expect(other.statusCode).toBe(200);
    const res = await save('hold-up', {
      kind: 'song',
      stamp: view.stamp,
      fields: { title: 'Mine' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'changed' });
    expect((await open('hold-up')).fields.title).toBe('Renamed elsewhere');
    expect(posted()).toHaveLength(1);
  });

  it('names an invalid field and answers nothing changed without an undo', async () => {
    const view = await open('hold-up');
    const bad = await save('hold-up', { kind: 'song', stamp: view.stamp, fields: { year: 12 } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: 'invalid', field: 'year' });
    const same = await save('hold-up', { kind: 'song', stamp: view.stamp, fields: view.fields });
    expect((same.json() as EditResult).undoId).toBeNull();
    expect(posted()).toEqual([]);
    expect((await save('hold-up', { kind: 'song' })).statusCode).toBe(400);
    expect((await save('bad id!', { kind: 'song', stamp: 'x', fields: {} })).statusCode).toBe(400);
  });

  it('answers 404 for an item that is gone or of another kind', async () => {
    const gone = await app.inject({
      method: 'GET',
      url: '/edit/items/nope?kind=song',
      headers: ADMIN,
    });
    expect(gone.statusCode).toBe(404);
    const kind = await app.inject({
      method: 'GET',
      url: '/edit/items/album-1?kind=song',
      headers: ADMIN,
    });
    expect(kind.statusCode).toBe(404);
    const bad = await app.inject({
      method: 'GET',
      url: '/edit/items/album-1?kind=film',
      headers: ADMIN,
    });
    expect(bad.statusCode).toBe(400);
  });

  it('edits an album and an artist', async () => {
    const album = await open('album-1', 'album');
    expect(album.hasCover).toBe(true);
    expect(album.fields).toEqual({
      title: 'Lemonade',
      albumArtists: ['Beyoncé'],
      year: 2016,
      genres: ['Pop'],
    });
    let res = await save('album-1', { kind: 'album', stamp: album.stamp, fields: { year: 2017 } });
    expect((res.json() as EditResult).items[0]?.fields.year).toBe(2017);
    const artist = await open('artist-b', 'artist');
    res = await save('artist-b', {
      kind: 'artist',
      stamp: artist.stamp,
      fields: { title: 'Beyoncé Knowles', genres: ['R&B'] },
    });
    expect((res.json() as EditResult).items[0]?.fields).toEqual({
      title: 'Beyoncé Knowles',
      genres: ['R&B'],
    });
  });
});

describe('undo', () => {
  it('puts the edited fields back, once', async () => {
    const view = await open('hold-up');
    const { undoId } = (
      await save('hold-up', {
        kind: 'song',
        stamp: view.stamp,
        fields: { title: 'Oops', artists: ['Someone'], genres: [] },
      })
    ).json() as EditResult;
    const res = await app.inject({ method: 'POST', url: `/edit/undo/${undoId}`, headers: ADMIN });
    expect(res.statusCode).toBe(200);
    const back = await open('hold-up');
    expect(back.fields).toEqual(view.fields);
    expect(back.stamp).toBe(view.stamp);
    // The names got their ids back.
    const last = posted().at(-1)!.body as ItemDto;
    expect(last['ArtistItems']).toEqual([{ Name: 'Beyoncé', Id: 'artist-b' }]);
    const again = await app.inject({ method: 'POST', url: `/edit/undo/${undoId}`, headers: ADMIN });
    expect(again.statusCode).toBe(410);
    const unknown = await app.inject({ method: 'POST', url: '/edit/undo/nope', headers: ADMIN });
    expect(unknown.statusCode).toBe(410);
  });

  it('refuses when someone edited the item after the save', async () => {
    const view = await open('hold-up');
    const first = (
      await save('hold-up', { kind: 'song', stamp: view.stamp, fields: { title: 'First' } })
    ).json() as EditResult;
    const now = await open('hold-up');
    await save('hold-up', { kind: 'song', stamp: now.stamp, fields: { title: 'Second' } });
    const res = await app.inject({
      method: 'POST',
      url: `/edit/undo/${first.undoId}`,
      headers: ADMIN,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'undo_changed' });
    expect((await open('hold-up')).fields.title).toBe('Second');
  });
});

describe('multi-song edit', () => {
  it('sets album-wide values, renumbers, and undoes it all', async () => {
    const opened = (
      await app.inject({ method: 'GET', url: '/edit/albums/album-1', headers: ADMIN })
    ).json() as { album: EditView; songs: EditView[] };
    expect(opened.songs.map((s) => s.id)).toEqual(['pray', 'hold-up', 'sorry']);
    const stamps = Object.fromEntries(opened.songs.map((s) => [s.id, s.stamp]));
    const res = await app.inject({
      method: 'POST',
      url: '/edit/albums/album-1/songs',
      headers: ADMIN,
      payload: {
        albumStamp: opened.album.stamp,
        stamps,
        set: { year: 2015, genres: ['R&B', ' r&b '] },
        order: ['pray', 'hold-up', 'sorry'],
      },
    });
    expect(res.statusCode).toBe(200);
    const result = res.json() as EditResult;
    // The album and three songs; Sorry was track 4 and is now 3.
    expect(result.items).toHaveLength(4);
    const sorry = result.items.find((i) => i.id === 'sorry')!;
    expect(sorry.fields).toMatchObject({ track: 3, year: 2015, genres: ['R&B'] });
    expect(result.items.find((i) => i.id === 'album-1')?.fields.year).toBe(2015);

    const undo = await app.inject({
      method: 'POST',
      url: `/edit/undo/${result.undoId}`,
      headers: ADMIN,
    });
    expect(undo.statusCode).toBe(200);
    const after = (
      await app.inject({ method: 'GET', url: '/edit/albums/album-1', headers: ADMIN })
    ).json() as { album: EditView; songs: EditView[] };
    expect(after.album.stamp).toBe(opened.album.stamp);
    expect(after.songs.map((s) => s.stamp)).toEqual(opened.songs.map((s) => s.stamp));
    expect(demo.writes).toEqual([]);
  });

  it('refuses stale stamps and a bad order', async () => {
    const opened = (
      await app.inject({ method: 'GET', url: '/edit/albums/album-1', headers: ADMIN })
    ).json() as { album: EditView; songs: EditView[] };
    const stamps = Object.fromEntries(opened.songs.map((s) => [s.id, s.stamp]));
    const bulk = (payload: object) =>
      app.inject({ method: 'POST', url: '/edit/albums/album-1/songs', headers: ADMIN, payload });
    expect(
      (
        await bulk({
          albumStamp: opened.album.stamp,
          stamps,
          set: {},
          order: ['pray', 'pray', 'sorry'],
        })
      ).statusCode,
    ).toBe(400);
    expect((await bulk({ albumStamp: 'stale', stamps, set: { year: 2000 } })).statusCode).toBe(409);
    expect(
      (await bulk({ albumStamp: opened.album.stamp, stamps: { ...stamps, sorry: 'x' }, set: {} }))
        .statusCode,
    ).toBe(409);
    const { sorry: _gone, ...fewer } = stamps;
    expect(
      (await bulk({ albumStamp: opened.album.stamp, stamps: fewer, set: {} })).statusCode,
    ).toBe(409);
    expect(posted()).toEqual([]);
  });
});

describe('covers', () => {
  it('lists covers from MusicBrainz and Deezer, leaving out other hosts', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/edit/albums/album-1/covers',
      headers: ADMIN,
    });
    expect(res.json()).toEqual([
      {
        source: 'musicbrainz',
        url: 'https://coverartarchive.org/release-group/rg-1/front-500',
        thumb: 'https://coverartarchive.org/release-group/rg-1/front-250',
        title: 'Lemonade',
        artist: 'Beyoncé',
        year: 2016,
      },
      {
        source: 'deezer',
        url: 'https://cdn-images.dzcdn.net/images/cover/a/500x500.jpg',
        thumb: 'https://cdn-images.dzcdn.net/images/cover/a/250x250.jpg',
        title: 'Lemonade',
        artist: 'Beyoncé',
        year: 2016,
      },
    ]);
  });

  it('sets a picked cover and Undo puts the old picture back', async () => {
    const album = await open('album-1', 'album');
    const res = await app.inject({
      method: 'POST',
      url: '/edit/albums/album-1/cover',
      headers: ADMIN,
      payload: {
        stamp: album.stamp,
        url: 'https://coverartarchive.org/release-group/rg-1/front-500',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(standin.covers.get('album-1')?.bytes.toString()).toBe('caa cover');
    const { undoId } = res.json() as EditResult;
    const undo = await app.inject({ method: 'POST', url: `/edit/undo/${undoId}`, headers: ADMIN });
    expect(undo.statusCode).toBe(200);
    expect(standin.covers.get('album-1')?.bytes.toString()).toBe('old cover');
    expect(demo.writes).toEqual([]);
  });

  it('uploads a picture, and refuses other hosts, other types and big files', async () => {
    const album = await open('album-1', 'album');
    const cover = (payload: object) =>
      app.inject({ method: 'POST', url: '/edit/albums/album-1/cover', headers: ADMIN, payload });
    const png = Buffer.from('a png').toString('base64');
    const ok = await cover({ stamp: album.stamp, image: { type: 'image/png', data: png } });
    expect(ok.statusCode).toBe(200);
    expect(standin.covers.get('album-1')?.type).toBe('image/png');
    expect((await cover({ stamp: album.stamp, url: 'https://evil.test/x.jpg' })).statusCode).toBe(
      400,
    );
    expect(
      (await cover({ stamp: album.stamp, image: { type: 'image/gif', data: png } })).statusCode,
    ).toBe(400);
    expect(
      (await cover({ stamp: album.stamp, image: { type: 'image/png', data: 'not base64!' } }))
        .statusCode,
    ).toBe(400);
    const big = 'A'.repeat(7 * 1024 * 1024);
    expect(
      (await cover({ stamp: album.stamp, image: { type: 'image/png', data: big } })).statusCode,
    ).toBe(413);
    expect(
      (await cover({ stamp: 'stale', image: { type: 'image/png', data: png } })).statusCode,
    ).toBe(409);
  });
});

describe('without Jellyfin', () => {
  it('answers 503 when the hub has no key', async () => {
    const bare = await buildApp({
      config: loadConfig({ JELLYFIN_URL: base, RENAISSANCE_HUB_DB: ':memory:' }),
      startRunner: false,
      tagTickMs: 0,
      discoverTickMs: 0,
    });
    const res = await bare.inject({
      method: 'GET',
      url: '/edit/items/x?kind=song',
      headers: ADMIN,
    });
    expect(res.statusCode).toBe(503);
    await bare.close();
  });
});

describe('editService', () => {
  /** A Jellyfin in memory whose second update fails. */
  function failing() {
    const items = new Map(demoLibrary().items);
    let updates = 0;
    const jellyfin = {
      configured: true,
      item: async (id: string) => structuredClone(items.get(id) ?? null),
      albumSongs: async () =>
        [...items.values()].filter((i) => i['Type'] === 'Audio').map((i) => structuredClone(i)),
      update: async (dto: ItemDto) => {
        updates += 1;
        if (updates === 3) throw new Error('Jellyfin fell over');
        items.set(dto.Id, structuredClone(dto));
      },
      cover: async () => null,
      uploadCover: async () => undefined,
      downloadCover: async () => undefined,
      deleteCover: async () => undefined,
    } as unknown as ReturnType<typeof editJellyfin>;
    return { items, jellyfin };
  }

  it('puts back what a failed multi-song edit already wrote', async () => {
    const { items, jellyfin } = failing();
    const before = new Map([...items].map(([id, dto]) => [id, stampOf(dto, 'song')]));
    const stores = createStores(':memory:');
    const edit = editService({
      jellyfin,
      cache: stores.cache,
      musicBrainz: { searchReleaseGroups: async () => [] },
      deezer: { searchAlbums: async () => undefined },
    });
    const opened = await edit.openAlbum('album-1');
    await expect(
      edit.bulk(
        'album-1',
        {
          albumStamp: opened.album.stamp,
          stamps: Object.fromEntries(opened.songs.map((s) => [s.id, s.stamp])),
          set: { year: 1999 },
        },
        'Sahil',
      ),
    ).rejects.toThrow('Jellyfin fell over');
    for (const [id, stamp] of before) expect(stampOf(items.get(id)!, 'song')).toBe(stamp);
    await expect(edit.undo('missing', 'Sahil')).rejects.toBeInstanceOf(EditError);
    expect(await edit.covers('album-1')).toEqual([]);
    stores.close();
  });

  it('keeps no cover list when a source failed, so the next look asks again', async () => {
    const { jellyfin } = failing();
    const stores = createStores(':memory:');
    let busy = true;
    const edit = editService({
      jellyfin,
      cache: stores.cache,
      musicBrainz: {
        searchReleaseGroups: async () => {
          if (busy) throw new Error('503');
          return [{ id: 'rg-9', title: 'Lemonade' }];
        },
      },
      deezer: { searchAlbums: async () => [] },
    });
    expect(await edit.covers('album-1')).toEqual([]);
    busy = false;
    expect((await edit.covers('album-1')).map((c) => c.url)).toEqual([
      'https://coverartarchive.org/release-group/rg-9/front-500',
    ]);
    stores.close();
  });

  it('Undo checks the stamp of what Jellyfin kept, which may be spelled its own way', async () => {
    const { items, jellyfin } = failing();
    // This Jellyfin takes the existing artist's spelling, as Jellyfin does.
    jellyfin.update = async (dto: ItemDto) => {
      const fixed = structuredClone(dto);
      fixed['ArtistItems'] = ((dto['ArtistItems'] as { Name: string }[]) ?? []).map((a) =>
        a.Name.toLowerCase() === 'the beatles' ? { Name: 'The Beatles', Id: 'artist-tb' } : a,
      );
      items.set(dto.Id, fixed);
    };
    const stores = createStores(':memory:');
    const edit = editService({
      jellyfin,
      cache: stores.cache,
      musicBrainz: { searchReleaseGroups: async () => [] },
      deezer: { searchAlbums: async () => [] },
    });
    const view = await edit.open('hold-up', 'song');
    const saved = await edit.save('hold-up', 'song', view.stamp, { artists: ['the beatles'] }, 'S');
    expect(saved.items[0]?.fields.artists).toEqual(['The Beatles']);
    await edit.undo(saved.undoId!, 'S');
    expect((await edit.open('hold-up', 'song')).fields.artists).toEqual(['Beyoncé']);
    stores.close();
  });

  it('a save whose read-back fails still answers its Undo; an unreadable old cover is no bar', async () => {
    const { jellyfin } = failing();
    const stores = createStores(':memory:');
    const edit = editService({
      jellyfin,
      cache: stores.cache,
      musicBrainz: { searchReleaseGroups: async () => [] },
      deezer: { searchAlbums: async () => [] },
    });
    const view = await edit.open('hold-up', 'song');
    const read = jellyfin.item;
    // The save's own read answers; the read-back after the write does not.
    let reads = 0;
    jellyfin.item = async (id: string) => {
      reads += 1;
      if (reads > 1) throw new Error('timeout');
      return read(id);
    };
    const result = await edit.save('hold-up', 'song', view.stamp, { title: 'New' }, 'S');
    expect(result.undoId).toBeTruthy();
    expect(result.items).toEqual([]);
    jellyfin.item = read;
    const album = await edit.open('album-1', 'album');
    const cover = await edit.setCover(
      'album-1',
      album.stamp,
      { url: 'https://coverartarchive.org/release-group/x/front-500' },
      'S',
    );
    expect(cover.undoId).toBeTruthy();
    stores.close();
  });
});
