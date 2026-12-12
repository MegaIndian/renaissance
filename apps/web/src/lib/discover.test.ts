import { songKey } from '@renaissance/core';
import type { Discover, HubClient } from '@renaissance/core';
import { listeningSeedScores } from '@renaissance/core/discover-deck';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  discoverSeeds,
  discoverStore,
  hideDiscoverSong,
  loadDiscover,
  resetDiscover,
  setDiscoverVibe,
} from './discover';
import { getListeningLog, recordListen, resetHistoryForTests, startHistory } from './history';
import { setHubForTests } from './hub';
import { libraryStore } from './library';
import { listen, session, track } from '../test/fakes';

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
});

describe('Discover seeds from the listening log (F47)', () => {
  const library = libraryStore.get();
  afterEach(() => {
    resetHistoryForTests();
    libraryStore.set(library);
  });

  it('adds the songs played in full lately and drops the ones skipped more than played', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const now = Date.now();
    const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
    await startHistory(session);
    for (let i = 0; i < 3; i += 1)
      await recordListen(
        listen({
          trackId: 'x1',
          title: 'Calling My Phone',
          artistName: 'Lil Tjay',
          at: ago(i + 1),
        }),
      );
    await recordListen(
      listen({
        trackId: 'x2',
        title: 'Skipped Song',
        artistName: 'Skip Artist',
        at: ago(1),
        skipped: true,
        completed: false,
      }),
    );
    libraryStore.set((s) => ({
      ...s,
      snapshot: {
        ...s.snapshot,
        tracks: [
          track('a', { title: 'Skipped Song', artistName: 'Skip Artist' }),
          track('b', { title: 'Halo', artistName: 'Beyoncé' }),
        ],
      },
    }));
    const discover = vi.fn().mockResolvedValue(whole);
    setHubForTests({ discover } as unknown as HubClient);
    await loadDiscover();
    const { songs, have } = discover.mock.calls[0]![0] as { songs: unknown[]; have: string[] };
    expect(songs).toEqual([
      { title: 'Calling My Phone', artist: 'Lil Tjay' },
      { title: 'Halo', artist: 'Beyoncé' },
    ]);
    expect(have).toContain(songKey('Calling My Phone', 'Lil Tjay'));
    vi.restoreAllMocks();
  });

  it('asks with the library alone when the log does not answer in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await startHistory(session);
    const log = getListeningLog()!;
    vi.spyOn(log, 'events').mockReturnValue(new Promise(() => undefined));
    const discover = vi.fn().mockResolvedValue(whole);
    setHubForTests({ discover } as unknown as HubClient);
    const loading = loadDiscover();
    await vi.advanceTimersByTimeAsync(1500);
    await loading;
    expect(discover).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('ranks a song up by its artist’s plays in the log, and seeds from the library alone without one', () => {
    const now = Date.parse('2026-12-12T12:00:00Z');
    const tracks = [
      track('a', { title: 'Favourite', artistName: 'Someone', isFavorite: true }),
      track('b', { title: 'Deep Cut', artistName: 'Lil Tjay' }),
    ];
    expect(discoverSeeds(tracks, [], now).songs[0]).toEqual({
      title: 'Favourite',
      artist: 'Someone',
    });
    const log = listeningSeedScores(
      Array.from({ length: 8 }, (_, i) =>
        listen({
          id: `seed${i}`,
          trackId: `o${i}`,
          title: `Other ${i}`,
          artistName: 'Lil Tjay',
          at: new Date(now - 86_400_000).toISOString(),
        }),
      ),
      now,
    );
    const seeded = discoverSeeds(tracks, [], now, log).songs;
    // Eight full plays this week put Lil Tjay first, with the log's top song for the artist.
    expect(seeded[0]!.artist).toBe('Lil Tjay');
    expect(seeded.map((s) => s.artist)).toContain('Someone');
  });
});
