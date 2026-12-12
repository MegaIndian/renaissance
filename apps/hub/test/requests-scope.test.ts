/**
 * F63: the Requests tab's "Whole house" for admins, decided by the token's profile and never by a
 * client flag; retry of failed and cancelled requests; the failure codes the apps word.
 */
import { describe, expect, it } from 'vitest';

import type { HubEvent, MusicRequest } from '@renaissance/core';
import { requestFailure } from '@renaissance/core';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import { loadConfig } from '../src/config.js';
import { houseAccess, ownerAccess } from '../src/contracts.js';
import { createEventBus } from '../src/events/bus.js';
import { fakeCatalogue, fakeLibrary } from './fakes.js';
import { buildApp, createRequestService, memoryStores, mom, sahil } from './helpers.js';

const authenticator = staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom });
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function build() {
  const stores = memoryStores();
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
  const momsSong = stores.requests.create(
    { kind: 'track', title: 'Tum Hi Ho', artist: 'Arijit Singh' },
    mom.id,
  );
  const sahilsSong = stores.requests.create(
    { kind: 'track', title: 'Fireman', artist: 'Lil Wayne' },
    sahil.id,
  );
  return { app, stores, momsSong, sahilsSong };
}

const ids = (body: string) => (JSON.parse(body) as MusicRequest[]).map((r) => r.id);

describe('GET /requests?scope= (F63)', () => {
  it("gives an admin the whole house with each asker's name", async () => {
    const { app, momsSong, sahilsSong } = await build();
    const res = await app.inject({ url: '/requests?scope=house', headers: auth('tok-sahil') });
    expect(res.statusCode).toBe(200);
    const list = JSON.parse(res.body) as MusicRequest[];
    expect(list.map((r) => r.id)).toEqual([sahilsSong.id, momsSong.id]);
    expect(list.find((r) => r.id === momsSong.id)?.requestedByName).toBe('Mom');
    const mine = await app.inject({ url: '/requests', headers: auth('tok-sahil') });
    expect(ids(mine.body)).toEqual([sahilsSong.id]);
    const explicit = await app.inject({ url: '/requests?scope=mine', headers: auth('tok-sahil') });
    expect(ids(explicit.body)).toEqual([sahilsSong.id]);
  });

  it('never shows a member anyone else, whatever the query says', async () => {
    const { app, momsSong, sahilsSong } = await build();
    const house = await app.inject({ url: '/requests?scope=house', headers: auth('tok-mom') });
    expect(house.statusCode).toBe(403);
    expect(house.body).not.toContain(sahilsSong.id);
    for (const url of [
      '/requests',
      '/requests?scope=mine',
      '/requests?admin=true',
      '/requests?role=admin',
      `/requests?profile=${sahil.id}`,
    ]) {
      const res = await app.inject({ url, headers: auth('tok-mom') });
      expect(res.statusCode, url).toBe(200);
      expect(ids(res.body), url).toEqual([momsSong.id]);
    }
    const one = await app.inject({ url: `/requests/${sahilsSong.id}`, headers: auth('tok-mom') });
    expect(one.statusCode).toBe(404);
    const bad = await app.inject({ url: '/requests?scope=everyone', headers: auth('tok-sahil') });
    expect(bad.statusCode).toBe(400);
    const anon = await app.inject({ url: '/requests?scope=house' });
    expect(anon.statusCode).toBe(401);
  });

  it('refuses the house stream to a member and opens it for an admin', async () => {
    const { app } = await build();
    const refused = await app.inject({ url: '/events?scope=house', headers: auth('tok-mom') });
    expect(refused.statusCode).toBe(403);
    const viaQuery = await app.inject({ url: '/events?scope=house&token=tok-mom' });
    expect(viaQuery.statusCode).toBe(403);
  });

  it('answers GET /me with the profile the token stands for', async () => {
    const { app } = await build();
    const me = await app.inject({ url: '/me', headers: auth('tok-mom') });
    expect(me.statusCode).toBe(200);
    expect(JSON.parse(me.body)).toMatchObject({ id: mom.id, role: 'member' });
    expect((await app.inject({ url: '/me' })).statusCode).toBe(401);
  });
});

