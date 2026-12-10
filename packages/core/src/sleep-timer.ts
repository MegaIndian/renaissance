/**
 * The sleep timer (F28): pauses playback after a number of minutes, at the end of this song or at the
 * end of this album. The last five seconds fade the sound out, then the player pauses (never stops),
 * so the queue and the position stay where they were and Play carries on from there.
 *
 * Every mode is "time left until the pause": minutes count down on the clock; a song or an album
 * counts down with the music, so a pause by hand holds it. The fade follows that same time left,
 * which keeps one rule for all three. Framework-free and driven by `setInterval`, so tests run it on
 * fake timers.
 */
import type { PlayerSnapshot } from './playback';
import type { Store } from './store';
import { createStore } from './store';

export type SleepMode = { kind: 'minutes'; minutes: number } | { kind: 'song' } | { kind: 'album' };

/** The presets offered beside the custom entry. */
export const SLEEP_PRESETS = [15, 30, 45, 60] as const;
/** The custom entry accepts whole minutes in this range. */
export const SLEEP_MAX_MINUTES = 720;
/** The fade before the pause. */
export const SLEEP_FADE_MS = 5000;
/** How often the timer looks at the clock and the player while it runs. */
export const SLEEP_TICK_MS = 100;
/**
 * A song or album whose time ran out but whose next song never started (a duration the server got
 * wrong, a stalled stream) is paused this long after the fade ended.
 */
const SLEEP_GRACE_MS = 1500;

export interface SleepTimerState {
  /** `null` when no timer is set. */
  mode: SleepMode | null;
  /** Time left until the pause, rounded up to whole seconds; 0 when off. */
  remainingMs: number;
  /** In the last five seconds, while the sound fades. */
  fading: boolean;
}

export const sleepTimerOff: SleepTimerState = { mode: null, remainingMs: 0, fading: false };

/** What the timer needs from the player; `Player` has all of it. */
export interface SleepTarget {
  readonly snapshot: PlayerSnapshot;
  subscribe(listener: (snapshot: PlayerSnapshot) => void): () => void;
  pause(): void;
  /** Scales the output under the user's volume without changing it (0 to 1). */
  setGain(gain: number): void;
}

export interface SleepTimerOptions {
  now?: () => number;
  /** Called after the timer paused playback (not after a cancel). */
  onFired?: () => void;
}

/** Whole minutes from a typed entry; `null` when it is not a number from 1 to 720. */
export function parseSleepMinutes(input: string): number | null {
  const trimmed = input.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const minutes = Number(trimmed);
  return minutes >= 1 && minutes <= SLEEP_MAX_MINUTES ? minutes : null;
}

/** The gain for this much time left: full until the last five seconds, then down to silence. */
export function fadeGain(remainingMs: number, fadeMs = SLEEP_FADE_MS): number {
  if (remainingMs >= fadeMs) return 1;
  if (remainingMs <= 0) return 0;
  return remainingMs / fadeMs;
}

/** `m:ss`, or `h:mm:ss` from an hour, for a countdown; rounds up so it never shows 0:00 early. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`;
}

/**
 * The index of the last song of the album playing at `index`, counted along the play order: the run
 * of songs after it from the same album. A song without an album is an album of one.
 */
export function albumEndIndex(items: PlayerSnapshot['queue']['items'], index: number): number {
  const albumId = items[index]?.albumId;
  if (albumId === undefined) return index;
  let end = index;
  while (items[end + 1]?.albumId === albumId) end += 1;
  return end;
}

interface Running {
  mode: SleepMode;
  /** Minutes mode: when the pause lands. */
  endsAt: number;
  /** Song mode: the queue key of the song to stop after. */
  songKey: number | undefined;
  /** Album mode: the album to stop after; `undefined` stops after the song. */
  albumId: string | undefined;
  /** The position last reported and when it arrived, so the music-time countdown runs between reports. */
  position: number;
  positionAt: number;
  /** Song and album modes: when the time left first reached zero. */
  ranOutAt: number | null;
  fading: boolean;
  /**
   * Time is up while a song is loading (the next song after the one the timer covered, or a hand-over
   * between songs): its pending `play()` would undo a pause now, and an interrupted `play()` reads as a
   * failed song. The sound is held at zero and the pause lands once that song reports playing.
   */
  firing: boolean;
  interval: ReturnType<typeof setInterval>;
  unsubscribe: () => void;
}

export class SleepTimer {
  readonly store: Store<SleepTimerState>;
  private readonly target: SleepTarget;
  private readonly now: () => number;
  private readonly onFired: (() => void) | undefined;
  private running: Running | null = null;

  constructor(target: SleepTarget, options: SleepTimerOptions = {}) {
    this.target = target;
    // Read at each call, so a clock swapped in later (fake timers) is the one used.
    this.now = options.now ?? (() => Date.now());
    this.onFired = options.onFired;
    this.store = createStore<SleepTimerState>(sleepTimerOff);
  }

  get state(): SleepTimerState {
    return this.store.get();
  }

