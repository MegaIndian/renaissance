/**
 * F86: per-profile collections. What Mom adds is Mom's, not Sahil's; an item the server already has
 * is added at once (nothing fetched); `?scope=house` is for admins only; the store keeps one row
 * per profile and item, and files a Ready request under its Jellyfin id once Jellyfin lists it.
 */
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import type { CollectionItem } from '@renaissance/core';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import {
  RESOLVE_BATCH,
  RESOLVE_EVERY_MS,
  createCollectionService,
} from '../src/collection/service.js';
import { loadConfig } from '../src/config.js';
import { migrate, migrations } from '../src/db/index.js';
import type { JellyfinItem, JellyfinLibrary, LibraryMatch } from '../src/jellyfin/library.js';
import { fakeCatalogue, fakeLibrary } from './fakes.js';
import { buildApp, memoryStores, mom, sahil } from './helpers.js';

const authenticator = staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom });
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

const halo: JellyfinItem = {
  Id: 'jf-halo',
  Name: 'Halo',
  Type: 'Audio',
  Artists: ['Beyoncé'],
  Album: 'I Am... Sasha Fierce',
  AlbumId: 'jf-sasha',
};
const sasha: JellyfinItem = {
  Id: 'jf-sasha',
  Name: 'I Am... Sasha Fierce',
  Type: 'MusicAlbum',
  AlbumArtist: 'Beyoncé',
};
const beyonce: JellyfinItem = { Id: 'jf-beyonce', Name: 'Beyoncé', Type: 'MusicArtist' };
const film: JellyfinItem = { Id: 'jf-film', Name: 'Dreamgirls', Type: 'Movie' };

async function build(items: Record<string, JellyfinItem> = { halo, sasha, beyonce, film }) {
  const stores = memoryStores();
  const lib = fakeLibrary({
    items: Object.fromEntries(Object.values(items).map((i) => [i.Id, i])),
  });
  const app = await buildApp({
    config: loadConfig({
      RENAISSANCE_HUB_DB: ':memory:',
      JELLYFIN_URL: 'http://jf.test',
      JELLYFIN_API_KEY: 'k',
    }),
    stores,
    authenticator,
    library: lib.library,
    catalogue: fakeCatalogue(),
    startRunner: false,
  });
  await app.ready();
  return { app, stores, lib };
}

const add = (app: Awaited<ReturnType<typeof build>>['app'], token: string, item: string) =>
  app.inject({ method: 'POST', url: '/collection', headers: auth(token), payload: { item } });

