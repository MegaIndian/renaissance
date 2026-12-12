import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HubClientError, createStore, emptyQueue, initialPlayerSnapshot } from '@renaissance/core';
import type { HubClient, PlayerSnapshot, Track } from '@renaissance/core';
import type { ScrobbleStatus } from '@renaissance/core/scrobble';

import { setHubForTests } from './hub';
import {
  OUTBOX_RETRY_MS,
  attachScrobbling,
  noteScrobbleStatus,
  readOutbox,
  scrobbleSong,
} from './scrobble-feed';
import type { Feed } from './scrobble-feed';
import { signInFake } from '../test/fakes';
import { scrobbleSend } from '../test/hub';
import { sessionStore } from './session';

const track = (id: string, duration = 200): Track => ({
  id,
  title: `Song ${id}`,
  artistIds: ['a1'],
  artistName: 'Lil Wayne',
  albumTitle: 'Tha Carter II',
  duration,
  genres: [],
  isFavorite: false,
  playCount: 0,
});

const on: ScrobbleStatus = {
  enabled: true,
  lastfm: { available: true, connected: false },
  listenbrainz: { connected: true, user: 'x' },
  queued: 0,
};

function fakePlayer() {
  const store = createStore<PlayerSnapshot>(initialPlayerSnapshot);
  return {
    get snapshot() {
      return store.get();
    },
    subscribe: store.subscribe,
    /** Plays `t` for `seconds`, one update a second. */
    play(t: Track, key: number, seconds: number) {
      const queue = {
        ...emptyQueue,
        items: [t],
        order: [t],
        keys: [key],
        orderKeys: [key],
        index: 0,
      };
      for (let p = 0; p <= seconds; p += 1)
        store.set({ ...store.get(), queue, status: 'playing', position: p, duration: t.duration });
    },
  };
}

function hub(status: ScrobbleStatus = on) {
  const api = {
    status: vi.fn(async () => status),
    nowPlaying: vi.fn(async (_input: unknown) => undefined),
    listen: vi.fn(async (_input: unknown) => ({ result: 'queued' as const })),
  };
  const client = { url: 'http://hub.test', send: scrobbleSend(api) };
  setHubForTests(client as unknown as HubClient, 'u1');
  return api;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('scrobble feed', () => {
  let feed: Feed | null = null;
  beforeEach(() => {
    signInFake();
    noteScrobbleStatus(null);
    localStorage.clear();
  });
  afterEach(() => {
    feed?.stop();
    feed = null;
    setHubForTests(null);
    vi.useRealTimers();
  });

  it('maps a library track to the names the services match on', () => {
    expect(scrobbleSong(track('1'), 0)).toEqual({
      id: '1',
      title: 'Song 1',
      artist: 'Lil Wayne',
      album: 'Tha Carter II',
      duration: 200,
    });
    expect(scrobbleSong({ ...track('1'), title: ' ' }, 0)).toBeNull();
    expect(scrobbleSong({ ...track('1'), duration: 0 }, 180)?.duration).toBe(180);
  });

  it('says now playing at the start and sends one listen past the rule', async () => {
    const client = hub();
    const player = fakePlayer();
    feed = attachScrobbling(player);
    player.play(track('1'), 1, 120);
    await vi.waitFor(() => expect(client.listen).toHaveBeenCalledTimes(1));
    expect(client.nowPlaying).toHaveBeenCalledTimes(1);
    expect(client.listen.mock.calls[0]![0]).toMatchObject({ song: { id: '1' }, played: 100 });
  });

  it('sends nothing while scrobbling is off or nothing is connected', async () => {
    const client = hub({ ...on, listenbrainz: { connected: false } });
    const player = fakePlayer();
    feed = attachScrobbling(player);
    player.play(track('1'), 1, 120);
    await flush();
    await flush();
    expect(client.nowPlaying).not.toHaveBeenCalled();
    expect(client.listen).not.toHaveBeenCalled();
  });

  it('keeps a listen the hub could not take and sends it again later', async () => {
    const client = hub();
    client.listen.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const player = fakePlayer();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    feed = attachScrobbling(player);
    player.play(track('1'), 1, 120);
    await vi.waitFor(() => expect(readOutbox(sessionStore.get().session!.userId)).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(OUTBOX_RETRY_MS + 10);
    await vi.waitFor(() => expect(client.listen).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(readOutbox(sessionStore.get().session!.userId)).toHaveLength(0));
  });

  it('lets go of a listen the hub turned down', async () => {
    const client = hub();
    client.listen.mockRejectedValueOnce(new HubClientError(400, 'invalid_request'));
    const player = fakePlayer();
    feed = attachScrobbling(player);
    player.play(track('1'), 1, 120);
    await vi.waitFor(() => expect(client.listen).toHaveBeenCalledTimes(1));
    await flush();
    expect(readOutbox(sessionStore.get().session!.userId)).toHaveLength(0);
  });

  it('sends what an earlier visit kept once the hub is there', async () => {
    const userId = sessionStore.get().session!.userId;
    const kept = { song: scrobbleSong(track('9'), 0)!, listenedAt: 1_700_000_000, played: 100 };
    localStorage.setItem(`renaissance.scrobble.outbox.${userId}`, JSON.stringify([kept]));
    const client = hub();
    feed = attachScrobbling(fakePlayer());
    await vi.waitFor(() => expect(client.listen).toHaveBeenCalledWith(kept));
    await vi.waitFor(() => expect(readOutbox(userId)).toHaveLength(0));
  });

  it('keeps a listen kept during a pass, even with the outbox full', async () => {
    const userId = sessionStore.get().session!.userId;
    const full = Array.from({ length: 500 }, (_, i) => ({
      song: scrobbleSong(track(`old${i}`), 0)!,
      listenedAt: 1_700_000_000 + i,
      played: 100,
    }));
    localStorage.setItem(`renaissance.scrobble.outbox.${userId}`, JSON.stringify(full));
    const client = hub();
    // The hub takes the first old listen, then goes away.
    let calls = 0;
    client.listen.mockImplementation(async () => {
      calls += 1;
      if (calls > 1) throw new TypeError('Failed to fetch');
      return { result: 'queued' as const };
    });
    const player = fakePlayer();
    feed = attachScrobbling(player);
    player.play(track('new'), 7, 120);
    await vi.waitFor(() => expect(readOutbox(userId).some((l) => l.song.id === 'new')).toBe(true));
    await feed.drain();
    const left = readOutbox(userId);
    expect(left.some((l) => l.song.id === 'new')).toBe(true);
    expect(left.some((l) => l.song.id === 'old0')).toBe(false);
  });
});

describe('sign-out', () => {
  it('takes the waiting listens out of this browser with the queue', async () => {
    const { forgetQueue } = await import('./player');
    localStorage.setItem('renaissance.scrobble.outbox.u9', '[]');
    forgetQueue('u9');
    expect(localStorage.getItem('renaissance.scrobble.outbox.u9')).toBeNull();
  });
});
