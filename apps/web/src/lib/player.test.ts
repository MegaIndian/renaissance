import { emptyQueue, replace } from '@renaissance/core';
import type { AudioEvent, AudioPort, Track } from '@renaissance/core';
import { describe, expect, it, vi } from 'vitest';

import { fakeAdapter, session, track, tracks } from '../test/fakes';
import {
  DomAudioPort,
  OutputSwitch,
  forgetQueue,
  getPlayer,
  loadQueue,
  loadVolume,
  loadWasPlaying,
  resetPlayerForTests,
  restoreQueue,
  saveQueue,
  saveWasPlaying,
} from './player';
import { libraryStore } from './library';
import { sessionStore } from './session';
import { toastStore } from './toast';

const lookup = (id: string): Track | undefined => tracks.find((t) => t.id === id);

function fakeElement(): HTMLAudioElement {
  const el = document.createElement('audio');
  Object.defineProperty(el, 'duration', { value: 120, configurable: true });
  Object.defineProperty(el, 'readyState', { value: 4, configurable: true });
  return el;
}

describe('DomAudioPort', () => {
  it('loads into the current slot, preloads into the spare one, and hands over on takeOver', () => {
    const a = fakeElement();
    const b = fakeElement();
    const slots = [a, b];
    const port = new DomAudioPort(() => slots.shift() as HTMLAudioElement);
    const events: AudioEvent[] = [];
    port.on((e) => events.push(e));
    port.load('http://x/Audio/1/universal', 30);
    expect(a.src).toBe('http://x/Audio/1/universal');
    a.dispatchEvent(new Event('loadedmetadata'));
    expect(a.currentTime).toBe(30);
    port.preload('http://x/Audio/2/universal');
    // The next track waits until this one plays, so the two never share the bandwidth at the start.
    expect(b.hasAttribute('src')).toBe(false);
    a.dispatchEvent(new Event('playing'));
    expect(b.src).toBe('http://x/Audio/2/universal');
    expect(port.takeOver('http://x/Audio/9/universal')).toBe(false);
    expect(port.takeOver('http://x/Audio/2/universal')).toBe(true);
    expect(a.hasAttribute('src')).toBe(false);
    b.dispatchEvent(new Event('playing'));
    b.dispatchEvent(new Event('ended'));
    a.dispatchEvent(new Event('playing'));
    expect(events.map((e) => e.type)).toEqual(['playing', 'playing', 'ended']);
    expect(port.duration()).toBe(120);
    port.setVolume(0.4);
    expect(b.volume).toBe(0.4);
    port.seek(10);
    expect(b.currentTime).toBe(10);
    port.preload(null);
    expect(a.hasAttribute('src')).toBe(false);
    port.destroy();
    b.dispatchEvent(new Event('playing'));
    expect(events).toHaveLength(3);
  });

  it('fetches nothing until a stream is loaded or preloaded on purpose (a restored queue starts no transcode)', () => {
    const a = fakeElement();
    const b = fakeElement();
    const slots = [a, b];
    const port = new DomAudioPort(() => slots.shift() as HTMLAudioElement);
    expect(a.preload).toBe('none');
    expect(b.preload).toBe('none');
    port.load('http://x/Audio/1/universal', 0);
    expect(a.preload).toBe('auto');
    expect(b.preload).toBe('none');
    port.preload('http://x/Audio/2/universal');
    expect(b.preload).toBe('none');
    a.dispatchEvent(new Event('playing'));
    expect(b.preload).toBe('auto');
    port.preload(null);
    expect(b.preload).toBe('none');
    expect(b.hasAttribute('src')).toBe(false);
  });

  it('forwards time, pause, waiting and error events from the current element', () => {
    const a = fakeElement();
    const port = new DomAudioPort(() => (a.isConnected ? fakeElement() : a));
    const events: AudioEvent[] = [];
    port.on((e) => events.push(e));
    a.dispatchEvent(new Event('timeupdate'));
    a.dispatchEvent(new Event('pause'));
    a.dispatchEvent(new Event('waiting'));
    a.dispatchEvent(new Event('error'));
    expect(events.map((e) => e.type)).toEqual(['time', 'paused', 'waiting', 'error']);
    expect(port.position()).toBe(0);
  });

  it('refuses to take over a spare whose stream failed, so the next track is loaded fresh (func AB)', () => {
    const a = fakeElement();
    const b = fakeElement();
    const slots = [a, b];
    const port = new DomAudioPort(() => slots.shift() as HTMLAudioElement);
    port.load('http://x/Audio/1/universal');
    port.preload('http://x/Audio/2/universal');
    Object.defineProperty(b, 'error', {
      value: { code: 2, message: 'network' },
      configurable: true,
    });
    expect(port.takeOver('http://x/Audio/2/universal')).toBe(false);
    expect(a.src).toBe('http://x/Audio/1/universal');
  });
});

