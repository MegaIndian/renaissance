import * as Q from '@renaissance/core';
import { act, renderHook } from '@testing-library/react-native';

import type { RenaissanceWatchModule, WatchLinkStatus } from '../../modules/renaissance-watch';
import { setLibrary, signIn, signOutForTests, track } from '@/test/fixtures';

import { i18n } from './i18n';
import { getPlayer, resetPlayerForTests } from './player';
import { startWatchBridge, useWatchStatus } from './watch';
import type { WatchState } from './watch-protocol';

type Listener = (payload: unknown) => void;

/** The native module, in memory: what the phone handed the watch, and a way to press on the watch. */
function fakeWatch(initial: Partial<WatchLinkStatus> = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const states: WatchState[] = [];
  let status: WatchLinkStatus = {
    supported: true,
    paired: true,
    installed: true,
    reachable: true,
    ...initial,
  };
  const module = {
    setState: jest.fn((state: Record<string, unknown>) => states.push(state as never)),
    status: jest.fn(() => status),
    addListener: jest.fn((event: string, listener: Listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return { remove: () => listeners.get(event)!.delete(listener) };
    }),
  } as unknown as RenaissanceWatchModule;
  return {
    module,
    states,
    last: () => states[states.length - 1]!,
    press: (message: unknown) => listeners.get('onCommand')?.forEach((l) => l(message)),
    setStatus: (next: Partial<WatchLinkStatus>) => {
      status = { ...status, ...next };
      listeners.get('onStatus')?.forEach((l) => l(status));
    },
    listening: (event: string) => listeners.get(event)?.size ?? 0,
  };
}

const songs = [track('1', { title: 'Carefree' }), track('2', { title: 'Sneaky Snitch' })];