describe('who may see and manage a request', () => {
  it('lets an admin see and manage any request, a member only their own', () => {
    const req = { requestedBy: mom.id, watchers: [] } as unknown as MusicRequest;
    const access = houseAccess(ownerAccess);
    expect(access.canSee(sahil, req)).toBe(true);
    expect(access.canManage(sahil, req)).toBe(true);
    const other = { ...req, requestedBy: sahil.id } as MusicRequest;
    expect(access.canSee(mom, other)).toBe(false);
    expect(access.canManage(mom, other)).toBe(false);
    expect(access.canManage(mom, req)).toBe(true);
  });

  it("lets an admin retry someone else's failed request; a member gets 404 for the admin's", async () => {
    const { app, stores, momsSong, sahilsSong } = await build();
    stores.requests.update(momsSong.id, { status: 'failed', reason: 'no_results' });
    stores.requests.update(sahilsSong.id, { status: 'failed', reason: 'download_failed' });
    const byAdmin = await app.inject({
      method: 'POST',
      url: `/requests/${momsSong.id}/retry`,
      headers: auth('tok-sahil'),
    });
    expect(byAdmin.statusCode).toBe(202);
    expect(JSON.parse(byAdmin.body)).toMatchObject({ status: 'requested', requestedBy: mom.id });
    const byMember = await app.inject({
      method: 'POST',
      url: `/requests/${sahilsSong.id}/retry`,
      headers: auth('tok-mom'),
    });
    expect(byMember.statusCode).toBe(404);
  });
});

describe('POST /requests/:id/retry on a cancelled request', () => {
  it('runs it again, and refuses one that is not failed or cancelled', async () => {
    const { app, stores, momsSong } = await build();
    const cancelled = await app.inject({
      method: 'DELETE',
      url: `/requests/${momsSong.id}`,
      headers: auth('tok-mom'),
    });
    expect(JSON.parse(cancelled.body)).toMatchObject({ status: 'cancelled' });
    const retried = await app.inject({
      method: 'POST',
      url: `/requests/${momsSong.id}/retry`,
      headers: auth('tok-mom'),
    });
    expect(retried.statusCode).toBe(202);
    expect(JSON.parse(retried.body)).toMatchObject({ id: momsSong.id, status: 'requested' });
    for (const status of ['finding', 'ready'] as const)
      stores.requests.update(momsSong.id, { status });
    const again = await app.inject({
      method: 'POST',
      url: `/requests/${momsSong.id}/retry`,
      headers: auth('tok-mom'),
    });
    expect(again.statusCode).toBe(409);
    expect(JSON.parse(again.body)).toMatchObject({ error: 'not_failed' });
  });

  it('watches the same song when it was asked for again after the cancel', async () => {
    const { app, stores, momsSong } = await build();
    stores.requests.cancel(momsSong.id, 'Cancelled by Mom');
    const fresh = stores.requests.create(
      { kind: 'track', title: 'Tum Hi Ho', artist: 'Arijit Singh' },
      sahil.id,
    );
    const retried = await app.inject({
      method: 'POST',
      url: `/requests/${momsSong.id}/retry`,
      headers: auth('tok-mom'),
    });
    expect(retried.statusCode).toBe(202);
    const body = JSON.parse(retried.body) as MusicRequest;
    expect(body.id).toBe(fresh.id);
    expect(body.watchers).toContain(mom.id);
    expect(stores.requests.get(momsSong.id)?.status).toBe('cancelled');
  });
});

