/**
 * F87: requests are the requester's. A member's list, stream and answers never carry another
 * member's request, "Ready" or the other profiles watching a request; the whole house is an
 * admin's, by the token's role. "Added by" names who brought an item onto the server.
 */
import { describe, expect, it } from 'vitest';

import type { AddedBy, HubEvent, MusicRequest, Profile } from '@renaissance/core';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import { loadConfig } from '../src/config.js';
import { createEventBus } from '../src/events/bus.js';
import type { PipelineDeps } from '../src/fetch/pipeline.js';
import { createRunner } from '../src/fetch/runner.js';
import { recordingLogger } from '../src/log.js';
import { viewedBy } from '../src/requests/view.js';
import {
  fakeCatalogue,
  fakeLibrary,
  fakeLidarr,
  fakeNavidrome,
  fakeSlskd,
  firemanSong,
  response,
} from './fakes.js';
import {
  buildApp,
  createPipeline,
  createRequestService,
  instantSleep,
  memoryStores,
  mom,
  sahil,
} from './helpers.js';

const kid: Profile = {
  id: 'u-kid',
  name: 'Kevin',
  role: 'member',
  mode: 'advanced',
  language: 'en',
};
const dad: Profile = { id: 'u-dad', name: 'Dad', role: 'member', mode: 'simple', language: 'en' };

function household() {
  const stores = memoryStores();
  stores.profiles.seen(kid.id, kid.name, kid.role);
  stores.profiles.seen(dad.id, dad.name, dad.role);
  return stores;
}

/** Each profile's own streams (two devices for Dad), and the admin's whole house. */
function listen(bus: ReturnType<typeof createEventBus>) {
  const heard = {
    mom: [] as HubEvent[],
    kid: [] as HubEvent[],
    dadPhone: [] as HubEvent[],
    dadLaptop: [] as HubEvent[],
    sahil: [] as HubEvent[],
    house: [] as HubEvent[],
  };
  bus.subscribe(mom.id, (e) => heard.mom.push(e));
  bus.subscribe(kid.id, (e) => heard.kid.push(e));
  bus.subscribe(dad.id, (e) => heard.dadPhone.push(e));
  bus.subscribe(dad.id, (e) => heard.dadLaptop.push(e));
  bus.subscribe(sahil.id, (e) => heard.sahil.push(e));
  bus.subscribeHouse((e) => heard.house.push(e));
  return heard;
}

const requestsIn = (events: HubEvent[]) =>
  events.flatMap((e) => (e.type === 'request' || e.type === 'ready' ? [e.request] : []));
const readies = (events: HubEvent[]) => events.filter((e) => e.type === 'ready');

function pipelineFor(stores: ReturnType<typeof household>, overrides: Partial<PipelineDeps> = {}) {
  const bus = createEventBus();
  const heard = listen(bus);
  const lib = fakeLibrary();
  const deps: PipelineDeps = {
    stores,
    bus,
    catalogue: fakeCatalogue(),
    library: lib.library,
    slskd: fakeSlskd({ results: { 'lil wayne fireman': [response('cuchillo', [{}])] } }).client,
    lidarr: fakeLidarr({}).client,
    navidrome: fakeNavidrome().client,
    lidarrDownloadsDir: '/files/downloads/music/complete',
    log: recordingLogger(),
    sleep: instantSleep,
    downloadTimeoutMs: 1,
    tracksTimeoutMs: 1000,
    ...overrides,
  };
  const pipeline = createPipeline(deps);
  const service = createRequestService({ stores, library: lib.library, bus, enqueue: () => {} });
  return { bus, heard, pipeline, service };
}