describe('the watch bridge', () => {
  let stop: () => void = () => undefined;

  beforeEach(() => {
    resetPlayerForTests();
    signOutForTests();
  });

  afterEach(() => {
    stop();
    resetPlayerForTests();
  });

  it('does nothing without the native module', () => {
    expect(() => startWatchBridge(null)()).not.toThrow();
  });

  it('tells the watch nothing is playing, then the song that starts', () => {
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    expect(watch.last().trackId).toBeNull();
    getPlayer().playTracks(songs, 0);
    expect(watch.last()).toMatchObject({ trackId: '1', title: 'Carefree', artist: 'Kevin' });
    expect(watch.last().hasNext).toBe(true);
  });

  it('runs the watch presses on the phone player', () => {
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    const player = getPlayer();
    player.playTracks(songs, 0);
    const pause = jest.spyOn(player, 'pause');
    const play = jest.spyOn(player, 'play');
    watch.press({ v: 1, id: 10, command: 'pause' });
    watch.press({ v: 1, id: 20, command: 'play' });
    expect(pause).toHaveBeenCalled();
    expect(play).toHaveBeenCalled();
    watch.press({ v: 1, id: 30, command: 'next' });
    expect(player.snapshot.queue.index).toBe(1);
    expect(watch.last().trackId).toBe('2');
    watch.press({ v: 1, id: 40, command: 'volume', value: 0.35 });
    expect(player.snapshot.volume).toBeCloseTo(0.35);
    expect(watch.last().volume).toBeCloseTo(0.35);
  });

  it('likes the playing song through the server and shows the heart from the library', async () => {
    const set = jest.fn(() => Promise.resolve());
    signIn({ favorites: { set } } as never);
    setLibrary(songs);
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    getPlayer().playTracks(songs, 0);
    expect(watch.last().liked).toBe(false);
    await act(async () => {
      watch.press({ v: 1, id: 50, command: 'like', trackId: '1', value: true });
      await Promise.resolve();
    });
    expect(set).toHaveBeenCalledWith(expect.anything(), '1', true);
    expect(watch.last().liked).toBe(true);
  });

  it('says the heart the watch asked for while the server has not answered', async () => {
    let answer: () => void = () => undefined;
    const set = jest.fn(() => new Promise<void>((resolve) => (answer = resolve)));
    signIn({ favorites: { set } } as never);
    setLibrary(songs);
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    getPlayer().playTracks(songs, 0);
    watch.press({ v: 1, id: 5, command: 'like', trackId: '1', value: true });
    expect(watch.last()).toMatchObject({ ack: 5, liked: true });
    await act(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(watch.last().liked).toBe(true);
  });

  it('puts the heart back when the server refuses', async () => {
    const set = jest.fn(() => Promise.reject(new Error('offline')));
    signIn({ favorites: { set } } as never);
    setLibrary(songs);
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    getPlayer().playTracks(songs, 0);
    await act(async () => {
      watch.press({ v: 1, id: 60, command: 'like', trackId: '1', value: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(watch.last().liked).toBe(false);
  });

  it('keeps the heart for a song the library does not hold, and puts it back on a refusal', async () => {
    let refuse = false;
    const set = jest.fn(() => (refuse ? Promise.reject(new Error('offline')) : Promise.resolve()));
    signIn({ favorites: { set } } as never);
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    getPlayer().playTracks(songs, 0);
    await act(async () => {
      watch.press({ v: 1, id: 70, command: 'like', trackId: '1', value: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(watch.last().liked).toBe(true);
    refuse = true;
    await act(async () => {
      watch.press({ v: 1, id: 80, command: 'like', trackId: '1', value: false });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(watch.last().liked).toBe(true);
  });

  it('drops a press older than one already applied, and says which it applied', () => {
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    const player = getPlayer();
    player.playTracks(songs, 0);
    watch.press({ v: 1, id: 500, command: 'volume', value: 0.3 });
    expect(watch.last().ack).toBe(500);
    watch.press({ v: 1, id: 400, command: 'volume', value: 0.9 });
    expect(player.snapshot.volume).toBeCloseTo(0.3);
    expect(watch.last().ack).toBe(500);
  });

  it('holds a press that woke the app until the saved queue is back, then runs it', () => {
    signIn();
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    const player = getPlayer();
    const next = jest.spyOn(player, 'next');
    watch.press({ v: 1, id: 600, command: 'next' });
    expect(next).not.toHaveBeenCalled();
    expect(watch.last().ack).toBe(0);
    player.restore(Q.replace(Q.emptyQueue, songs, 0), 0);
    expect(next).toHaveBeenCalled();
    expect(watch.last()).toMatchObject({ ack: 600, trackId: '2' });
  });

  it('runs a held press after a while when no queue comes back', () => {
    jest.useFakeTimers();
    try {
      signIn();
      const watch = fakeWatch();
      stop = startWatchBridge(watch.module);
      watch.press({ v: 1, id: 700, command: 'play' });
      expect(watch.last().ack).toBe(0);
      jest.advanceTimersByTime(15_000);
      expect(watch.last().ack).toBe(700);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a refused like puts back the heart the song had, not the opposite of the press', async () => {
    const set = jest.fn(() => Promise.reject(new Error('offline')));
    signIn({ favorites: { set } } as never);
    setLibrary([{ ...songs[0]!, isFavorite: true }, songs[1]!]);
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    getPlayer().playTracks(songs, 0);
    await act(async () => {
      watch.press({ v: 1, id: 800, command: 'like', trackId: '1', value: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(watch.last().liked).toBe(true);
  });

  it('two quick hearts end on the last one pressed', async () => {
    const calls: boolean[] = [];
    const set = jest.fn((_s: unknown, _id: string, value: boolean) => {
      calls.push(value);
      return Promise.resolve();
    });
    signIn({ favorites: { set } } as never);
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    getPlayer().playTracks(songs, 0);
    await act(async () => {
      watch.press({ v: 1, id: 901, command: 'like', trackId: '1', value: true });
      watch.press({ v: 1, id: 902, command: 'like', trackId: '1', value: false });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls).toEqual([true, false]);
    expect(watch.last().liked).toBe(false);
  });

  it('answers a stale or unreadable press with the state as it is now', () => {
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    getPlayer().playTracks(songs, 1);
    const sent = watch.states.length;
    watch.press({ v: 1, id: 90, command: 'like', trackId: '1', value: true });
    watch.press({ v: 9, command: 'explode' });
    expect(watch.states.length).toBe(sent + 2);
    expect(watch.last().trackId).toBe('2');
  });

  it('sends the state again in the new language and stops listening when stopped', async () => {
    const watch = fakeWatch();
    stop = startWatchBridge(watch.module);
    getPlayer().playTracks([track('3', { title: '', artistName: '' })], 0);
    expect(watch.last()).toMatchObject({ title: 'Untitled', artist: 'Unknown artist' });
    await act(() => i18n.changeLanguage('gu'));
    expect(watch.last().title).not.toBe('Untitled');
    await act(() => i18n.changeLanguage('en'));
    stop();
    stop = () => undefined;
    expect(watch.listening('onCommand')).toBe(0);
    const sent = watch.states.length;
    getPlayer().next();
    expect(watch.states.length).toBe(sent);
  });
});

describe('useWatchStatus', () => {
  it('follows the native status and reads nothing without the module', async () => {
    const watch = fakeWatch({ reachable: false });
    const { result, unmount } = await renderHook(() => useWatchStatus(watch.module));
    expect(result.current.reachable).toBe(false);
    await act(() => watch.setStatus({ reachable: true }));
    expect(result.current.reachable).toBe(true);
    await unmount();
    expect(watch.listening('onStatus')).toBe(0);
    const none = await renderHook(() => useWatchStatus(null));
    expect(none.result.current.supported).toBe(false);
  });
});
