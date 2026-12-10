import { HubClientError } from '@renaissance/core';
import type { HubClient } from '@renaissance/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { followHouse, houseStore, loadMe, meStore, resetHouseForTests } from './house-requests';
import { EVENTS_RETRY_MS } from './hub';

afterEach(() => {
  vi.useRealTimers();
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
});
