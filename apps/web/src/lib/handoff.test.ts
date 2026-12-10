import { emptyQueue, replace } from '@renaissance/core';
import type { HubClient, NowPlaying, NowPlayingInput, NowPlayingPosition } from '@renaissance/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeAdapter, session, tracks } from '../test/fakes';
import { deviceId, deviceName, onEvent, startHandoff, stopHandoff } from './handoff';
import { hubStore } from './hub';
import { libraryStore } from './library';
import {
  getPlayer,
  loadWasPlaying,
  queueRecord,
  resetPlayerForTests,
  restoreQueue,
  saveQueue,
  saveWasPlaying,
} from './player';
import { sessionStore } from './session';
import { toastStore } from './toast';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeHub(remote?: NowPlaying) {
  const sent: NowPlayingInput[] = [];
  const positions: NowPlayingPosition[] = [];
  let held = true;
  const client = {
    url: '/hub',
    nowPlaying: vi.fn(async () => remote),
    setNowPlaying: vi.fn(async (input: NowPlayingInput) => {
      sent.push(input);
    }),
    nowPlayingPosition: vi.fn(async (input: NowPlayingPosition) => {
      positions.push(input);
      return held;
    }),
  } as unknown as HubClient;
  return {
    client,
    sent,
    positions,
    takeOver: () => {
      held = false;
    },
  };
}

const remoteFrom = (
  device: string,
  index: number,
  position: number,
  playing: boolean,
): NowPlaying => ({
  device,
  deviceName: 'iPhone',
  queue: queueRecord(replace(emptyQueue, tracks, index)) as NowPlaying['queue'],
  position,
  playing,
  at: new Date().toISOString(),
  age: 0,
});

let undo: Array<() => void> = [];

beforeEach(() => {
  resetPlayerForTests();
  localStorage.clear();
  const before = sessionStore.get();
  const library = libraryStore.get();
  const hub = hubStore.get();
  sessionStore.set({
    status: 'signedIn',
    session,
    adapter: fakeAdapter().adapter,
    vault: 'encrypted',
    reason: null,
  });
  libraryStore.set({
    ...library,
    ready: true,
    snapshot: { ...library.snapshot, tracks, syncedAt: new Date(0).toISOString() },
  });
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  undo = [
    () => sessionStore.set(before),
    () => libraryStore.set(library),
    () => hubStore.set(hub),
    () => play.mockRestore(),
    () => pause.mockRestore(),
    () => load.mockRestore(),
  ];
});

afterEach(() => {
  stopHandoff();
  resetPlayerForTests();
  for (const u of undo) u();
  toastStore.set(null);
  localStorage.clear();
  vi.useRealTimers();
});

function useHub(remote?: NowPlaying) {
  const hub = fakeHub(remote);
  hubStore.set({ client: hub.client, status: 'ready', userId: session.userId });
  startHandoff();
  return hub;
}

describe('picking up on another device', () => {
  it('names the device from its browser', () => {
    expect(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe('iPhone');
    expect(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('Mac');
    expect(deviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('Windows');
    expect(deviceId()).toBe(deviceId());
  });

  it('a device opened while another plays lines up on its song and second, paused', async () => {
    const hub = useHub(remoteFrom('phone', 2, 50, true));
    restoreQueue(session.userId);
    await flush();
    const player = getPlayer();
    expect(player.snapshot.queue.index).toBe(2);
    expect(player.snapshot.position).toBeGreaterThanOrEqual(50);
    expect(player.snapshot.position).toBeLessThan(52);
    expect(player.snapshot.status).toBe('paused');
    expect(hub.sent).toEqual([]); // lining up is not taking over
  });

  it("another device's newer song wins over this device's own copy, and this one does not play on", async () => {
    saveQueue(session.userId, replace(emptyQueue, tracks, 0), 10);
    saveWasPlaying(session.userId, true);
    useHub(remoteFrom('phone', 1, 30, false));
    restoreQueue(session.userId);
    await flush();
    await flush();
    const player = getPlayer();
    expect(player.snapshot.queue.index).toBe(1);
    expect(player.snapshot.position).toBe(30);
    expect(player.snapshot.status).toBe('paused');
    expect(loadWasPlaying(session.userId)).toBe(false);
  });

  it('when this device was the last to play, a refresh plays on from its own copy', async () => {
    saveQueue(session.userId, replace(emptyQueue, tracks, 1), 20);
    saveWasPlaying(session.userId, true);
    useHub(remoteFrom(deviceId(), 1, 20, true));
    restoreQueue(session.userId);
    await flush();
    await flush();
    await flush();
    expect(getPlayer().snapshot.status).toBe('loading');
    expect(getPlayer().snapshot.position).toBe(20);
  });

  it('pressing Play here takes the session from the other device, at the second it reached', async () => {
    const hub = useHub(remoteFrom('phone', 0, 40, true));
    restoreQueue(session.userId);
    await flush();
    const player = getPlayer();
    await player.play();
    expect(hub.sent).toHaveLength(1);
    expect(hub.sent[0]).toMatchObject({ device: deviceId(), playing: true });
    expect(hub.sent[0]!.position).toBeGreaterThanOrEqual(40);
    expect(hub.sent[0]!.queue.ids).toEqual(tracks.map((t) => t.id));
    // Pausing here then sends the second alone.
    player.pause();
    expect(hub.positions.at(-1)).toMatchObject({ device: deviceId(), playing: false });
  });

  it('when another device takes over, this one pauses, lines up and says where it plays', async () => {
    const hub = useHub(undefined);
    restoreQueue(session.userId);
    await flush();
    const player = getPlayer();
    player.playTracks(tracks, 0);
    await flush();
    expect(player.snapshot.status).toBe('loading');
    onEvent({ type: 'now-playing', state: remoteFrom('phone', 2, 75, true) });
    expect(player.snapshot.status).toBe('paused');
    expect(player.snapshot.queue.index).toBe(2);
    expect(Math.floor(player.snapshot.position)).toBe(75);
    expect(toastStore.get()?.message).toBe('Playing on iPhone now, so it paused here.');
    // Its later seconds keep this paused device lined up.
    onEvent({ type: 'now-playing-position', device: 'phone', position: 90, playing: false });
    expect(player.snapshot.position).toBe(90);
    // And this device's own echo changes nothing.
    onEvent({ type: 'now-playing', state: remoteFrom(deviceId(), 0, 1, true) });
    expect(player.snapshot.queue.index).toBe(2);
    expect(hub.sent.every((s) => s.device === deviceId())).toBe(true);
  });

  it('a queue change here is sent once the edits stop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const hub = useHub(undefined);
    restoreQueue(session.userId);
    await vi.advanceTimersByTimeAsync(0);
    const player = getPlayer();
    player.restore(replace(emptyQueue, tracks, 0), 0);
    player.addToEnd([tracks[1]!]);
    expect(hub.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(hub.sent).toHaveLength(1);
    expect(hub.sent[0]!.queue.ids).toHaveLength(tracks.length + 1);
  });
});