describe('the Ready push goes to the requester only (F87)', () => {
  it('reaches the asker and the profile who asked too, never another member, on any device', async () => {
    const stores = household();
    const { heard, pipeline, service } = pipelineFor(stores);
    const asked = await service.create(mom, { kind: 'track', ...firemanSong });
    expect(asked.kind).toBe('request');
    const id = (asked as { request: MusicRequest }).request.id;
    // Kevin asks for the same song while it is on its way: he watches Mom's request.
    expect(await service.create(kid, { kind: 'track', ...firemanSong })).toMatchObject({
      kind: 'duplicate',
    });
    expect((await pipeline.run(id))?.status).toBe('ready');

    expect(readies(heard.mom)).toHaveLength(1);
    expect(readies(heard.kid)).toHaveLength(1);
    // Dad asked for nothing: neither of his devices hears a thing, not even a status change.
    expect(requestsIn(heard.dadPhone)).toEqual([]);
    expect(requestsIn(heard.dadLaptop)).toEqual([]);
    // The admin's own stream is theirs too; the whole house is where they see everyone's.
    expect(requestsIn(heard.sahil)).toEqual([]);
    expect(readies(heard.house)).toHaveLength(1);
    expect(readies(heard.house)[0]!.request.watchers).toEqual([kid.id]);
  });

  it('never names the other profiles on the request in a member’s own stream', async () => {
    const stores = household();
    const { heard, pipeline, service } = pipelineFor(stores);
    const asked = await service.create(mom, { kind: 'track', ...firemanSong });
    const id = (asked as { request: MusicRequest }).request.id;
    await service.create(kid, { kind: 'track', ...firemanSong });
    await service.create(dad, { kind: 'track', ...firemanSong });
    await pipeline.run(id);
    // The asker learns nobody's id; each watcher sees only themselves.
    for (const r of requestsIn(heard.mom)) expect(r.watchers).toBeUndefined();
    for (const r of requestsIn(heard.kid)) expect(r.watchers).toEqual([kid.id]);
    for (const r of requestsIn(heard.dadPhone)) expect(r.watchers).toEqual([dad.id]);
    expect(requestsIn(heard.house).at(-1)?.watchers?.toSorted()).toEqual([dad.id, kid.id]);
  });

  it('tells the watchers too when a restart fails a request', () => {
    const stores = household();
    const { bus, heard } = pipelineFor(stores);
    const req = stores.requests.create({ kind: 'track', ...firemanSong }, mom.id);
    stores.requests.watch(req.id, kid.id);
    stores.requests.update(req.id, { status: 'downloading' });
    const runner = createRunner({ stores, bus, pipeline: { run: async () => undefined } } as never);
    runner.recover();
    expect(requestsIn(heard.mom).map((r) => r.status)).toEqual(['failed']);
    expect(requestsIn(heard.kid).map((r) => r.status)).toEqual(['failed']);
    expect(requestsIn(heard.dadPhone)).toEqual([]);
  });
});