/** A port that records what it was told and plays its own events on `emit`. */
function recordingPort(at = 0) {
  const listeners = new Set<(event: AudioEvent) => void>();
  const port = {
    load: vi.fn(),
    play: vi.fn(() => Promise.resolve()),
    pause: vi.fn(),
    seek: vi.fn(),
    setVolume: vi.fn(),
    preload: vi.fn(),
    takeOver: vi.fn(() => true),
    position: () => at,
    duration: () => 100,
    on: (l: (event: AudioEvent) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    destroy: vi.fn(),
  } satisfies AudioPort;
  return { port, emit: (e: AudioEvent) => listeners.forEach((l) => l(e)) };
}

describe('the output switch (desktop bit-perfect output, ADR 0035)', () => {
  it('moves the song, its place and the next song to the new port, playing on', () => {
    const dom = recordingPort(37);
    const engine = recordingPort();
    const output = new OutputSwitch(dom.port);
    output.load('http://x/Audio/1/stream', 0);
    output.preload('http://x/Audio/2/stream');
    output.use(engine.port, true, true);
    expect(dom.port.pause).toHaveBeenCalled();
    expect(dom.port.preload).toHaveBeenLastCalledWith(null);
    expect(engine.port.load).toHaveBeenCalledWith('http://x/Audio/1/stream', 37);
    expect(engine.port.play).toHaveBeenCalled();
    expect(engine.port.preload).toHaveBeenLastCalledWith('http://x/Audio/2/stream');
  });

  it('passes on only the events of the port in use', () => {
    const dom = recordingPort();
    const engine = recordingPort();
    const output = new OutputSwitch(dom.port);
    const seen: string[] = [];
    output.on((e) => seen.push(e.type));
    dom.emit({ type: 'playing' });
    output.use(engine.port, false, true);
    dom.emit({ type: 'paused' });
    engine.emit({ type: 'waiting' });
    output.use(dom.port, false, true);
    engine.emit({ type: 'ended' });
    dom.emit({ type: 'ended' });
    expect(seen).toEqual(['playing', 'waiting', 'ended']);
  });

  it('nothing loaded yet: the new port waits for the player', () => {
    const dom = recordingPort();
    const engine = recordingPort();
    const output = new OutputSwitch(dom.port);
    output.use(engine.port, true, true);
    expect(engine.port.load).not.toHaveBeenCalled();
    output.seek(4);
    expect(engine.port.seek).toHaveBeenCalledWith(4);
    expect(output.takeOver('http://x/Audio/3/stream')).toBe(true);
  });
});

describe('the output switch with nothing to carry on', () => {
  it('a queue that ended or was cleared is not loaded on the new port (the device is not taken)', () => {
    const dom = recordingPort(12);
    const engine = recordingPort();
    const output = new OutputSwitch(dom.port);
    output.load('http://x/Audio/1/stream', 0);
    output.use(engine.port, false, false);
    expect(engine.port.load).not.toHaveBeenCalled();
    output.load('http://x/Audio/2/stream', 0);
    expect(engine.port.load).toHaveBeenCalledWith('http://x/Audio/2/stream', 0);
  });
});

describe('volume persistence', () => {
  it('keeps the volume across a restart, ignores a bad saved value and raises a muted one', () => {
    localStorage.removeItem('renaissance.volume');
    resetPlayerForTests();
    const spy = vi.spyOn(Storage.prototype, 'setItem');
    try {
      expect(getPlayer().snapshot.volume).toBe(1);
      getPlayer().setVolume(0.35);
      expect(localStorage.getItem('renaissance.volume')).toBe('0.35');
      resetPlayerForTests(); // the page is opened again
      expect(getPlayer().snapshot.volume).toBe(0.35);
      for (const bad of ['loud', ' ', '1.5', '-0.1']) {
        localStorage.setItem('renaissance.volume', bad);
        expect(loadVolume()).toBeNull();
      }
      // Muted, then reopened: back quiet but audible, since a phone has no slider to raise it.
      localStorage.setItem('renaissance.volume', '0');
      resetPlayerForTests();
      expect(getPlayer().snapshot.volume).toBe(0.05);
      localStorage.setItem('renaissance.volume', '0.01');
      expect(loadVolume()).toBe(0.05);
      // A browser that refuses the write still changes the volume.
      spy.mockImplementation(() => {
        throw new Error('full');
      });
      expect(() => getPlayer().setVolume(0.5)).not.toThrow();
      expect(getPlayer().snapshot.volume).toBe(0.5);
    } finally {
      spy.mockRestore();
      resetPlayerForTests();
      localStorage.removeItem('renaissance.volume');
    }
  });

  it("restoring the volume at start leaves a signed-in user's saved queue alone", () => {
    resetPlayerForTests();
    localStorage.clear();
    sessionStorage.clear();
    const before = sessionStore.get();
    sessionStore.set({
      status: 'signedIn',
      session,
      adapter: fakeAdapter().adapter,
      vault: 'encrypted',
      reason: null,
    });
    try {
      saveQueue(session.userId, replace(emptyQueue, tracks, 2), 40);
      localStorage.setItem('renaissance.volume', '0.4');
      const player = getPlayer(); // the reload: the player is made before the queue is restored
      expect(player.snapshot.volume).toBe(0.4);
      const loaded = loadQueue(session.userId, lookup);
      expect(loaded?.queue.items.map((t) => t.id)).toEqual(tracks.map((t) => t.id));
      expect(loaded?.position).toBe(40);
      // Signed out and in again with the player already made: a volume change before the restore
      // leaves the saved queue alone too.
      sessionStore.set(before);
      sessionStore.set({
        status: 'signedIn',
        session,
        adapter: fakeAdapter().adapter,
        vault: 'encrypted',
        reason: null,
      });
      vi.useFakeTimers();
      player.setVolume(0.6);
      vi.advanceTimersByTime(5_000);
      expect(loadQueue(session.userId, lookup)?.queue.items).toHaveLength(tracks.length);
      expect(loadQueue(session.userId, lookup)?.position).toBe(40);
    } finally {
      vi.useRealTimers();
      resetPlayerForTests();
      sessionStore.set(before);
      localStorage.clear();
      sessionStorage.clear();
    }
  });
});

describe('queue persistence', () => {
  it('round-trips the queue per user and ignores garbage', () => {
    const queue = replace(emptyQueue, tracks, 1);
    expect(saveQueue('u1', queue, 42)).toBe(true);
    expect(loadQueue('u1', lookup)).toEqual({ queue, position: 42 });
    expect(loadQueue('u2', lookup)).toBeNull();
    localStorage.setItem('renaissance.queue.u3', '{bad json');
    expect(loadQueue('u3', lookup)).toBeNull();
    localStorage.setItem('renaissance.queue.u4', JSON.stringify({ queue: { items: [] } }));
    expect(loadQueue('u4', lookup)).toBeNull();
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    expect(saveQueue('u1', queue, 1)).toBe(false);
    spy.mockRestore();
  });

  it('stores ids, not songs: a 20,000-song queue fits in localStorage and comes back from the library (func AA)', () => {
    const many = Array.from({ length: 20_000 }, (_, i) => track(`s${i}`, { title: `Song ${i}` }));
    const byId = new Map(many.map((t) => [t.id, t]));
    const queue = replace(emptyQueue, many, 7);
    expect(saveQueue('u1', queue, 3)).toBe(true);
    const raw = localStorage.getItem('renaissance.queue.u1') ?? '';
    expect(raw).not.toContain('artistName');
    // Well inside a 5 M character quota; the old shape needed about 16 M for this queue.
    expect(raw.length).toBeLessThan(1_500_000);
    const loaded = loadQueue('u1', (id) => byId.get(id));
    expect(loaded?.queue).toEqual(queue);
    expect(loaded?.position).toBe(3);
  });

  it('a song the library no longer holds is dropped on restore and the index follows the current song (func AA)', () => {
    const queue = replace(emptyQueue, tracks, 2);
    saveQueue('u1', queue, 10);
    const without = (gone: string) => (id: string) => (id === gone ? undefined : lookup(id));
    const loaded = loadQueue('u1', without('t2'));
    expect(loaded?.queue.items.map((t) => t.id)).toEqual(['t1', 't3', 't4']);
    expect(loaded?.queue.index).toBe(1);
    expect(loaded?.queue.keys).toEqual([0, 2, 3]);
    expect(loaded?.queue.orderKeys).toEqual([0, 2, 3]);
    expect(loaded?.position).toBe(10);
    // The current song itself is gone: the one after it is current, from the start.
    const next = loadQueue('u1', without('t3'));
    expect(next?.queue.items.map((t) => t.id)).toEqual(['t1', 't2', 't4']);
    expect(next?.queue.index).toBe(2);
    expect(next?.position).toBe(0);
    expect(loadQueue('u1', () => undefined)).toBeNull();
    // A record written before this round, with whole songs in it, is still read.
    localStorage.setItem(
      'renaissance.queue.u1',
      JSON.stringify({ userId: 'u1', queue, position: 4 }),
    );
    expect(loadQueue('u1', () => undefined)).toEqual({ queue, position: 4 });
  });

  it('the five-second tick writes the position under its own key, never the queue; the queue is written on change only (prod AK)', () => {
    vi.useFakeTimers();
    resetPlayerForTests();
    localStorage.clear();
    sessionStorage.clear();
    sessionStore.set({
      status: 'signedIn',
      session,
      adapter: fakeAdapter().adapter,
      vault: 'encrypted',
      reason: null,
    });
    try {
      const many = Array.from({ length: 20_000 }, (_, i) => track(`s${i}`));
      const player = getPlayer();
      player.restore(replace(emptyQueue, many, 7), 3);
      const queueKey = `renaissance.queue.${session.userId}`;
      const positionKey = `renaissance.position.${session.userId}`;
      const written = localStorage.getItem(queueKey);
      expect(written?.length).toBeGreaterThan(300_000);
      expect(localStorage.getItem(positionKey)).toBe('3');
      const spy = vi.spyOn(Storage.prototype, 'setItem');
      // Playback moves on: the queue is the same object, only the position changed.
      player.seek(42);
      player.seek(43);
      expect(spy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(5_000);
      expect(spy.mock.calls.map(([key]) => key)).toEqual([positionKey]);
      expect(localStorage.getItem(positionKey)).toBe('43');
      expect(localStorage.getItem(queueKey)).toBe(written);
      // The restore reads the newer position from its own key.
      const byId = new Map(many.map((t) => [t.id, t]));
      expect(loadQueue(session.userId, (id) => byId.get(id))?.position).toBe(43);
      // A queue change writes the queue again, once.
      spy.mockClear();
      player.next();
      expect(spy.mock.calls.map(([key]) => key)).toEqual([queueKey, positionKey]);
      spy.mockRestore();
    } finally {
      vi.useRealTimers();
      resetPlayerForTests();
      localStorage.clear();
      sessionStorage.clear();
    }
  });

  it("a sign-out ends the position tick, so the signed-out user's key is not written back (prod AL)", () => {
    vi.useFakeTimers();
    resetPlayerForTests();
    localStorage.clear();
    sessionStorage.clear();
    const signedIn = {
      status: 'signedIn' as const,
      session,
      adapter: fakeAdapter().adapter,
      vault: 'encrypted' as const,
      reason: null,
    };
    sessionStore.set(signedIn);
    try {
      const player = getPlayer();
      player.restore(replace(emptyQueue, tracks, 0), 0);
      player.seek(12); // arms the five-second tick
      sessionStore.set({
        status: 'signedOut',
        session: null,
        adapter: null,
        vault: null,
        reason: null,
      });
      player.clear();
      forgetQueue(session.userId);
      expect(localStorage.getItem(`renaissance.queue.${session.userId}`)).toBeNull();
      vi.advanceTimersByTime(5_000);
      expect(localStorage.getItem(`renaissance.queue.${session.userId}`)).toBeNull();
      expect(localStorage.getItem(`renaissance.position.${session.userId}`)).toBeNull();
      // The next user's tick names the next user, not the one who armed it.
      sessionStore.set({ ...signedIn, session: { ...session, userId: 'u2' } });
      player.restore(replace(emptyQueue, tracks, 1), 0);
      player.seek(7);
      sessionStore.set({ ...signedIn, session: { ...session, userId: 'u3' } });
      player.seek(9);
      vi.advanceTimersByTime(5_000);
      expect(localStorage.getItem('renaissance.position.u2')).toBe('0');
      expect(localStorage.getItem('renaissance.position.u3')).toBe('9');
    } finally {
      vi.useRealTimers();
      resetPlayerForTests();
      localStorage.clear();
      sessionStorage.clear();
    }
  });

  it('a save that fails is said once, in a toast, and the queue lasts the session (func AA)', () => {
    resetPlayerForTests();
    sessionStore.set({
      status: 'signedIn',
      session,
      adapter: fakeAdapter().adapter,
      vault: 'encrypted',
      reason: null,
    });
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    try {
      const player = getPlayer();
      player.restore(replace(emptyQueue, tracks, 0), 0);
      expect(toastStore.get()?.message).toBe(
        'The queue could not be saved in this browser. It lasts until this tab closes.',
      );
      toastStore.set(null);
      player.next();
      expect(player.snapshot.queue.index).toBe(1);
      expect(toastStore.get()).toBeNull();
    } finally {
      spy.mockRestore();
      resetPlayerForTests();
    }
  });
});

/** The browser's refusal to make sound before a tap (Chrome's wording). */
const notAllowed = () =>
  Object.assign(
    new Error("play() failed because the user didn't interact with the document first."),
    { name: 'NotAllowedError' },
  );

describe('carrying on after a refresh', () => {
  function signIn(): () => void {
    const before = sessionStore.get();
    const library = libraryStore.get();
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
    return () => {
      sessionStore.set(before);
      libraryStore.set(library);
    };
  }

  function stubMedia(probeAllowed: boolean) {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    if (!probeAllowed) play.mockRejectedValueOnce(notAllowed());
    play.mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    return {
      play,
      restore: () => {
        play.mockRestore();
        pause.mockRestore();
        load.mockRestore();
      },
    };
  }

  // The resume code is its own chunk: let it load, then let the probe answer.
  const flush = async () => {
    await import('./resume');
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  it('a song that was playing plays on from the saved position when the browser allows sound', async () => {
    resetPlayerForTests();
    localStorage.clear();
    sessionStorage.clear();
    const signOut = signIn();
    const media = stubMedia(true);
    try {
      saveQueue(session.userId, replace(emptyQueue, tracks, 1), 40);
      saveWasPlaying(session.userId, true);
      restoreQueue(session.userId);
      await flush();
      const player = getPlayer();
      expect(player.snapshot.status).toBe('loading');
      expect(player.snapshot.queue.index).toBe(1);
      expect(player.snapshot.position).toBe(40);
      expect(loadWasPlaying(session.userId)).toBe(true);
    } finally {
      media.restore();
      resetPlayerForTests();
      signOut();
      localStorage.clear();
      sessionStorage.clear();
    }
  });

  it('a song that was paused comes back paused at its position', async () => {
    resetPlayerForTests();
    localStorage.clear();
    sessionStorage.clear();
    const signOut = signIn();
    const media = stubMedia(true);
    try {
      saveQueue(session.userId, replace(emptyQueue, tracks, 0), 12);
      saveWasPlaying(session.userId, false);
      restoreQueue(session.userId);
      await flush();
      const player = getPlayer();
      expect(player.snapshot.status).toBe('paused');
      expect(player.snapshot.position).toBe(12);
      expect(media.play).not.toHaveBeenCalled();
    } finally {
      media.restore();
      resetPlayerForTests();
      signOut();
      localStorage.clear();
      sessionStorage.clear();
    }
  });

  it('when the browser wants a tap first, the first tap anywhere plays on, and the wait keeps "was playing"', async () => {
    resetPlayerForTests();
    localStorage.clear();
    sessionStorage.clear();
    const signOut = signIn();
    const media = stubMedia(false);
    try {
      saveQueue(session.userId, replace(emptyQueue, tracks, 0), 30);
      saveWasPlaying(session.userId, true);
      restoreQueue(session.userId);
      await flush();
      const player = getPlayer();
      expect(player.snapshot.status).toBe('paused');
      // A refresh before the tap still carries on.
      expect(loadWasPlaying(session.userId)).toBe(true);
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(player.snapshot.status).toBe('loading');
      expect(player.snapshot.position).toBe(30);
    } finally {
      media.restore();
      resetPlayerForTests();
      signOut();
      localStorage.clear();
      sessionStorage.clear();
    }
  });

  it('a scroll does not count as the tap, a refused try waits for the next tap, and a tap on a control ends the wait', async () => {
    resetPlayerForTests();
    localStorage.clear();
    sessionStorage.clear();
    const signOut = signIn();
    const media = stubMedia(false);
    const touch = (type: string, y: number) => {
      const event = new Event(type, { bubbles: true });
      const point = [{ clientX: 0, clientY: y }];
      Object.defineProperty(event, type === 'touchstart' ? 'touches' : 'changedTouches', {
        value: point,
      });
      document.body.dispatchEvent(event);
    };
    try {
      saveQueue(session.userId, replace(emptyQueue, tracks, 0), 30);
      saveWasPlaying(session.userId, true);
      restoreQueue(session.userId);
      await flush();
      const player = getPlayer();
      expect(player.snapshot.status).toBe('paused');
      // A scroll: the touch moved.
      touch('touchstart', 0);
      touch('touchend', 80);
      expect(player.snapshot.status).toBe('paused');
      // A tap the browser still refuses: the song waits again for the next tap.
      media.play.mockRejectedValueOnce(notAllowed());
      touch('touchstart', 0);
      touch('touchend', 2);
      await flush();
      expect(player.snapshot.status).toBe('error');
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(player.snapshot.status).toBe('loading');
      expect(player.snapshot.position).toBe(30);
    } finally {
      media.restore();
      resetPlayerForTests();
      signOut();
      localStorage.clear();
      sessionStorage.clear();
    }
  });

  it('a song that will not play for another reason is not tried again on every tap', async () => {
    resetPlayerForTests();
    localStorage.clear();
    sessionStorage.clear();
    const signOut = signIn();
    const media = stubMedia(false);
    try {
      saveQueue(session.userId, replace(emptyQueue, tracks, 0), 30);
      saveWasPlaying(session.userId, true);
      restoreQueue(session.userId);
      await flush();
      const player = getPlayer();
      media.play.mockRejectedValueOnce(new Error('network'));
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flush();
      expect(player.snapshot.status).toBe('error');
      const tries = media.play.mock.calls.length;
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flush();
      expect(media.play.mock.calls.length).toBe(tries);
    } finally {
      media.restore();
      resetPlayerForTests();
      signOut();
      localStorage.clear();
      sessionStorage.clear();
    }
  });

  it('a first tap on a control (a sample, a link) ends the wait instead of starting the old song', async () => {
    resetPlayerForTests();
    localStorage.clear();
    sessionStorage.clear();
    const signOut = signIn();
    const media = stubMedia(false);
    const button = document.createElement('button');
    document.body.append(button);
    try {
      saveQueue(session.userId, replace(emptyQueue, tracks, 0), 30);
      saveWasPlaying(session.userId, true);
      restoreQueue(session.userId);
      await flush();
      const player = getPlayer();
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(player.snapshot.status).toBe('paused');
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(player.snapshot.status).toBe('paused');
    } finally {
      button.remove();
      media.restore();
      resetPlayerForTests();
      signOut();
      localStorage.clear();
      sessionStorage.clear();
    }
  });

  it('"was playing" lasts for the browser tab only, so a later visit comes back paused', () => {
    localStorage.clear();
    sessionStorage.clear();
    saveWasPlaying(session.userId, true);
    expect(loadWasPlaying(session.userId)).toBe(true);
    sessionStorage.clear();
    expect(loadWasPlaying(session.userId)).toBe(false);
  });

  it('pausing and playing are kept, and leaving the page keeps the exact position, not a pause', async () => {
    resetPlayerForTests();
    localStorage.clear();
    sessionStorage.clear();
    const signOut = signIn();
    const media = stubMedia(true);
    try {
      saveQueue(session.userId, replace(emptyQueue, tracks, 0), 0);
      restoreQueue(session.userId);
      await flush();
      const player = getPlayer();
      await player.play();
      expect(loadWasPlaying(session.userId)).toBe(true);
      player.pause();
      expect(loadWasPlaying(session.userId)).toBe(false);
      await player.play();
      expect(loadWasPlaying(session.userId)).toBe(true);
      player.seek(73.6);
      window.dispatchEvent(new Event('pagehide'));
      player.pause(); // the browser stopping the audio as the page goes
      expect(loadWasPlaying(session.userId)).toBe(true);
      expect(localStorage.getItem(`renaissance.position.${session.userId}`)).toBe('73');
    } finally {
      media.restore();
      resetPlayerForTests();
      signOut();
      localStorage.clear();
      sessionStorage.clear();
    }
  });
});