  /** Set (or replace) the timer. A minutes timer that is not a positive number is ignored. */
  start(mode: SleepMode): void {
    if (mode.kind === 'minutes' && !(mode.minutes > 0)) return;
    this.stop(false);
    const snapshot = this.target.snapshot;
    const { queue } = snapshot;
    const now = this.now();
    const current = queue.items[queue.index];
    const running: Running = {
      mode,
      endsAt: mode.kind === 'minutes' ? now + mode.minutes * 60_000 : 0,
      songKey: queue.keys[queue.index],
      albumId: mode.kind === 'album' ? current?.albumId : undefined,
      position: snapshot.position,
      positionAt: now,
      ranOutAt: null,
      fading: false,
      firing: false,
      interval: setInterval(() => this.tick(), SLEEP_TICK_MS),
      unsubscribe: () => undefined,
    };
    this.running = running;
    running.unsubscribe = this.target.subscribe((s) => this.onPlayer(s));
    this.tick();
  }

  /** Turn the timer off and put the sound back to full. */
  cancel(): void {
    this.stop(false);
  }

  destroy(): void {
    this.stop(false);
  }

  private stop(fired: boolean): void {
    const running = this.running;
    if (!running) return;
    this.running = null;
    clearInterval(running.interval);
    // Unsubscribed first: the timer's own pause is not taken for the user's.
    running.unsubscribe();
    if (fired) this.target.pause();
    // After the pause, so the restored level is never heard.
    this.target.setGain(1);
    this.store.set(sleepTimerOff);
    if (fired) this.onFired?.();
  }

  /** Time is up: pause now, or once a loading song is playing (see `Running.firing`). */
  private fire(running: Running): void {
    if (this.target.snapshot.status !== 'loading') {
      this.stop(true);
      return;
    }
    running.firing = true;
    this.target.setGain(0);
    this.store.set({ mode: running.mode, remainingMs: 0, fading: true });
  }

  private onPlayer(snapshot: PlayerSnapshot): void {
    const running = this.running;
    if (!running) return;
    if (running.firing) {
      if (snapshot.status !== 'loading') this.stop(true);
      return;
    }
    // Repeat one starts the same song over: in song and album modes that is the end of it.
    if (running.mode.kind !== 'minutes' && running.fading && snapshot.position < 1) {
      this.fire(running);
      return;
    }
    if (snapshot.position !== running.position) {
      running.position = snapshot.position;
      running.positionAt = this.now();
    }
    // A pause by hand during the fade means "not yet": the timer stands down at full volume.
    if (running.fading && snapshot.status === 'paused') {
      this.stop(false);
      return;
    }
    this.tick();
  }

  /** Song and album modes: has playback moved past the last song the timer covers? */
  private passedTheEnd(running: Running, snapshot: PlayerSnapshot): boolean {
    const { queue, status } = snapshot;
    if (status === 'ended' || status === 'idle') return true;
    const key = queue.keys[queue.index];
    if (running.mode.kind === 'song' || running.albumId === undefined)
      return key !== running.songKey;
    return queue.items[queue.index]?.albumId !== running.albumId;
  }

  /** Song and album modes: music time left, read between reports from the clock while playing. */
  private musicLeftMs(running: Running, snapshot: PlayerSnapshot, now: number): number {
    const { queue, status, duration } = snapshot;
    const moving = status === 'playing';
    const position = running.position + (moving ? (now - running.positionAt) / 1000 : 0);
    let left = Math.max(0, (duration || queue.items[queue.index]?.duration || 0) - position);
    if (running.mode.kind === 'album' && running.albumId !== undefined) {
      const end = albumEndIndex(queue.items, queue.index);
      for (let i = queue.index + 1; i <= end; i += 1) left += queue.items[i]?.duration ?? 0;
    }
    return left * 1000;
  }

  private tick(): void {
    const running = this.running;
    if (!running || running.firing) return;
    const snapshot = this.target.snapshot;
    const now = this.now();
    let remainingMs: number;
    if (running.mode.kind === 'minutes') {
      remainingMs = running.endsAt - now;
      if (remainingMs <= 0) {
        this.fire(running);
        return;
      }
    } else {
      // The song ended and the next one started, or the queue ran out: that is the end.
      if (this.passedTheEnd(running, snapshot)) {
        this.fire(running);
        return;
      }
      remainingMs = this.musicLeftMs(running, snapshot, now);
      if (remainingMs <= 0) {
        running.ranOutAt ??= now;
        if (now - running.ranOutAt >= SLEEP_GRACE_MS) {
          this.fire(running);
          return;
        }
      } else running.ranOutAt = null;
    }
    const fading = remainingMs < SLEEP_FADE_MS && snapshot.status === 'playing';
    // Paused by hand before the fade: the volume is left alone until the music moves again.
    if (fading || running.fading) this.target.setGain(fadeGain(remainingMs));
    running.fading = fading;
    const shown = Math.ceil(Math.max(0, remainingMs) / 1000) * 1000;
    const state = this.state;
    if (state.mode !== running.mode || state.remainingMs !== shown || state.fading !== fading) {
      this.store.set({ mode: running.mode, remainingMs: shown, fading });
    }
  }
}