describe('the collection store (F86)', () => {
  it('keeps one row per profile and item, newest first, and removes only the owner’s', () => {
    const s = memoryStores();
    const first = s.collection.add({
      profile: sahil.id,
      item: 'jf-halo',
      kind: 'track',
      title: 'Halo',
      artist: 'Beyoncé',
      addedBy: sahil.id,
      source: 'request',
    });
    // A second add of the same item keeps the first row, its source and its date.
    const again = s.collection.add({
      profile: sahil.id,
      item: 'jf-halo',
      kind: 'track',
      title: 'Halo',
      artist: 'Beyoncé',
      addedBy: sahil.id,
      source: 'add',
    });
    expect(again).toEqual(first);
    const artist = s.collection.add({
      profile: sahil.id,
      item: 'jf-beyonce',
      kind: 'artist',
      title: 'Beyoncé',
      artist: 'Beyoncé',
      addedBy: sahil.id,
      source: 'add',
    });
    const moms = s.collection.add({
      profile: mom.id,
      item: 'jf-halo',
      kind: 'track',
      title: 'Halo',
      artist: 'Beyoncé',
      addedBy: mom.id,
      source: 'add',
    });
    expect(moms.id).not.toBe(first.id);
    expect(s.collection.list(sahil.id).map((c) => c.id)).toEqual([artist.id, first.id]);
    expect(s.collection.list(mom.id).map((c) => c.item)).toEqual(['jf-halo']);
    expect(s.collection.listHouse()).toHaveLength(3);
    expect(s.collection.has(mom.id, 'jf-beyonce')).toBe(false);
    expect(s.collection.remove(first.id, mom.id)).toBeUndefined();
    expect(s.collection.remove(first.id, sahil.id)?.item).toBe('jf-halo');
    // Sahil's row went; the file and Mom's row stay.
    expect(s.collection.list(mom.id)).toHaveLength(1);
  });

  it('files a placeholder under its Jellyfin id, and drops it when the profile already holds that id', () => {
    const s = memoryStores();
    const base = {
      kind: 'track' as const,
      title: 'Halo',
      artist: 'Beyoncé',
      addedBy: sahil.id,
      source: 'request' as const,
    };
    const placeholder = s.collection.add({ ...base, profile: sahil.id, item: 'mb:recording:r1' });
    expect(s.collection.placeholders(sahil.id, 5).map((c) => c.id)).toEqual([placeholder.id]);
    expect(s.collection.resolve(placeholder.id, 'jf-halo')?.item).toBe('jf-halo');
    expect(s.collection.placeholders(null, 5)).toEqual([]);
    const momsOwn = s.collection.add({ ...base, profile: mom.id, item: 'jf-halo', source: 'add' });
    const momsPlaceholder = s.collection.add({ ...base, profile: mom.id, item: 'mb:recording:r1' });
    expect(s.collection.resolve(momsPlaceholder.id, 'jf-halo')).toBeUndefined();
    expect(s.collection.list(mom.id)).toEqual([momsOwn]);
  });

  it('migrates a collection made before F86 with its rows, and takes artists after', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
    db.exec('INSERT INTO schema_version (version) VALUES (0)');
    // Every migration up to the F86 one, then a row in the old table.
    for (const sql of migrations.slice(0, -1)) db.exec(sql);
    db.prepare('UPDATE schema_version SET version = ?').run(migrations.length - 1);
    db.exec(
      `INSERT INTO profiles (id, name, role, created_at, last_seen_at) VALUES ('u-sahil', 'Sahil', 'admin', 'x', 'x');
       INSERT INTO collection (profile, item, kind, title, artist, added_by, added_at, source)
       VALUES ('u-sahil', 'jf-halo', 'track', 'Halo', 'Beyoncé', 'u-sahil', '2026-11-01T00:00:00.000Z', 'add');`,
    );
    expect(() =>
      db.exec(
        `INSERT INTO collection (profile, item, kind, title, artist, added_by, added_at, source)
         VALUES ('u-sahil', 'jf-b', 'artist', 'B', 'B', 'u-sahil', 'x', 'add')`,
      ),
    ).toThrow();
    expect(migrate(db)).toBe(1);
    const rows = db.prepare('SELECT item, kind FROM collection').all();
    expect(rows).toEqual([{ item: 'jf-halo', kind: 'track' }]);
    db.exec(
      `INSERT INTO collection (profile, item, kind, title, artist, added_by, added_at, source)
       VALUES ('u-sahil', 'jf-b', 'artist', 'B', 'B', 'u-sahil', 'x', 'add')`,
    );
    db.close();
  });
});

