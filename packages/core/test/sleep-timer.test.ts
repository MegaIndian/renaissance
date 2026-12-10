import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initialPlayerSnapshot, Player } from '../src/playback';
import type { AudioPort, PlayerSnapshot } from '../src/playback';
import { replace } from '../src/queue';
import type { RepeatMode } from '../src/queue';
import type { ServerAdapter } from '../src/server-adapter';
import {
  albumEndIndex,
  fadeGain,
  formatCountdown,
  parseSleepMinutes,
  SLEEP_FADE_MS,
  SleepTimer,
} from '../src/sleep-timer';
import type { SleepTarget } from '../src/sleep-timer';
import { createStore } from '../src/store';
import { session, track } from './fixtures';

const songs = [
  track('a1', { albumId: 'A', duration: 100 }),
  track('a2', { albumId: 'A', duration: 60 }),
  track('a3', { albumId: 'A', duration: 30 }),
  track('b1', { albumId: 'B', duration: 200 }),
  track('x1', { duration: 50 }),
];

/** A player stand-in: a snapshot store the test moves by hand, with every pause and gain recorded. */
class FakeTarget implements SleepTarget {
  readonly store = createStore<PlayerSnapshot>(initialPlayerSnapshot);
  gains: number[] = [];
  pauses = 0;

