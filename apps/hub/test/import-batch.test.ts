/**
 * F62: an import's missing songs in one call. The batch is created in the order sent and tagged with
 * the import; a song already on its way (for anyone) is not asked for twice and the caller watches
 * it; a song the server has goes straight into the playlist; Ready puts the song into every import
 * playlist that asked for it, through a mocked Jellyfin.
 */
import { describe, expect, it } from 'vitest';

import type { MusicRequest } from '@renaissance/core';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import { loadConfig } from '../src/config.js';
import { jellyfinLibrary } from '../src/jellyfin/library.js';
import type { JellyfinItem } from '../src/jellyfin/library.js';
import { recordingLogger } from '../src/log.js';
import { mapLimit } from '../src/requests/service.js';
import { fakeCatalogue, fakeLidarr, fakeSlskd, response } from './fakes.js';
import { buildApp, memoryStores, mom, sahil } from './helpers.js';

const authenticator = staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom });
const auth = (token = 'tok-sahil') => ({ authorization: `Bearer ${token}` });

const fireman: JellyfinItem = {
  Id: 'jf-fireman',
  Name: 'Fireman',
  Type: 'Audio',
  Artists: ['Lil Wayne'],
};
const halo: JellyfinItem = { Id: 'jf-halo', Name: 'Halo', Type: 'Audio', Artists: ['Beyoncé'] };

/**
 * Jellyfin as the hub sees it: a search that lists the songs in `library`, playlists that hold item
 * ids, and a record of every write. `down` makes every playlist call fail; a playlist not in
 * `playlists` answers 404.
 */
function mockJellyfin() {
  const library: JellyfinItem[] = [];
  const playlists = new Map<string, string[]>();
  const adds: { playlist: string; ids: string; userId: string }[] = [];
  /** Playlists with an owner: Jellyfin refuses an add for anyone else (403). */
  const owners = new Map<string, string>();
  const state = { down: false };
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const list = /^\/Playlists\/([^/]+)\/Items$/.exec(url.pathname);
    if (list) {
      if (state.down) return new Response('down', { status: 503 });
      const id = decodeURIComponent(list[1]!);
      const items = playlists.get(id);
      if (!items) return new Response('', { status: 404 });
      if (method === 'POST') {
        const owner = owners.get(id);
        if (owner && owner !== url.searchParams.get('userId'))
          return new Response('', { status: 403 });
        const ids = url.searchParams.get('ids') ?? '';
        adds.push({ playlist: id, ids, userId: url.searchParams.get('userId') ?? '' });
        items.push(...ids.split(','));
        return new Response(null, { status: 204 });
      }
      return Response.json({
        Items: items.map((Id) => ({ Id, Name: Id, Type: 'Audio' })),
        TotalRecordCount: items.length,
      });
    }
    if (url.pathname === '/Items') {
      const term = (url.searchParams.get('SearchTerm') ?? '').toLowerCase();
      const Items = library.filter((i) => i.Name.toLowerCase().includes(term));
      return Response.json({ Items, TotalRecordCount: Items.length });
    }
    if (url.pathname === '/Library/VirtualFolders') return Response.json([]);
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  return { library, playlists, adds, owners, state, fetch: fetchFn };
}

async function build(jf = mockJellyfin()) {
  const stores = memoryStores();
  const slskd = fakeSlskd({
    results: {
      'lil wayne fireman': [response('cuchillo', [{}])],
    },
  });
  const app = await buildApp({
    config: loadConfig({
      RENAISSANCE_HUB_DB: ':memory:',
      JELLYFIN_URL: 'http://jf.test',
      JELLYFIN_API_KEY: 'k',
    }),
    stores,
    authenticator,
    library: jellyfinLibrary({ url: 'http://jf.test', apiKey: 'k', fetch: jf.fetch }),
    catalogue: fakeCatalogue(),
    slskd: slskd.client,
    lidarr: fakeLidarr().client,
    pingMs: 50,
    albumPollMs: 60_000,
    libraryWaitMs: 0,
    discoverTickMs: 0,
    tagTickMs: 0,
  });
  await app.ready();
  return { app, stores, jf };
}

const song = (title: string, artist: string, extra: Record<string, unknown> = {}) => ({
  kind: 'track',
  title,
  artist,
  ...extra,
});

async function batch(
  app: Awaited<ReturnType<typeof build>>['app'],
  items: unknown[],
  source: Record<string, unknown> = { kind: 'import', name: 'Road trip', playlistId: 'p1' },
  token = 'tok-sahil',
) {
  return app.inject({
    method: 'POST',
    url: '/requests/batch',
    headers: auth(token),
    payload: { source, items },
  });
}