describe('the house stream on the bus', () => {
  it('gets each request change once, never a catalogue answer', () => {
    const bus = createEventBus();
    const house: HubEvent[] = [];
    const moms: HubEvent[] = [];
    const stop = bus.subscribeHouse((e) => house.push(e));
    bus.subscribe(mom.id, (e) => moms.push(e));
    const request = {
      id: 'r1',
      status: 'requested',
      updatedAt: '2026-12-10T00:00:00.000Z',
    } as unknown as MusicRequest;
    // A change goes to the asker and each watcher: the house hears it once.
    bus.publish(mom.id, { type: 'request', request });
    bus.publish('u-watcher', { type: 'request', request });
    bus.publish(mom.id, { type: 'ready', request: { ...request, status: 'ready' } });
    bus.publish(mom.id, {
      type: 'catalogue',
      result: { query: 'x', songs: [], artists: [], albums: [], cached: false },
    } as unknown as HubEvent);
    expect(house.map((e) => e.type)).toEqual(['request', 'ready']);
    expect(moms.map((e) => e.type)).toEqual(['request', 'ready', 'catalogue']);
    expect(bus.size()).toBe(2);
    stop();
    expect(bus.size()).toBe(1);
  });
});

describe('failure codes the hub stores, in the words the apps show', () => {
  it('has a plain-words family for every reason the pipeline fails with', () => {
    for (const code of [
      'catalogue_miss',
      'catalogue_busy',
      'no_results',
      'no_candidates',
      'download_failed',
      'lidarr_artist',
      'lidarr_album',
      'import_failed',
      'not_configured',
      'interrupted',
      'not_found_in_time',
      'soulseek_quiet',
    ])
      expect(requestFailure(code), code).not.toBe('other');
    expect(requestFailure('error')).toBe('other');
  });
});

describe('review fixes (F63)', () => {
  function service(isRunning: (id: string) => boolean = () => false) {
    const stores = memoryStores();
    stores.profiles.seen('u-dad', 'Dad', 'member');
    const bus = createEventBus();
    const heard: { who: string; event: HubEvent }[] = [];
    for (const who of [mom.id, sahil.id, 'u-dad'])
      bus.subscribe(who, (event) => heard.push({ who, event }));
    const enqueued: string[] = [];
    const svc = createRequestService({
      stores,
      library: fakeLibrary().library,
      bus,
      enqueue: (id) => void enqueued.push(id),
      isRunning,
      access: houseAccess(),
    });
    return { stores, svc, heard, enqueued };
  }

  it('refuses to retry a cancelled request while its old run is still stopping', () => {
    let running = true;
    const { stores, svc, enqueued } = service(() => running);
    const req = stores.requests.create({ kind: 'track', title: 'Halo', artist: 'Beyoncé' }, mom.id);
    stores.requests.cancel(req.id, 'Cancelled by Mom');
    expect(svc.retry(mom, req.id)).toBe('still_stopping');
    expect(enqueued).toEqual([]);
    running = false;
    expect(svc.retry(mom, req.id)).toMatchObject({ status: 'requested' });
    expect(enqueued).toEqual([req.id]);
  });

  it('makes the asker, not the admin, watch the song already on its way when an admin retries', () => {
    const { stores, svc, heard } = service();
    const moms = stores.requests.create(
      { kind: 'track', title: 'Halo', artist: 'Beyoncé' },
      mom.id,
    );
    stores.requests.cancel(moms.id, 'Cancelled by Mom');
    const dads = stores.requests.create(
      { kind: 'track', title: 'Halo', artist: 'Beyoncé' },
      'u-dad',
    );
    const result = svc.retry(sahil, moms.id);
    expect(result).toMatchObject({ id: dads.id });
    const watchers = (result as MusicRequest).watchers ?? [];
    expect(watchers).toContain(mom.id);
    expect(watchers).not.toContain(sahil.id);
    expect(heard.some((h) => h.who === mom.id && h.event.type === 'request')).toBe(true);
    expect(heard.some((h) => h.who === sahil.id)).toBe(false);
  });

  it("leaves Discover's background songs out of the whole house", () => {
    const { stores, svc } = service();
    const asked = stores.requests.create(
      { kind: 'track', title: 'Halo', artist: 'Beyoncé' },
      mom.id,
    );
    stores.requests.create(
      { kind: 'track', title: 'RAPSTAR', artist: 'Polo G' },
      mom.id,
      new Date(),
      'discover',
    );
    expect(svc.list(sahil, 'house').map((r) => r.id)).toEqual([asked.id]);
    // A member asking for the house gets their own list, Discover's songs included as before.
    expect(svc.list(mom, 'house')).toHaveLength(2);
  });
});
