import { HubClientError } from '@renaissance/core';
import type { HubClient, HubEvent } from '@renaissance/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  askedBy,
  followHouse,
  houseStore,
  loadMe,
  meStore,
  putHouseRequest,
  resetHouseForTests,
  saveScope,
  savedScope,
} from './house-requests';
import { EVENTS_RETRY_MS } from './hub';
import { request } from '../test/hub';

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  resetHouseForTests();
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('the whole house (F63)', () => {
  it('reads the profile again when the first try failed', async () => {
    const me = vi.fn().mockRejectedValueOnce(new Error('hub restarting')).mockResolvedValue({
      id: 'u1',
      name: 'Sahil',
      role: 'admin',
      mode: 'advanced',
      language: 'en',
    });
    const client = { me } as unknown as HubClient;
    loadMe(client);
    await flush();
    expect(meStore.get().profile).toBeNull();
    loadMe(client);
    await flush();
    expect(meStore.get().profile?.role).toBe('admin');
    loadMe(client);
    expect(me).toHaveBeenCalledTimes(2);
  });

  it('stops asking once the hub refuses, and keeps trying after a network drop', async () => {
    vi.useFakeTimers();
    const refused = {
      requests: vi.fn().mockRejectedValue(new HubClientError(403, 'forbidden')),
      events: vi.fn(),
    } as unknown as HubClient;
    const stop = followHouse(refused);
    await vi.advanceTimersByTimeAsync(EVENTS_RETRY_MS * 3);
    expect(houseStore.get().status).toBe('failed');
    expect(refused.requests).toHaveBeenCalledTimes(1);
    stop();

    const dropped = {
      requests: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
      events: vi.fn(),
    } as unknown as HubClient;
    const stopDropped = followHouse(dropped);
    await vi.advanceTimersByTimeAsync(EVENTS_RETRY_MS * 2 + 10);
    expect(dropped.requests).toHaveBeenCalledTimes(3);
    stopDropped();
    await vi.advanceTimersByTimeAsync(EVENTS_RETRY_MS * 2);
    expect(dropped.requests).toHaveBeenCalledTimes(3);
  });

  it("keeps the stream's newer copy over an admin's older retry answer", () => {
    const failed = request({ status: 'failed', updatedAt: '2026-12-12T10:00:00.050Z' });
    putHouseRequest(failed);
    putHouseRequest(request({ status: 'requested', updatedAt: '2026-12-12T10:00:00.000Z' }));
    expect(houseStore.get().requests.get(failed.id)?.status).toBe('failed');
  });

  it('hears each request turn Ready once on the house stream (F87)', async () => {
    let emit: ((event: HubEvent) => void) | null = null;
    const client = {
      requests: vi.fn().mockResolvedValue([request({ status: 'downloading' })]),
      events: vi.fn((on: (event: HubEvent) => void) => {
        emit = on;
        return () => {};
      }),
    } as unknown as HubClient;
    const ready: string[] = [];
    const stop = followHouse(client, (r) => ready.push(r.id));
    await flush();
    const done = request({ status: 'ready', updatedAt: '2026-12-12T10:00:00.000Z' });
    emit!({ type: 'request', request: done });
    emit!({ type: 'ready', request: done });
    // The same Ready again (a reconnect, a second watcher's copy) says nothing new.
    emit!({ type: 'ready', request: done });
    // A song Discover fetched for someone was not asked for: not listed, not announced.
    const background = request({
      id: '22222222-2222-4222-8222-222222222222',
      status: 'ready',
      origin: 'discover',
    });
    emit!({ type: 'ready', request: background });
    expect(houseStore.get().requests.has(background.id)).toBe(false);
    expect(ready).toEqual([done.id]);
    stop();
  });

  it('knows whether this profile asked or joined', () => {
    expect(askedBy(request({ requestedBy: 'u1' }), 'u1')).toBe(true);
    expect(askedBy(request({ requestedBy: 'u-mom', watchers: ['u1'] }), 'u1')).toBe(true);
    expect(askedBy(request({ requestedBy: 'u-mom' }), 'u1')).toBe(false);
    expect(askedBy(request({ requestedBy: 'u1' }), null)).toBe(false);
  });

  it('remembers Mine or Whole house per profile', () => {
    expect(savedScope('u1')).toBe('mine');
    saveScope('u1', 'house');
    expect(savedScope('u1')).toBe('house');
    expect(savedScope('u2')).toBe('mine');
    expect(savedScope(null)).toBe('mine');
    saveScope('u1', 'mine');
    expect(savedScope('u1')).toBe('mine');
  });
});