describe('the hub’s scope boundary over HTTP (F87)', () => {
  const authenticator = staticAuthenticator({
    'tok-sahil': sahil,
    'tok-mom': mom,
    'tok-kid': kid,
    'tok-dad': dad,
  });
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  async function build() {
    const stores = household();
    const app = await buildApp({
      config: loadConfig({
        RENAISSANCE_HUB_DB: ':memory:',
        JELLYFIN_URL: 'http://jf.test',
        JELLYFIN_API_KEY: 'k',
      }),
      stores,
      authenticator,
      library: fakeLibrary().library,
      catalogue: fakeCatalogue(),
      startRunner: false,
    });
    await app.ready();
    const momsSong = stores.requests.create({ kind: 'track', ...firemanSong }, mom.id);
    stores.requests.watch(momsSong.id, kid.id);
    const dadsSong = stores.requests.create(
      { kind: 'track', title: 'Tum Hi Ho', artist: 'Arijit Singh' },
      dad.id,
    );
    stores.requests.update(dadsSong.id, { status: 'ready', detail: 'Imported' });
    return { app, stores, momsSong, dadsSong };
  }

  it('lists a member only what they asked for or joined, without the other watchers', async () => {
    const { app, momsSong, dadsSong } = await build();
    for (const url of ['/requests', '/requests?scope=house', '/requests?scope=mine&scope=house']) {
      const kids = JSON.parse((await app.inject({ url, headers: auth('tok-kid') })).body) as
        MusicRequest[] | { error: string };
      if (!Array.isArray(kids)) {
        expect(kids.error).toBeDefined();
        continue;
      }
      expect(kids.map((r) => r.id)).toEqual([momsSong.id]);
      expect(kids[0]!.watchers).toEqual([kid.id]);
    }
    const moms = JSON.parse(
      (await app.inject({ url: '/requests', headers: auth('tok-mom') })).body,
    ) as MusicRequest[];
    expect(moms.map((r) => r.id)).toEqual([momsSong.id]);
    expect(moms[0]!.watchers).toBeUndefined();
    // Someone else's request by id is not there at all, Ready or not.
    for (const [token, id] of [
      ['tok-kid', dadsSong.id],
      ['tok-mom', dadsSong.id],
      ['tok-dad', momsSong.id],
    ] as const) {
      const res = await app.inject({ url: `/requests/${id}`, headers: auth(token) });
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain('Tum Hi Ho');
      expect(res.body).not.toContain('Fireman');
    }
    // The admin sees the house whole, watchers and all.
    const house = JSON.parse(
      (await app.inject({ url: '/requests?scope=house', headers: auth('tok-sahil') })).body,
    ) as MusicRequest[];
    expect(house.find((r) => r.id === momsSong.id)?.watchers).toEqual([kid.id]);
    expect(house.find((r) => r.id === dadsSong.id)?.requestedByName).toBe('Dad');
  });

  it('refuses the house stream and the house list to every member', async () => {
    const { app } = await build();
    for (const token of ['tok-mom', 'tok-kid', 'tok-dad']) {
      for (const url of [
        `/events?token=${token}&scope=house`,
        '/requests?scope=house',
        '/collection?scope=house',
      ]) {
        const res = await app.inject({ url, headers: auth(token) });
        expect(res.statusCode).toBe(403);
      }
    }
  });

  it('answers a member who joins a request without naming its other watchers', async () => {
    const { app, momsSong, stores } = await build();
    const res = await app.inject({
      method: 'POST',
      url: '/requests',
      headers: auth('tok-dad'),
      payload: { kind: 'track', ...firemanSong },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { alreadyRequested: true; request: MusicRequest };
    expect(body.request.id).toBe(momsSong.id);
    expect(body.request.watchers).toEqual([dad.id]);
    // The hub still holds them all.
    expect(stores.requests.get(momsSong.id)?.watchers?.toSorted()).toEqual([dad.id, kid.id]);
  });
});

describe('added by (F87)', () => {
  it('names who brought each item onto the server, never the caller and never a placeholder', async () => {
    const stores = household();
    const file = (profile: string, item: string, source: 'request' | 'add') =>
      stores.collection.add({
        profile,
        item,
        kind: 'album',
        title: item,
        artist: 'x',
        addedBy: profile,
        source,
      });
    // Kevin's request brought the album in; Mom asked for it too (filed after him).
    file(kid.id, 'jf-carter', 'request');
    file(mom.id, 'jf-carter', 'request');
    // Mom's own request, and an album Dad only added from what the server already had.
    file(mom.id, 'jf-sasha', 'request');
    file(dad.id, 'jf-old', 'add');
    // Ready before Jellyfin listed it: no item to put a name on yet.
    file(dad.id, 'mb:release-group:abc', 'request');

    const app = await buildApp({
      config: loadConfig({
        RENAISSANCE_HUB_DB: ':memory:',
        JELLYFIN_URL: 'http://jf.test',
        JELLYFIN_API_KEY: 'k',
      }),
      stores,
      authenticator: staticAuthenticator({ 'tok-mom': mom, 'tok-kid': kid, 'tok-dad': dad }),
      library: fakeLibrary().library,
      catalogue: fakeCatalogue(),
      startRunner: false,
    });
    await app.ready();
    const seen = async (token: string) => {
      const res = await app.inject({
        url: '/collection/added-by',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      return JSON.parse(res.body) as AddedBy[];
    };
    expect(await seen('tok-dad')).toEqual([
      { item: 'jf-sasha', name: 'Mom' },
      { item: 'jf-carter', name: 'Kevin' },
    ]);
    // Kevin's own arrival is not named to him; Mom's first ask for jf-carter came after his.
    expect(await seen('tok-kid')).toEqual([{ item: 'jf-sasha', name: 'Mom' }]);
    expect(await seen('tok-mom')).toEqual([{ item: 'jf-carter', name: 'Kevin' }]);
    // Names only: no ids, no requests, no dates.
    expect(JSON.stringify(await seen('tok-dad'))).not.toMatch(/u-|addedAt|status/);
    const anonymous = await app.inject({ url: '/collection/added-by' });
    expect(anonymous.statusCode).toBe(401);
  });

  it('keeps the other watchers out of viewedBy and leaves a request without any alone', () => {
    const base = { id: 'r', watchers: ['a', 'b'] } as unknown as MusicRequest;
    expect(viewedBy('a', base).watchers).toEqual(['a']);
    expect('watchers' in viewedBy('c', base)).toBe(false);
    const none = { id: 'r' } as unknown as MusicRequest;
    expect(viewedBy('a', none)).toBe(none);
  });
});