describe('GET, POST and DELETE /collection (F86)', () => {
  it('adds what the server already has at once, looked up with the caller’s own token', async () => {
    const { app, stores, lib } = await build();
    const res = await add(app, 'tok-mom', 'jf-halo');
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      profile: mom.id,
      item: 'jf-halo',
      kind: 'track',
      title: 'Halo',
      artist: 'Beyoncé',
      album: 'I Am... Sasha Fierce',
      source: 'add',
      addedBy: mom.id,
    });
    expect(lib.itemLookups).toEqual([{ token: 'tok-mom', id: 'jf-halo' }]);
    // Nothing was fetched: no request exists.
    expect(stores.requests.listMine(mom.id)).toEqual([]);
    // Idempotent: the same add answers 200 with the same row and does not ask Jellyfin again.
    const again = await add(app, 'tok-mom', 'jf-halo');
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(res.json().id);
    expect(lib.itemLookups).toHaveLength(1);
    // Albums and artists go in too, by Jellyfin's type.
    expect((await add(app, 'tok-mom', 'jf-sasha')).json()).toMatchObject({
      kind: 'album',
      artist: 'Beyoncé',
    });
    expect((await add(app, 'tok-mom', 'jf-beyonce')).json()).toMatchObject({
      kind: 'artist',
      title: 'Beyoncé',
    });
    await app.close();
  });

  it('keeps each profile’s collection its own', async () => {
    const { app } = await build();
    await add(app, 'tok-mom', 'jf-halo');
    await add(app, 'tok-sahil', 'jf-sasha');
    const moms = (await app.inject({ url: '/collection', headers: auth('tok-mom') })).json();
    const sahils = (await app.inject({ url: '/collection', headers: auth('tok-sahil') })).json();
    expect((moms as CollectionItem[]).map((c) => c.item)).toEqual(['jf-halo']);
    expect((sahils as CollectionItem[]).map((c) => c.item)).toEqual(['jf-sasha']);
    await app.close();
  });

  it('gives the whole house to an admin and 403 to a member', async () => {
    const { app } = await build();
    await add(app, 'tok-mom', 'jf-halo');
    await add(app, 'tok-sahil', 'jf-sasha');
    const house = await app.inject({ url: '/collection?scope=house', headers: auth('tok-sahil') });
    expect(house.statusCode).toBe(200);
    expect((house.json() as CollectionItem[]).map((c) => c.profile).sort()).toEqual(
      [mom.id, sahil.id].sort(),
    );
    // Each row says whose it is by name, not only by profile id.
    expect(
      (house.json() as CollectionItem[]).map((c) => [c.profile, c.profileName]).sort(),
    ).toEqual(
      [
        [mom.id, mom.name],
        [sahil.id, sahil.name],
      ].sort(),
    );
    const member = await app.inject({ url: '/collection?scope=house', headers: auth('tok-mom') });
    expect(member.statusCode).toBe(403);
    expect(member.json().error).toBe('forbidden');
    const bad = await app.inject({ url: '/collection?scope=all', headers: auth('tok-sahil') });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });

  it('answers 404 for what the server does not have and 400 for what is not music', async () => {
    const { app, stores } = await build();
    const missing = await add(app, 'tok-mom', 'jf-nope');
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe('not_in_library');
    const notMusic = await add(app, 'tok-mom', 'jf-film');
    expect(notMusic.statusCode).toBe(400);
    expect(notMusic.json().error).toBe('not_music');
    const invalid = await app.inject({
      method: 'POST',
      url: '/collection',
      headers: auth('tok-mom'),
      payload: { item: '' },
    });
    expect(invalid.statusCode).toBe(400);
    expect(stores.collection.list(mom.id)).toEqual([]);
    expect((await app.inject({ method: 'POST', url: '/collection' })).statusCode).toBe(401);
    await app.close();
  });

  it('removes only the caller’s own row, and the file stays for the others', async () => {
    const { app, stores } = await build();
    const moms = (await add(app, 'tok-mom', 'jf-halo')).json() as CollectionItem;
    await add(app, 'tok-sahil', 'jf-halo');
    const notHers = await app.inject({
      method: 'DELETE',
      url: `/collection/${moms.id}`,
      headers: auth('tok-sahil'),
    });
    expect(notHers.statusCode).toBe(404);
    const removed = await app.inject({
      method: 'DELETE',
      url: `/collection/${moms.id}`,
      headers: auth('tok-mom'),
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().item).toBe('jf-halo');
    expect(stores.collection.list(mom.id)).toEqual([]);
    expect(stores.collection.list(sahil.id).map((c) => c.item)).toEqual(['jf-halo']);
    const bad = await app.inject({
      method: 'DELETE',
      url: '/collection/abc',
      headers: auth('tok-mom'),
    });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });

  it('files a request for a song already on the server in the asker’s collection, not a fetch', async () => {
    const stores = memoryStores();
    const found: LibraryMatch = {
      item: halo,
      hit: { id: 'jf-halo', kind: 'track', title: 'Halo', artist: 'Beyoncé' },
    };
    const app = await buildApp({
      config: loadConfig({
        RENAISSANCE_HUB_DB: ':memory:',
        JELLYFIN_URL: 'http://jf.test',
        JELLYFIN_API_KEY: 'k',
      }),
      stores,
      authenticator,
      library: fakeLibrary({ found }).library,
      catalogue: fakeCatalogue(),
      startRunner: false,
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/requests',
      headers: auth('tok-mom'),
      payload: { kind: 'track', title: 'Halo', artist: 'Beyoncé' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ alreadyHere: true, item: { item: 'jf-halo' } });
    expect(res.json().item.id).toBeGreaterThan(0);
    const list = (await app.inject({ url: '/collection', headers: auth('tok-mom') })).json();
    expect((list as CollectionItem[]).map((c) => [c.item, c.source])).toEqual([['jf-halo', 'add']]);
    expect(stores.collection.list(sahil.id)).toEqual([]);
    await app.close();
  });
});