describe('POST /requests/batch', () => {
  it('creates every song in the order sent, tagged with the import, for the caller', async () => {
    const { app, stores } = await build();
    app.hub.runner.stop();
    const res = await batch(app, [
      song('Kesariya', 'Arijit Singh', {
        album: 'Brahmastra',
        duration: 268,
        isrc: 'INS171200123',
      }),
      song('Halo', 'Beyoncé'),
      song('Fireman', 'Lil Wayne'),
    ]);
    expect(res.statusCode).toBe(200);
    const results = res.json().results as { kind: string; request: MusicRequest }[];
    expect(results.map((r) => [r.kind, r.request.title])).toEqual([
      ['requested', 'Kesariya'],
      ['requested', 'Halo'],
      ['requested', 'Fireman'],
    ]);
    expect(results[0]!.request).toMatchObject({
      album: 'Brahmastra',
      duration: 268,
      isrc: 'INS171200123',
      requestedBy: sahil.id,
      imports: [{ name: 'Road trip', profile: sahil.id }],
    });
    // The queue takes them in CSV order.
    const seqs = results.map((r) => stores.requests.get(r.request.id)!.createdAt);
    expect([...seqs].sort()).toEqual(seqs);
    const mine = (await app.inject({ url: '/requests', headers: auth() })).json() as MusicRequest[];
    expect(mine.map((r) => r.title)).toEqual(['Fireman', 'Halo', 'Kesariya']);
    expect(mine.every((r) => r.imports?.[0]?.name === 'Road trip')).toBe(true);
    await app.close();
  });

  it('refuses a batch that is empty, too long, or has no import name, and needs a token', async () => {
    const { app } = await build();
    expect((await batch(app, [])).statusCode).toBe(400);
    expect(
      (
        await batch(
          app,
          Array.from({ length: 101 }, (_, i) => song(`S${i}`, 'A')),
        )
      ).statusCode,
    ).toBe(400);
    expect((await batch(app, [song('A', 'B')], { kind: 'import', name: '' })).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/requests/batch',
          payload: { source: { kind: 'import', name: 'x' }, items: [song('A', 'B')] },
        })
      ).statusCode,
    ).toBe(401);
    await app.close();
  });

  it('never asks twice: a song on its way for anyone, or named twice, is watched instead', async () => {
    const { app, stores, jf } = await build();
    app.hub.runner.stop();
    jf.playlists.set('p1', []);
    jf.playlists.set('p-mom', []);
    // Mom asked for Halo from the search box, and imported a playlist naming Kesariya by its ISRC.
    const momHalo = await app.inject({
      method: 'POST',
      url: '/requests',
      headers: auth('tok-mom'),
      payload: song('Halo', 'Beyoncé'),
    });
    expect(momHalo.statusCode).toBe(201);
    await batch(
      app,
      [song('Kesariya (From "Brahmastra")', 'Pritam, Arijit Singh', { isrc: 'INS171200123' })],
      { kind: 'import', name: 'Mom mix', playlistId: 'p-mom' },
      'tok-mom',
    );
    const res = await batch(app, [
      song('Halo', 'Beyoncé'),
      song('Kesariya', 'Arijit Singh', { isrc: 'INS171200123' }),
      song('New one', 'Someone'),
      song('new one', 'SOMEONE'),
    ]);
    const results = res.json().results as { kind: string; request: MusicRequest }[];
    expect(results.map((r) => r.kind)).toEqual(['onItsWay', 'onItsWay', 'requested', 'onItsWay']);
    expect(results[0]!.request.id).toBe(momHalo.json().id);
    expect(results[0]!.request.watchers).toEqual([sahil.id]);
    expect(results[3]!.request.id).toBe(results[2]!.request.id);
    // Both imports are named on the shared request; each profile's playlist waits for the song.
    expect(stores.requests.get(results[1]!.request.id)!.imports).toEqual([
      { name: 'Mom mix', profile: mom.id },
      { name: 'Road trip', profile: sahil.id },
    ]);
    expect(
      stores.requests.waitingPlaylists(results[1]!.request.id).map((l) => l.playlistId),
    ).toEqual(['p-mom', 'p1']);
    // Three requests in all: Halo, Kesariya, New one.
    const all = new Set(
      [...stores.requests.listMine(mom.id), ...stores.requests.listMine(sahil.id)].map((r) => r.id),
    );
    expect(all.size).toBe(3);
    // Sahil now sees Mom's Halo among his own (he watches it).
    const mine = (await app.inject({ url: '/requests', headers: auth() })).json() as MusicRequest[];
    expect(mine.map((r) => r.title)).toContain('Halo');
    await app.close();
  });

  it('puts a song the server already has into the playlist at once, filed as an import', async () => {
    const jf = mockJellyfin();
    jf.library.push(halo);
    jf.playlists.set('p1', []);
    const { app, stores } = await build(jf);
    const res = await batch(app, [song('Halo', 'Beyoncé')]);
    expect(res.json().results[0]).toMatchObject({
      kind: 'already',
      item: { item: 'jf-halo', source: 'import', profile: sahil.id },
    });
    await app.hub.playlists.idle();
    expect(jf.adds).toEqual([{ playlist: 'p1', ids: 'jf-halo', userId: sahil.id }]);
    expect(stores.collection.list(sahil.id)[0]).toMatchObject({ source: 'import' });
    await app.close();
  });

  it('keeps a song already here that Jellyfin did not take, and the sweep puts it in later', async () => {
    const jf = mockJellyfin();
    jf.library.push(halo);
    jf.playlists.set('p1', []);
    const { app, stores } = await build(jf);
    jf.state.down = true;
    await batch(app, [song('Halo', 'Beyoncé')]);
    await app.hub.playlists.idle();
    expect(stores.requests.pendingAdds()).toHaveLength(1);
    jf.state.down = false;
    await app.hub.playlists.sweep();
    expect(jf.playlists.get('p1')).toEqual(['jf-halo']);
    expect(stores.requests.pendingAdds()).toEqual([]);
    await app.close();
  });

  it("never writes into another member's playlist: Jellyfin refuses and it is not tried again", async () => {
    const jf = mockJellyfin();
    jf.library.push(halo);
    jf.playlists.set('p-mom', []);
    jf.owners.set('p-mom', mom.id);
    const { app, stores } = await build(jf);
    await batch(app, [song('Halo', 'Beyoncé')], {
      kind: 'import',
      name: 'Not mine',
      playlistId: 'p-mom',
    });
    await app.hub.playlists.idle();
    expect(jf.playlists.get('p-mom')).toEqual([]);
    expect(jf.adds).toEqual([]);
    expect(stores.requests.pendingAdds()).toEqual([]);
    await app.close();
  });

  it('gives up on a song already here that Jellyfin has not taken in a week', async () => {
    const jf = mockJellyfin();
    const { app, stores } = await build(jf);
    jf.state.down = true;
    stores.requests.queueAdd(
      { profile: sahil.id, playlistId: 'p1', itemId: 'jf-halo' },
      new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
    );
    stores.requests.queueAdd({ profile: sahil.id, playlistId: 'p1', itemId: 'jf-fireman' });
    await app.hub.playlists.sweep();
    expect(stores.requests.pendingAdds().map((a) => a.itemId)).toEqual(['jf-fireman']);
    await app.close();
  });

  it('refuses an album in a batch', async () => {
    const { app } = await build();
    const res = await batch(app, [{ kind: 'album', title: 'Lemonade', artist: 'Beyoncé' }]);
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("shows each profile only its own imports' names on a shared request", async () => {
    const { app } = await build();
    app.hub.runner.stop();
    await batch(app, [song('Halo', 'Beyoncé')], { kind: 'import', name: 'Private mix' }, 'tok-mom');
    const res = await batch(app, [song('Halo', 'Beyoncé')], { kind: 'import', name: 'Road trip' });
    const request = res.json().results[0].request as MusicRequest;
    expect(request.imports).toEqual([{ name: 'Road trip', profile: sahil.id }]);
    const mine = (await app.inject({ url: '/requests', headers: auth() })).json() as MusicRequest[];
    expect(mine.find((r) => r.id === request.id)!.imports).toEqual([
      { name: 'Road trip', profile: sahil.id },
    ]);
    const moms = (
      await app.inject({ url: `/requests/${request.id}`, headers: auth('tok-mom') })
    ).json() as MusicRequest;
    expect(moms.imports).toEqual([{ name: 'Private mix', profile: mom.id }]);
    // Retrying answers with the row too, still only the caller's own import.
    app.hub.stores.requests.update(request.id, { status: 'failed' });
    const retried = await app.inject({
      method: 'POST',
      url: `/requests/${request.id}/retry`,
      headers: auth('tok-mom'),
    });
    expect(retried.statusCode).toBe(202);
    expect((retried.json() as MusicRequest).imports).toEqual([
      { name: 'Private mix', profile: mom.id },
    ]);
    await app.close();
  });

  it('tags without a playlist when the import made none: nothing is added anywhere', async () => {
    const { app, jf } = await build();
    app.hub.runner.stop();
    const res = await batch(app, [song('Halo', 'Beyoncé')], { kind: 'import', name: 'Loose' });
    const request = res.json().results[0].request as MusicRequest;
    expect(request.imports).toEqual([{ name: 'Loose', profile: sahil.id }]);
    expect(app.hub.stores.requests.waitingPlaylists(request.id)).toEqual([]);
    expect(jf.adds).toEqual([]);
    await app.close();
  });
});

