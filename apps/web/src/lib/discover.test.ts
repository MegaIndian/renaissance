import type { Discover, HubClient } from '@renaissance/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DISCOVER_RETRY_MS,
  discoverStore,
  hideDiscoverSong,
  loadDiscover,
  resetDiscover,
  setDiscoverVibe,
} from './discover';
import { requestsStore, setHubForTests } from './hub';
import { request } from '../test/hub';

const whole: Discover = {
  seeds: ['Calling My Phone'],
  songs: [{ song: { id: 'dz:track:1', title: 'RAPSTAR', artist: 'Polo G' }, because: [] }],
  releases: [],
  chart: [{ id: 'dz:track:3', title: 'Chart Song', artist: 'Somebody' }],
  generatedAt: '2026-12-06T00:00:00.000Z',
};
const noSongs: Discover = { ...whole, songs: [] };
const noChart: Discover = { ...whole, chart: [] };

afterEach(() => {
  vi.useRealTimers();
  requestsStore.set(new Map());
  setHubForTests(null);
  resetDiscover();
});

describe('Discover answers kept in the tab', () => {
  it('keeps a whole answer for switching back, and asks again after a part-filled one', async () => {
    const discover = vi.fn().mockResolvedValueOnce(noChart).mockResolvedValue(whole);
    setHubForTests({ discover } as unknown as HubClient);
    await loadDiscover();
    expect(discoverStore.get().data?.chart).toEqual([]);
    await setDiscoverVibe('edm');
    await setDiscoverVibe(null);
    // The part-filled own mix was not kept: asked again.
    expect(discover).toHaveBeenCalledTimes(3);
    expect(discoverStore.get().data?.chart).toHaveLength(1);
    await setDiscoverVibe('edm');
    await setDiscoverVibe(null);
    expect(discover).toHaveBeenCalledTimes(3);
  });

  it('a profile with no seed songs is whole with the chart alone', async () => {
    const discover = vi.fn().mockResolvedValue({ ...noSongs, seeds: [] });
    setHubForTests({ discover } as unknown as HubClient);
    await loadDiscover();
    await setDiscoverVibe('edm');
    await setDiscoverVibe(null);
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('an older ask that fails late does not overwrite a newer answer on screen', async () => {
    let failOld!: (e: Error) => void;
    const discover = vi
      .fn()
      .mockReturnValueOnce(new Promise((_, reject) => (failOld = reject)))
      .mockResolvedValue(whole);
    setHubForTests({ discover } as unknown as HubClient);
    const old = loadDiscover();
    await loadDiscover(true);
    expect(discoverStore.get().status).toBe('ready');
    failOld(new Error('timeout'));
    await old;
    expect(discoverStore.get()).toMatchObject({ status: 'ready', data: whole });
  });

  it('a sign-out forgets the answers, so the next person is asked for afresh', async () => {
    const discover = vi.fn().mockResolvedValue(whole);
    setHubForTests({ discover } as unknown as HubClient);
    await loadDiscover();
    resetDiscover();
    expect(discoverStore.get()).toMatchObject({ status: 'idle', data: null, vibe: null });
    await setDiscoverVibe(null);
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('a song turned down while an answer is on its way stays out of that answer', async () => {
    let answer!: (d: Discover) => void;
    const discover = vi.fn().mockReturnValue(new Promise<Discover>((r) => (answer = r)));
    const hideSong = vi.fn().mockResolvedValue(undefined);
    setHubForTests({ discover, hideSong } as unknown as HubClient);
    const pending = loadDiscover();
    await hideDiscoverSong(whole.songs[0]!, ((k: string) => k) as never);
    answer(whole);
    await pending;
    expect(discoverStore.get().data?.songs).toEqual([]);
  });

  it('a half answer is asked again by itself, but not once the tab went to another vibe', async () => {
    vi.useFakeTimers();
    const edm: Discover = { ...whole, vibe: 'edm', chart: [] };
    const discover = vi
      .fn()
      .mockImplementation((input: { vibe?: string }) =>
        Promise.resolve(input.vibe === 'edm' ? edm : noSongs),
      );
    setHubForTests({ discover } as unknown as HubClient);
    requestsStore.set(
      new Map([['r1', request({ title: 'Calling My Phone', artist: 'Lil Tjay' })]]),
    );
    await loadDiscover();
    expect(discoverStore.get().retry).toBe('asking');
    await vi.advanceTimersByTimeAsync(DISCOVER_RETRY_MS[0]);
    expect(discover).toHaveBeenCalledTimes(2);
    await setDiscoverVibe('edm');
    expect(discoverStore.get()).toMatchObject({ vibe: 'edm', retry: null });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(discover).toHaveBeenCalledTimes(3);
    expect(discover.mock.calls.every((c, i) => i < 2 || c[0].vibe === 'edm')).toBe(true);
  });

  it('a sign-out stops the tries', async () => {
    vi.useFakeTimers();
    const discover = vi.fn().mockResolvedValue(noSongs);
    setHubForTests({ discover } as unknown as HubClient);
    requestsStore.set(
      new Map([['r1', request({ title: 'Calling My Phone', artist: 'Lil Tjay' })]]),
    );
    await loadDiscover();
    resetDiscover();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(discover).toHaveBeenCalledTimes(1);
  });
});
