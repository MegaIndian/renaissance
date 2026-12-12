import { ServerError } from '@renaissance/core';
import type { Track } from '@renaissance/core';

import type {
  RenaissanceWatchModule,
  WatchSendProgress,
  WatchSendRequest,
} from '../../modules/renaissance-watch';
import { session, signIn, signOutForTests, track } from '@/test/fixtures';

import { i18n } from './i18n';
import { getItem, removeItem } from './kv';
import { toastStore } from './toast';
import {
  WATCH_MAX_BITRATE,
  estimateWatchBytes,
  formatBytes,
  planWatchSend,
  sendToWatch,
  songTarget,
  startWatchPlays,
  watchPlaysStore,
} from './watch-send';
import type { WatchLibrarySummary } from './watch-send';

type Listener = (payload: never) => void;

/** The native module in memory: what was handed over, and the watch's side of the events. */
function fakeWatch(library: WatchLibrarySummary | null = null, added?: number) {
  const listeners = new Map<string, Set<Listener>>();
  const requests: WatchSendRequest[] = [];
  const acks: number[] = [];
  const progress: WatchSendProgress = { total: 0, sent: 0, failed: 0 };
  const module = {
    setState: jest.fn(),
    status: jest.fn(),
    send: jest.fn((request: WatchSendRequest) => {
      requests.push(request);
      return added ?? request.songs.length;
    }),
    cancelSends: jest.fn(),
    sendProgress: jest.fn(() => progress),
    watchLibrary: jest.fn(() => library),
    ackPlays: jest.fn((id: number) => acks.push(id)),
    addListener: jest.fn((event: string, listener: Listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return { remove: () => listeners.get(event)!.delete(listener) };
    }),
  } as unknown as RenaissanceWatchModule & { cancelSends: jest.Mock };
  return {
    module,
    requests,
    acks,
    plays: (plays: unknown) =>
      listeners.get('onPlays')?.forEach((l) => (l as (m: unknown) => void)({ plays })),
  };
}