describe('Ready puts the song into the import playlists', () => {
  it("adds it at the end of each waiting playlist, as that playlist's owner, once", async () => {
    const { app, stores, jf } = await build();
    jf.playlists.set('p1', ['jf-first']);
    jf.playlists.set('p-mom', []);
    app.hub.runner.stop();
    const first = await batch(app, [song('Fireman', 'Lil Wayne')]);
    await batch(
      app,
      [song('Fireman', 'Lil Wayne')],
      { kind: 'import', name: 'Mom mix', playlistId: 'p-mom' },
      'tok-mom',
    );
    const id = first.json().results[0].request.id as string;
    // The file lands and Jellyfin lists it.
    jf.library.push(fireman);
    app.hub.runner.start();
    await app.hub.runner.idle();
    await app.hub.playlists.idle();
    expect(stores.requests.get(id)!.status).toBe('ready');
    expect(jf.playlists.get('p1')).toEqual(['jf-first', 'jf-fireman']);
    expect(jf.adds).toEqual([
      { playlist: 'p1', ids: 'jf-fireman', userId: sahil.id },
      { playlist: 'p-mom', ids: 'jf-fireman', userId: mom.id },
    ]);
    expect(stores.requests.waitingPlaylists(id)).toEqual([]);
    // A sweep later finds nothing to do.
    await app.hub.playlists.sweep();
    expect(jf.adds).toHaveLength(2);
    await app.close();
  });

  it('leaves a playlist that is gone, and tries again later when Jellyfin was away', async () => {
    const { app, stores, jf } = await build();
    jf.playlists.set('p-away', []);
    app.hub.runner.stop();
    const gone = await batch(app, [song('Fireman', 'Lil Wayne')], {
      kind: 'import',
      name: 'Deleted',
      playlistId: 'p-gone',
    });
    await batch(
      app,
      [song('Fireman', 'Lil Wayne')],
      { kind: 'import', name: 'Away', playlistId: 'p-away' },
      'tok-mom',
    );
    const id = gone.json().results[0].request.id as string;
    jf.library.push(fireman);
    jf.state.down = true;
    app.hub.runner.start();
    await app.hub.runner.idle();
    await app.hub.playlists.idle();
    expect(stores.requests.get(id)!.status).toBe('ready');
    // Down: both wait. The deleted one is only known once Jellyfin answers.
    expect(stores.requests.waitingReadyPlaylists().map((l) => l.playlistId)).toEqual([
      'p-gone',
      'p-away',
    ]);
    jf.state.down = false;
    await app.hub.playlists.sweep();
    expect(jf.playlists.get('p-away')).toEqual(['jf-fireman']);
    expect(stores.requests.waitingReadyPlaylists()).toEqual([]);
    await app.close();
  });

  it('does not add a song the playlist already holds', async () => {
    const jf = mockJellyfin();
    jf.playlists.set('p1', ['jf-fireman']);
    const library = jellyfinLibrary({ url: 'http://jf.test', apiKey: 'k', fetch: jf.fetch });
    expect(await library.addToPlaylist('p1', 'jf-fireman', sahil.id)).toBe('added');
    expect(jf.adds).toEqual([]);
    expect(await library.addToPlaylist('nope', 'jf-fireman', sahil.id)).toBe('gone');
  });

  it('only logs the write in a dry run', async () => {
    const jf = mockJellyfin();
    jf.playlists.set('p1', []);
    const log = recordingLogger();
    const library = jellyfinLibrary({
      url: 'http://jf.test',
      apiKey: 'k',
      fetch: jf.fetch,
      dryRun: true,
      log,
    });
    expect(await library.addToPlaylist('p1', 'jf-halo', sahil.id)).toBe('added');
    expect(jf.adds).toEqual([]);
    expect(log.lines.some((l) => l.includes('would add to the playlist'))).toBe(true);
  });
});

describe('mapLimit', () => {
  it('keeps the order and never runs more than the limit at once', async () => {
    let running = 0;
    let most = 0;
    const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, n));
      running--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(most).toBe(2);
    expect(await mapLimit([], 4, async (n: number) => n)).toEqual([]);
  });
});