  constructor(index = 0, repeat: RepeatMode = 'off') {
    const queue = { ...replace(initialPlayerSnapshot.queue, songs, index), repeat };
    this.store.set({
      ...initialPlayerSnapshot,
      queue,
      status: 'playing',
      duration: songs[index]?.duration ?? 0,
    });
  }
  get snapshot() {
    return this.store.get();
  }
  get gain() {
    return this.gains.at(-1) ?? 1;
  }
  subscribe(listener: (s: PlayerSnapshot) => void) {
    return this.store.subscribe(listener);
  }
  pause() {
    this.pauses += 1;
    this.patch({ status: 'paused' });
  }
  setGain(gain: number) {
    this.gains.push(gain);
  }
  patch(partial: Partial<PlayerSnapshot>) {
    this.store.set((s) => ({ ...s, ...partial }));
  }
  /** Play `seconds` of music: the clock and the reported position move together. */
  play(seconds: number) {
    for (let i = 0; i < seconds * 4; i += 1) {
      vi.advanceTimersByTime(250);
      this.patch({ position: this.snapshot.position + 0.25 });
    }
  }
  /** The song ends and the next one starts, as `Player.onEnded` does. */
  advance() {
    const { queue } = this.snapshot;
    const index = queue.index + 1;
    if (index >= queue.items.length) {
      this.patch({ status: 'ended' });
      return;
    }
    this.patch({
      queue: { ...queue, index },
      position: 0,
      duration: queue.items[index]?.duration ?? 0,
      status: 'playing',
    });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-10T22:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('helpers', () => {
  it('reads whole minutes from 1 to 720 and nothing else', () => {
    expect(parseSleepMinutes(' 20 ')).toBe(20);
    expect(parseSleepMinutes('720')).toBe(720);
    for (const bad of ['', '0', '721', '-5', '2.5', 'ten', '1e2'])
      expect(parseSleepMinutes(bad)).toBeNull();
  });

  it('fades from full to silence across the last five seconds', () => {
    expect(fadeGain(60_000)).toBe(1);
    expect(fadeGain(SLEEP_FADE_MS)).toBe(1);
    expect(fadeGain(2500)).toBe(0.5);
    expect(fadeGain(1000)).toBeCloseTo(0.2);
    expect(fadeGain(0)).toBe(0);
    expect(fadeGain(-200)).toBe(0);
  });

  it('formats a countdown, rounding up', () => {
    expect(formatCountdown(30 * 60_000)).toBe('30:00');
    expect(formatCountdown(61_001)).toBe('1:02');
    expect(formatCountdown(500)).toBe('0:01');
    expect(formatCountdown(0)).toBe('0:00');
    expect(formatCountdown(-5)).toBe('0:00');
    expect(formatCountdown(2 * 3600_000 + 5_000)).toBe('2:00:05');
  });

  it('finds where the album ends along the play order', () => {
    expect(albumEndIndex(songs, 0)).toBe(2);
    expect(albumEndIndex(songs, 2)).toBe(2);
    expect(albumEndIndex(songs, 3)).toBe(3);
    expect(albumEndIndex(songs, 4)).toBe(4);
  });
});

describe('SleepTimer, minutes', () => {
  it('counts down, fades over the last five seconds, then pauses and is off', () => {
    const target = new FakeTarget();
    const fired = vi.fn();
    const timer = new SleepTimer(target, { onFired: fired });
    timer.start({ kind: 'minutes', minutes: 15 });
    expect(timer.state).toEqual({
      mode: { kind: 'minutes', minutes: 15 },
      remainingMs: 15 * 60_000,
      fading: false,
    });
    vi.advanceTimersByTime(60_000);
    expect(timer.state.remainingMs).toBe(14 * 60_000);
    expect(target.gains).toEqual([]);

    vi.advanceTimersByTime(14 * 60_000 - SLEEP_FADE_MS);
    expect(timer.state.fading).toBe(false);
    vi.advanceTimersByTime(2500);
    expect(timer.state.fading).toBe(true);
    expect(target.gain).toBeCloseTo(0.5);
    expect(target.pauses).toBe(0);
    vi.advanceTimersByTime(2400);
    expect(target.gain).toBeLessThan(0.05);
    expect(target.pauses).toBe(0);

    vi.advanceTimersByTime(100);
    expect(target.pauses).toBe(1);
    expect(target.snapshot.status).toBe('paused');
    // The queue and its position are untouched; the volume is back for the next Play.
    expect(target.snapshot.queue.index).toBe(0);
    expect(target.gain).toBe(1);
    expect(timer.state.mode).toBeNull();
    expect(fired).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(60_000);
    expect(target.pauses).toBe(1);
  });

  it('keeps the gain steps falling through the fade', () => {
    const target = new FakeTarget();
    const timer = new SleepTimer(target);
    timer.start({ kind: 'minutes', minutes: 1 });
    vi.advanceTimersByTime(60_000);
    const fade = target.gains.slice(0, -1);
    expect(fade.length).toBeGreaterThan(40);
    for (let i = 1; i < fade.length; i += 1) expect(fade[i]).toBeLessThanOrEqual(fade[i - 1]!);
    expect(target.gains.at(-1)).toBe(1);
  });

  it('cancels at full volume and never pauses', () => {
    const target = new FakeTarget();
    const fired = vi.fn();
    const timer = new SleepTimer(target, { onFired: fired });
    timer.start({ kind: 'minutes', minutes: 1 });
    vi.advanceTimersByTime(57_000);
    expect(target.gain).toBeLessThan(1);
    timer.cancel();
    expect(target.gain).toBe(1);
    expect(timer.state.mode).toBeNull();
    vi.advanceTimersByTime(10 * 60_000);
    expect(target.pauses).toBe(0);
    expect(fired).not.toHaveBeenCalled();
  });

  it('a new choice replaces the running one', () => {
    const target = new FakeTarget();
    const timer = new SleepTimer(target);
    timer.start({ kind: 'minutes', minutes: 1 });
    timer.start({ kind: 'minutes', minutes: 45 });
    vi.advanceTimersByTime(2 * 60_000);
    expect(target.pauses).toBe(0);
    expect(timer.state.remainingMs).toBe(43 * 60_000);
  });

  it('ignores a minutes timer of zero or less', () => {
    const timer = new SleepTimer(new FakeTarget());
    timer.start({ kind: 'minutes', minutes: 0 });
    expect(timer.state.mode).toBeNull();
  });

  it('a pause by hand during the fade stands the timer down at full volume', () => {
    const target = new FakeTarget();
    const timer = new SleepTimer(target);
    timer.start({ kind: 'minutes', minutes: 1 });
    vi.advanceTimersByTime(57_000);
    target.patch({ status: 'paused' });
    expect(timer.state.mode).toBeNull();
    expect(target.gain).toBe(1);
    expect(target.pauses).toBe(0);
  });

  it('time up while a song loads: silent until it plays, then paused (its play() would undo an earlier pause)', () => {
    const target = new FakeTarget();
    const fired = vi.fn();
    const timer = new SleepTimer(target, { onFired: fired });
    timer.start({ kind: 'minutes', minutes: 1 });
    vi.advanceTimersByTime(58_000);
    target.patch({ status: 'loading' });
    vi.advanceTimersByTime(5000);
    expect(target.pauses).toBe(0);
    expect(target.gain).toBe(0);
    expect(timer.state).toMatchObject({ remainingMs: 0, fading: true });
    target.patch({ status: 'playing' });
    expect(target.pauses).toBe(1);
    expect(target.gain).toBe(1);
    expect(fired).toHaveBeenCalledOnce();
  });

  it('a song that fails to load while the timer waits ends it all the same', () => {
    const target = new FakeTarget();
    const timer = new SleepTimer(target);
    timer.start({ kind: 'minutes', minutes: 1 });
    target.patch({ status: 'loading' });
    vi.advanceTimersByTime(60_000);
    target.patch({ status: 'error' });
    expect(timer.state.mode).toBeNull();
    expect(target.gain).toBe(1);
  });

  it('runs out quietly when already paused before the fade', () => {
    const target = new FakeTarget();
    const fired = vi.fn();
    const timer = new SleepTimer(target, { onFired: fired });
    timer.start({ kind: 'minutes', minutes: 1 });
    target.patch({ status: 'paused' });
    vi.advanceTimersByTime(60_000);
    expect(target.gains).toEqual([1]);
    expect(timer.state.mode).toBeNull();
    expect(fired).toHaveBeenCalledOnce();
  });
});

describe('SleepTimer, end of this song', () => {
  it('the next song loading is held silent and paused once it plays', () => {
    const target = new FakeTarget(4);
    const timer = new SleepTimer(target);
    timer.start({ kind: 'song' });
    target.play(49);
    target.patch({
      queue: { ...target.snapshot.queue, index: 0 },
      position: 0,
      status: 'loading',
    });
    expect(target.pauses).toBe(0);
    expect(target.gain).toBe(0);
    target.patch({ status: 'playing' });
    expect(target.pauses).toBe(1);
    expect(timer.state.mode).toBeNull();
  });

  it('counts down with the music, fades the last five seconds and pauses as the next song begins', () => {
    const target = new FakeTarget(1); // a2, 60 s
    const timer = new SleepTimer(target);
    target.patch({ position: 20 });
    timer.start({ kind: 'song' });
    expect(timer.state.remainingMs).toBe(40_000);
    target.play(10);
    expect(timer.state.remainingMs).toBe(30_000);
    // A pause by hand before the fade holds the countdown.
    target.patch({ status: 'paused' });
    vi.advanceTimersByTime(60_000);
    expect(timer.state.remainingMs).toBe(30_000);
    target.patch({ status: 'playing' });
    target.play(27.5);
    expect(timer.state.fading).toBe(true);
    expect(target.gain).toBeCloseTo(0.5, 1);
    target.play(2.5);
    expect(target.pauses).toBe(0);
    target.advance();
    expect(target.pauses).toBe(1);
    expect(target.snapshot.status).toBe('paused');
    expect(target.snapshot.queue.index).toBe(2);
    expect(target.snapshot.position).toBe(0);
    expect(target.gain).toBe(1);
    expect(timer.state.mode).toBeNull();
  });

  it('runs the countdown between position reports', () => {
    const target = new FakeTarget(4); // x1, 50 s
    const timer = new SleepTimer(target);
    timer.start({ kind: 'song' });
    vi.advanceTimersByTime(47_500);
    expect(timer.state.fading).toBe(true);
    expect(target.gain).toBeCloseTo(0.5, 1);
  });

  it('pauses after a short grace when the next song never comes', () => {
    const target = new FakeTarget(4);
    const timer = new SleepTimer(target);
    timer.start({ kind: 'song' });
    target.play(50);
    expect(target.pauses).toBe(0);
    vi.advanceTimersByTime(1500);
    expect(target.pauses).toBe(1);
    expect(timer.state.mode).toBeNull();
  });

  it('is done when the queue runs out', () => {
    const target = new FakeTarget(4);
    const fired = vi.fn();
    const timer = new SleepTimer(target, { onFired: fired });
    timer.start({ kind: 'song' });
    target.advance();
    expect(target.snapshot.status).toBe('paused');
    expect(timer.state.mode).toBeNull();
    expect(fired).toHaveBeenCalledOnce();
  });

  it('repeat one starting the song over counts as its end', () => {
    const target = new FakeTarget(4, 'one');
    const timer = new SleepTimer(target);
    timer.start({ kind: 'song' });
    target.play(48);
    expect(timer.state.fading).toBe(true);
    target.patch({ position: 0 });
    expect(target.pauses).toBe(1);
    expect(target.snapshot.queue.index).toBe(4);
  });
});

describe('SleepTimer, end of this album', () => {
  it('counts the rest of the album and pauses when the next album begins', () => {
    const target = new FakeTarget(0);
    const timer = new SleepTimer(target);
    target.patch({ position: 40 });
    timer.start({ kind: 'album' });
    // 60 s left of a1, then a2 (60 s) and a3 (30 s).
    expect(timer.state.remainingMs).toBe(150_000);
    target.play(60);
    target.advance();
    expect(target.pauses).toBe(0);
    expect(timer.state.remainingMs).toBe(90_000);
    target.play(60);
    target.advance();
    expect(timer.state.fading).toBe(false);
    target.play(27);
    expect(timer.state.fading).toBe(true);
    expect(target.gain).toBeLessThan(1);
    target.play(3);
    target.advance();
    expect(target.pauses).toBe(1);
    expect(target.snapshot.queue.index).toBe(3);
    expect(target.gain).toBe(1);
  });

  it('a song with no album stops after itself', () => {
    const target = new FakeTarget(4);
    const timer = new SleepTimer(target);
    timer.start({ kind: 'album' });
    expect(timer.state.remainingMs).toBe(50_000);
    target.patch({ queue: { ...target.snapshot.queue, index: 0 } });
    expect(target.pauses).toBe(1);
  });

  it('destroy turns it off', () => {
    const target = new FakeTarget(0);
    const timer = new SleepTimer(target);
    timer.start({ kind: 'album' });
    timer.destroy();
    target.advance();
    expect(target.pauses).toBe(0);
    expect(timer.state.mode).toBeNull();
  });
});

describe('Player.setGain', () => {
  it('scales the output under the volume and leaves the saved volume alone', () => {
    const volumes: number[] = [];
    const audio: AudioPort = {
      load: () => undefined,
      play: () => Promise.resolve(),
      pause: () => undefined,
      seek: () => undefined,
      setVolume: (v) => volumes.push(v),
      preload: () => undefined,
      takeOver: () => false,
      position: () => 0,
      duration: () => 0,
      on: () => () => undefined,
      destroy: () => undefined,
    };
    const player = new Player({
      audio,
      adapter: {} as ServerAdapter,
      session: () => session,
      reporter: null,
    });
    player.setVolume(0.8);
    player.setGain(0.5);
    expect(volumes.at(-1)).toBeCloseTo(0.4);
    player.setVolume(0.6);
    expect(volumes.at(-1)).toBeCloseTo(0.3);
    expect(player.snapshot.volume).toBe(0.6);
    player.setGain(1);
    expect(volumes.at(-1)).toBeCloseTo(0.6);
  });
});