describe('placeholders from a Ready request Jellyfin listed late (F86)', () => {
  it('are looked up again on the next list, at most once a minute', async () => {
    const stores = memoryStores();
    stores.collection.add({
      profile: mom.id,
      item: 'mb:recording:r-halo',
      kind: 'track',
      title: 'Halo',
      artist: 'Beyoncé',
      addedBy: mom.id,
      source: 'request',
    });
    const finds: Parameters<JellyfinLibrary['find']>[0][] = [];
    let listed = false;
    const library = {
      ...fakeLibrary().library,
      find: async (input: Parameters<JellyfinLibrary['find']>[0]) => {
        finds.push(input);
        return listed
          ? { item: halo, hit: { id: 'jf-halo', kind: 'track', title: 'Halo' } }
          : undefined;
      },
    } as unknown as JellyfinLibrary;
    let clock = 1_000_000;
    const service = createCollectionService({ stores, library, now: () => clock });
    expect((await service.list(mom)).map((c) => c.item)).toEqual(['mb:recording:r-halo']);
    expect(finds).toEqual([
      { kind: 'track', title: 'Halo', artist: 'Beyoncé', recordingId: 'r-halo' },
    ]);
    listed = true;
    // Within the minute: no second lookup.
    await service.list(mom);
    expect(finds).toHaveLength(1);
    clock += RESOLVE_EVERY_MS;
    expect((await service.list(mom)).map((c) => c.item)).toEqual(['jf-halo']);
  });

  it('move past rows Jellyfin never lists, so newer ones are looked up too', async () => {
    const stores = memoryStores();
    for (let i = 1; i <= RESOLVE_BATCH + 1; i++) {
      stores.collection.add({
        profile: mom.id,
        item: `mb:recording:r${i}`,
        kind: 'track',
        title: `Song ${i}`,
        artist: 'Beyoncé',
        addedBy: mom.id,
        source: 'request',
      });
    }
    const looked: (string | undefined)[] = [];
    const library = {
      ...fakeLibrary().library,
      find: async (input: Parameters<JellyfinLibrary['find']>[0]) => {
        looked.push(input.recordingId);
        return undefined;
      },
    } as unknown as JellyfinLibrary;
    let clock = 1_000_000;
    const service = createCollectionService({ stores, library, now: () => clock });
    await service.list(mom);
    expect(looked).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
    clock += RESOLVE_EVERY_MS;
    await service.list(mom);
    expect(looked.slice(5)).toEqual(['r6']);
    clock += RESOLVE_EVERY_MS;
    await service.list(mom);
    expect(looked.slice(6)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
  });
});