const t = i18n.t.bind(i18n);
const songs: Track[] = [
  track('1', { title: 'Carefree', duration: 200, bitrate: 320_000 }),
  track('2', { title: 'Sneaky Snitch', duration: 100, bitrate: 128_000 }),
];
const summary = (over: Partial<WatchLibrarySummary> = {}): WatchLibrarySummary => ({
  kind: 'library',
  used: 0,
  cap: 1_000_000_000,
  trackIds: [],
  ...over,
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('planning a send', () => {
  it('estimates a song at its bitrate, at most the watch copy', () => {
    expect(estimateWatchBytes(songs[0]!)).toBe((200 * WATCH_MAX_BITRATE) / 8);
    expect(estimateWatchBytes(songs[1]!)).toBe((100 * 128_000) / 8);
  });

  it('skips what the watch has and songs listed twice', () => {
    const plan = planWatchSend([...songs, songs[1]!], summary({ trackIds: ['1'] }));
    expect(plan.send.map((x) => x.id)).toEqual(['2']);
    expect(plan.already).toBe(1);
    expect(plan.fits).toBe(true);
  });

  it('does not fit past the cap, and fits when the watch has not said', () => {
    const plan = planWatchSend(songs, summary({ used: 999_000_000 }));
    expect(plan.fits).toBe(false);
    expect(plan.free).toBe(1_000_000);
    expect(planWatchSend(songs, null)).toMatchObject({ fits: true, free: null });
  });

  it('writes sizes in megabytes and gigabytes', () => {
    expect(formatBytes(120_400_000, 'en')).toBe('120 MB');
    expect(formatBytes(1_500_000_000, 'en')).toBe('1.5 GB');
    expect(formatBytes(4_000_000_000, 'gu')).toBe('4 GB');
  });
});

describe('Send to watch', () => {
  beforeEach(() => signIn());
  afterEach(() => {
    signOutForTests();
    toastStore.set(null);
  });

  it('hands the module token-free addresses, the header and what the watch shows', () => {
    const watch = fakeWatch(summary());
    const added = sendToWatch(
      { kind: 'album', id: 'al1', title: 'Royalty Free', subtitle: 'Kevin', tracks: songs },
      t,
      watch.module,
    );
    expect(added).toBe(2);
    const request = watch.requests[0]!;
    expect(request.collection).toEqual({
      id: 'al1',
      kind: 'album',
      title: 'Royalty Free',
      subtitle: 'Kevin',
      trackIds: ['1', '2'],
    });
    expect(request.songs[0]).toMatchObject({
      trackId: '1',
      title: 'Carefree',
      artist: 'Kevin',
      album: 'Royalty Free',
      duration: 200,
      account: '00000000-0000-4000-8000-000000000000',
    });
    for (const song of request.songs) {
      expect(song.url).toContain('/Audio/');
      expect(song.url).not.toContain(session.token);
    }
    expect(request.authorization).toContain(`Token="${session.token}"`);
    expect(toastStore.get()?.message).toBe('Sending 2 songs to the watch');
  });

  it('the undo stops the sending', () => {
    const watch = fakeWatch(summary());
    sendToWatch(songTarget(songs[0]!, t), t, watch.module);
    expect(toastStore.get()?.message).toBe('Sending 1 song to the watch');
    toastStore.get()?.undo?.();
    expect(watch.module.cancelSends).toHaveBeenCalled();
  });

  it('with every song there already, sends only the list, so the album shows on the watch', () => {
    const watch = fakeWatch(summary({ trackIds: ['1', '2'] }));
    const target = { kind: 'album' as const, id: 'al1', title: 'Royalty Free', subtitle: '' };
    expect(sendToWatch({ ...target, tracks: songs }, t, watch.module)).toBe(0);
    expect(watch.requests[0]?.collection.trackIds).toEqual(['1', '2']);
    expect(watch.requests[0]?.songs).toEqual([]);
    expect(watch.requests[0]?.authorization).toBe('');
    expect(toastStore.get()?.message).toBe('Royalty Free is already on the watch');
  });

  it('says the songs are on their way when they are queued already', () => {
    const watch = fakeWatch(summary(), 0);
    expect(sendToWatch(songTarget(songs[0]!, t), t, watch.module)).toBe(0);
    expect(toastStore.get()?.message).toBe('Carefree is already on its way to the watch');
  });

  it('refuses what does not fit, with the room needed and left', () => {
    const watch = fakeWatch(summary({ used: 999_000_000 }));
    expect(sendToWatch(songTarget(songs[0]!, t), t, watch.module)).toBe(0);
    expect(toastStore.get()).toMatchObject({
      tone: 'danger',
      message: expect.stringContaining('5 MB needed, 1 MB free') as unknown,
    });
  });

  it('says when the watch could not be reached', () => {
    const watch = fakeWatch(null, -1);
    expect(sendToWatch(songTarget(songs[0]!, t), t, watch.module)).toBe(0);
    expect(toastStore.get()?.message).toMatch(/Could not reach the watch/);
  });

  it('does nothing signed out or without the module', () => {
    signOutForTests();
    const watch = fakeWatch(summary());
    expect(sendToWatch(songTarget(songs[0]!, t), t, watch.module)).toBe(0);
    expect(sendToWatch(songTarget(songs[0]!, t), t, null)).toBe(0);
  });
});

describe('plays from the watch', () => {
  let stop: () => void = () => undefined;
  const play = (id: number, trackId = 't1', account = '00000000-0000-4000-8000-000000000000') => ({
    id,
    trackId,
    playedAt: 1_765_500_000_000 + id,
    account,
  });

  beforeEach(() => {
    removeItem('renaissance.watch.plays');
    watchPlaysStore.set({ pending: [], highest: 0 });
  });

  afterEach(() => {
    stop();
    signOutForTests();
    jest.useRealTimers();
  });

  it('reports each play with the time it happened, then lets the watch forget it', async () => {
    const markPlayed = jest.fn(() => Promise.resolve());
    signIn({ markPlayed });
    const watch = fakeWatch();
    stop = startWatchPlays(watch.module);
    watch.plays([play(1), play(2, 't2')]);
    expect(watch.acks).toEqual([]);
    await flush();
    expect(watch.acks).toEqual([2]);
    expect(markPlayed).toHaveBeenCalledWith(session, 't1', new Date(1_765_500_000_001));
    expect(markPlayed).toHaveBeenCalledWith(session, 't2', new Date(1_765_500_000_002));
    expect(watchPlaysStore.get().pending).toEqual([]);
  });

  it('ignores a play it already took', async () => {
    const markPlayed = jest.fn(() => Promise.resolve());
    signIn({ markPlayed });
    const watch = fakeWatch();
    stop = startWatchPlays(watch.module);
    watch.plays([play(1)]);
    await flush();
    watch.plays([play(1)]);
    await flush();
    expect(markPlayed).toHaveBeenCalledTimes(1);
  });

  it('keeps plays on the phone while the server is away and tries again later', async () => {
    jest.useFakeTimers();
    const markPlayed = jest
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(undefined);
    signIn({ markPlayed });
    const watch = fakeWatch();
    stop = startWatchPlays(watch.module, { retryMs: 1000 });
    watch.plays([play(1)]);
    await jest.advanceTimersByTimeAsync(0);
    expect(watch.acks).toEqual([1]);
    expect(watchPlaysStore.get().pending).toHaveLength(1);
    expect(JSON.parse(getItem('renaissance.watch.plays') ?? '{}')).toMatchObject({ highest: 1 });
    await jest.advanceTimersByTimeAsync(1000);
    expect(markPlayed).toHaveBeenCalledTimes(2);
    expect(watchPlaysStore.get().pending).toEqual([]);
  });

  it('reports plays that came in while a report was running', async () => {
    let release: () => void = () => undefined;
    const markPlayed = jest
      .fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
      .mockResolvedValue(undefined);
    signIn({ markPlayed });
    const watch = fakeWatch();
    stop = startWatchPlays(watch.module);
    watch.plays([play(1)]);
    await flush();
    watch.plays([play(2, 't2')]);
    release();
    await flush();
    await flush();
    expect(markPlayed).toHaveBeenCalledTimes(2);
    expect(watchPlaysStore.get().pending).toEqual([]);
  });

  it('does not let the watch forget plays the phone could not store', async () => {
    const storage = jest.requireMock<{ setItem: jest.Mock }>(
      '@react-native-async-storage/async-storage',
    );
    storage.setItem.mockRejectedValueOnce(new Error('disk full'));
    signIn({ markPlayed: jest.fn(() => Promise.resolve()) });
    const watch = fakeWatch();
    stop = startWatchPlays(watch.module);
    watch.plays([play(1)]);
    await flush();
    expect(watch.acks).toEqual([]);
  });

  it('drops a play for a song the server no longer has', async () => {
    const markPlayed = jest.fn(() => Promise.reject(new ServerError(404, '/UserPlayedItems/t1')));
    signIn({ markPlayed });
    const watch = fakeWatch();
    stop = startWatchPlays(watch.module);
    watch.plays([play(1)]);
    await flush();
    expect(watchPlaysStore.get().pending).toEqual([]);
  });

  it("holds another account's plays until that account is signed in", async () => {
    const markPlayed = jest.fn(() => Promise.resolve());
    signIn({ markPlayed });
    const watch = fakeWatch();
    stop = startWatchPlays(watch.module);
    watch.plays([play(1, 't1', 'other:u9'), play(2)]);
    await flush();
    expect(markPlayed).toHaveBeenCalledTimes(1);
    expect(watchPlaysStore.get().pending.map((x) => x.account)).toEqual(['other:u9']);
  });

  it('ignores a message it cannot read', async () => {
    signIn();
    const watch = fakeWatch();
    stop = startWatchPlays(watch.module);
    watch.plays([{ id: 'x' }]);
    await flush();
    expect(watch.acks).toEqual([]);
  });

  it('takes only server ids and ids not far in the future', async () => {
    const markPlayed = jest.fn(() => Promise.resolve());
    signIn({ markPlayed });
    const watch = fakeWatch();
    stop = startWatchPlays(watch.module);
    watch.plays([play(1, '..'), play(2, 'a/b'), play(Date.now() + 2 * 86_400_000), play(3)]);
    await flush();
    expect(markPlayed).toHaveBeenCalledTimes(1);
    expect(watch.acks).toEqual([3]);
  });

  it('stops the sending when the person signs out', () => {
    signIn();
    const watch = fakeWatch();
    stop = startWatchPlays(watch.module);
    signOutForTests();
    expect(watch.module.cancelSends).toHaveBeenCalled();
  });
});
