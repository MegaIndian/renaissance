import { describe, expect, it } from 'vitest';

import type { HubEvent } from '@renaissance/core';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import { loadConfig } from '../src/config.js';
import { fakeCatalogue, fakeLibrary } from './fakes.js';
import { buildApp, memoryStores, mom, sahil } from './helpers.js';

async function hub() {
  const stores = memoryStores();
  const app = await buildApp({
    config: loadConfig({
      RENAISSANCE_HUB_DB: ':memory:',
      JELLYFIN_URL: 'http://jf.test',
      JELLYFIN_API_KEY: 'k',
    }),
    stores,
    authenticator: staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom }),
    library: fakeLibrary().library,
    catalogue: fakeCatalogue(),
    libraryWaitMs: 0,
    startRunner: false,
  });
  await app.ready();
  const events: HubEvent[] = [];
  app.hub.bus.subscribe(sahil.id, (event) => events.push(event));
  return { app, events };
}

const sahilAuth = { authorization: 'Bearer tok-sahil' };
const state = (device: string, position: number, playing: boolean) => ({
  device,
  deviceName: device === 'mac' ? 'Mac' : 'iPhone',
  queue: { ids: ['a', 'b', 'c'], index: 1, version: 2 },
  position,
  playing,
});

describe('/now-playing (picking up on another device)', () => {
  it('keeps what one device plays and gives it to the next, with its age', async () => {
    const { app, events } = await hub();
    expect(
      (await app.inject({ method: 'GET', url: '/now-playing', headers: sahilAuth })).statusCode,
    ).toBe(204);
    const put = await app.inject({
      method: 'POST',
      url: '/now-playing',
      headers: sahilAuth,
      payload: state('mac', 61, true),
    });
    expect(put.statusCode).toBe(204);
    expect(events.at(-1)).toMatchObject({
      type: 'now-playing',
      state: { device: 'mac', position: 61 },
    });
    const got = await app.inject({ method: 'GET', url: '/now-playing', headers: sahilAuth });
    expect(got.statusCode).toBe(200);
    const body = got.json();
    expect(body).toMatchObject({
      device: 'mac',
      deviceName: 'Mac',
      position: 61,
      playing: true,
      queue: { ids: ['a', 'b', 'c'], index: 1, version: 2 },
    });
    expect(body.age).toBeGreaterThanOrEqual(0);
    // Each user has their own.
    const momGot = await app.inject({
      method: 'GET',
      url: '/now-playing',
      headers: { authorization: 'Bearer tok-mom' },
    });
    expect(momGot.statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/now-playing' })).statusCode).toBe(401);
  });

  it('takes the position only from the device that holds the session', async () => {
    const { app, events } = await hub();
    await app.inject({
      method: 'POST',
      url: '/now-playing',
      headers: sahilAuth,
      payload: state('mac', 10, true),
    });
    const moved = await app.inject({
      method: 'POST',
      url: '/now-playing/position',
      headers: sahilAuth,
      payload: { device: 'mac', position: 25, playing: false },
    });
    expect(moved.statusCode).toBe(204);
    expect(events.at(-1)).toEqual({
      type: 'now-playing-position',
      device: 'mac',
      position: 25,
      playing: false,
    });
    // The phone takes over; the Mac's late position no longer counts.
    await app.inject({
      method: 'POST',
      url: '/now-playing',
      headers: sahilAuth,
      payload: state('phone', 25, true),
    });
    const late = await app.inject({
      method: 'POST',
      url: '/now-playing/position',
      headers: sahilAuth,
      payload: { device: 'mac', position: 26, playing: false },
    });
    expect(late.statusCode).toBe(409);
    const got = (
      await app.inject({ method: 'GET', url: '/now-playing', headers: sahilAuth })
    ).json();
    expect(got).toMatchObject({
      device: 'phone',
      position: 25,
      playing: true,
      queue: { index: 1 },
    });
  });

  it('turns away a malformed state', async () => {
    const { app } = await hub();
    const bad = await app.inject({
      method: 'POST',
      url: '/now-playing',
      headers: sahilAuth,
      payload: { device: 'mac', queue: { ids: 'nope' }, position: -1, playing: 'yes' },
    });
    expect(bad.statusCode).toBe(400);
  });
});
