/**
 * Crossfade on the phone (F32, ADR 0021): an `AudioPort` around the RNTP one. Core's Player does
 * not know about it; it sees a song end a few seconds early and the next one take over as usual.
 *
 * When a song is about to end by itself and `transitionBetween` says crossfade:
 * 1. a few seconds before the fade, the tail player (a second AVPlayer, `RenaissanceCrossfade`)
 *    buffers the same stream at the second the fade starts;
 * 2. at that second the tail starts where RNTP is and fades out by itself, RNTP is muted and the
 *    song is reported as ended, so core moves RNTP onto the next song;
 * 3. the next song fades in on RNTP over the same length (equal power, so the sum holds steady).
 * Without the tail player (Android, a converted stream, or a tail that was not ready in time) the
 * song fades out on RNTP and the next one fades in, with no overlap.
 *
 * A skip by hand never crossfades: with crossfade on, the song dips out over 150 ms, the calls
 * that move RNTP wait for that dip, and the new song comes back in over 150 ms. Pause, seek and a
 * new queue stop a crossfade where it is. The fade multiplies the volume handed down from above
 * (the app volume, scaled by leveling when it is on), so the two never fight.
 */
import { SKIP_FADE_MS, transitionBetween } from '@renaissance/core';
import type { AudioEvent, AudioPort, CrossfadeSettings, Track } from '@renaissance/core';

/** The second player that plays the outgoing song's last seconds (`modules/renaissance-crossfade`). */
export interface TailPlayer {
  prepare(url: string, position: number): Promise<boolean>;
  start(position: number, volume: number, seconds: number): Promise<boolean>;
  stop(): void;
}

export interface CrossfadeDeps {
  lookup: (url: string) => Track | undefined;
  settings: () => CrossfadeSettings;
  /** Null where there is no second player: songs fade out and in without overlap. */
  tail: TailPlayer | null;
  /** Whether the tail player can open this stream too (a second request for the same file). */
  overlaps?: (url: string) => boolean;
  now?: () => number;
}

/** How long before the fade the tail starts buffering. */
const PREPARE_AHEAD_S = 6;
/** Volume steps per second of a ramp on RNTP. */
const RAMP_STEP_MS = 50;

type Phase =
  | { kind: 'idle' }
  /** The tail is buffering, or the fade's timer is set. */
  | { kind: 'armed'; url: string; seconds: number }
  /** Ended was reported to core; the next song fades in over `fadeIn` once core moves onto it. */
  | { kind: 'handing'; fadeIn: number }
  /** No second player: the song is fading out on RNTP until it ends by itself. */
  | { kind: 'fadingOut'; seconds: number };

interface Ramp {
  timer: ReturnType<typeof setInterval>;
  done: () => void;
}

/** Equal-power shapes: down follows a cosine, up a sine. */
function shaped(from: number, to: number, progress: number): number {
  const p = Math.min(1, Math.max(0, progress));
  if (p === 1) return to;
  const curve = to < from ? 1 - Math.cos((p * Math.PI) / 2) : Math.sin((p * Math.PI) / 2);
  return from + (to - from) * curve;
}

export function staticStream(url: string): boolean {
  return /[?&]static=true(&|$)/.test(url);
}

export class CrossfadeAudioPort implements AudioPort {
  private listeners = new Set<(event: AudioEvent) => void>();
  private unsubscribe: () => void;
  private base = 1;
  private gain = 1;
  private ramp: Ramp | null = null;
  private phase: Phase = { kind: 'idle' };
  private currentUrl: string | null = null;
  private nextUrl: string | null = null;
  private playing = false;
  private lastTime = { position: 0, duration: 0, at: 0 };
  private tailReady: string | null = null;
  private fadeTimer: ReturnType<typeof setTimeout> | null = null;
  /** RNTP ended the song by itself (gapless): core's move onto the next one is not a skip. */
  private endedAlone = false;
  /** Calls held back while a skip dips the song out; null when none is running. */
  private held: (() => void)[] | null = null;
  private readonly now: () => number;
  private readonly overlaps: (url: string) => boolean;

  constructor(
    private readonly inner: AudioPort,
    private readonly deps: CrossfadeDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.overlaps = deps.overlaps ?? (() => true);
    this.unsubscribe = inner.on((event) => this.onInner(event));
  }

  private emit(event: AudioEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private onInner(event: AudioEvent): void {
    switch (event.type) {
      case 'time':
        // The outgoing song's last ticks after a hand-over, or during a skip's dip, are not news.
        if (this.phase.kind === 'handing' || this.held) return;
        this.lastTime = { position: event.position, duration: event.duration, at: this.now() };
        this.emit(event);
        this.consider();
        return;
      case 'ended':
        if (this.phase.kind === 'handing') return;
        if (this.phase.kind === 'fadingOut') {
          // Without overlap the next song comes in over half the fade, so the dip stays short.
          this.phase = { kind: 'handing', fadeIn: this.phase.seconds / 2 };
        } else {
          this.cancel();
          this.restore();
          this.endedAlone = true;
        }
        this.emit(event);
        return;
      case 'playing':
        this.playing = true;
        this.emit(event);
        return;
      case 'paused':
        this.playing = false;
        // RNTP passes through Ready while it moves onto the next song, so only a fade not yet
        // started is dropped here; a pause by hand stops a running one in `pause()`.
        if (this.phase.kind === 'armed') this.disarm();
        this.emit(event);
        return;
      case 'waiting':
        // A stall before the fade would leave the timer ahead of the music: set it again later.
        if (this.phase.kind === 'armed') this.disarm();
        this.emit(event);
        return;
      case 'error':
        this.cancel();
        this.restore();
        this.emit(event);
        return;
    }
  }

  /** On each tick: buffer the tail ahead of the fade, and set the fade's timer once it is close. */
  private consider(): void {
    const current = this.currentUrl;
    const next = this.nextUrl;
    if (!this.playing || !current || !next || this.held) return;
    if (this.phase.kind !== 'idle' && this.phase.kind !== 'armed') return;
    const track = this.deps.lookup(current);
    const duration = this.lastTime.duration > 0 ? this.lastTime.duration : (track?.duration ?? 0);
    if (!track || duration <= 0) return;
    const plan = transitionBetween(
      { ...track, duration },
      this.deps.lookup(next),
      this.deps.settings(),
    );
    if (plan.kind !== 'crossfade') {
      if (this.phase.kind === 'armed') this.disarm();
      return;
    }
    const fadeAt = duration - plan.seconds;
    const position = this.lastTime.position;
    if (position >= fadeAt) return;
    if (this.phase.kind === 'idle') {
      if (position < fadeAt - PREPARE_AHEAD_S) return;
      this.phase = { kind: 'armed', url: current, seconds: plan.seconds };
      this.tailReady = null;
      if (this.deps.tail && this.overlaps(current)) {
        this.deps.tail
          .prepare(current, fadeAt)
          .then((ok) => {
            if (ok && this.phase.kind === 'armed' && this.phase.url === current) {
              this.tailReady = current;
            }
          })
          .catch(() => undefined);
      }
    }
    if (!this.fadeTimer && position >= fadeAt - 1.5) {
      const seconds = plan.seconds;
      this.fadeTimer = setTimeout(
        () => {
          this.fadeTimer = null;
          void this.fade(current, seconds);
        },
        Math.max(0, (fadeAt - position) * 1000),
      );
    }
  }

  private async fade(url: string, seconds: number): Promise<void> {
    if (this.phase.kind !== 'armed' || this.phase.url !== url || this.currentUrl !== url) return;
    if (!this.playing) return;
    const position = this.lastTime.position + (this.now() - this.lastTime.at) / 1000;
    if (this.deps.tail && this.tailReady === url) {
      const started = await this.deps.tail
        .start(position, this.base * this.gain, seconds)
        .catch(() => false);
      if (this.phase.kind !== 'armed' || this.currentUrl !== url) {
        if (started) this.deps.tail.stop();
        return;
      }
      if (started) {
        this.phase = { kind: 'handing', fadeIn: seconds };
        this.stopRamp();
        this.setGain(0);
        this.emit({ type: 'ended' });
        return;
      }
    }
    // No overlap: fade out on RNTP; its own end reports `ended`, and the next song fades in.
    this.deps.tail?.stop();
    this.tailReady = null;
    this.phase = { kind: 'fadingOut', seconds };
    this.rampTo(0, seconds * 1000);
  }

  /**
   * Stop a crossfade where it is: the tail goes quiet and any ramp stops. RNTP stays at the gain it
   * reached; the caller brings it back (at once while paused, over a short ramp while playing).
   */
  private cancel(): void {
    if (this.fadeTimer) clearTimeout(this.fadeTimer);
    this.fadeTimer = null;
    if (this.phase.kind !== 'idle' || this.tailReady) this.deps.tail?.stop();
    this.tailReady = null;
    this.phase = { kind: 'idle' };
    this.stopRamp();
  }

  /** Drop a fade that has not started; a fade-in still running from the last one carries on. */
  private disarm(): void {
    if (this.fadeTimer) clearTimeout(this.fadeTimer);
    this.fadeTimer = null;
    this.deps.tail?.stop();
    this.tailReady = null;
    this.phase = { kind: 'idle' };
  }

  /** Back to full volume: over the skip's short ramp while music plays, at once otherwise. */
  private restore(): void {
    if (this.gain === 1) return;
    if (this.playing) this.rampTo(1, SKIP_FADE_MS);
    else this.setGain(1);
  }

  private setGain(gain: number): void {
    this.gain = gain;
    this.inner.setVolume(this.base * gain);
  }

  private stopRamp(): void {
    if (!this.ramp) return;
    clearInterval(this.ramp.timer);
    this.ramp = null;
  }

  private rampTo(target: number, ms: number, done: () => void = () => undefined): void {
    this.stopRamp();
    const from = this.gain;
    const started = this.now();
    const ramp: Ramp = {
      done,
      timer: setInterval(() => {
        const progress = ms > 0 ? (this.now() - started) / ms : 1;
        this.setGain(shaped(from, target, progress));
        if (progress >= 1 && this.ramp === ramp) {
          this.stopRamp();
          ramp.done();
        }
      }, RAMP_STEP_MS),
    };
    this.ramp = ramp;
  }

  /** Core moved onto another song: fade it in after a crossfade, or dip around a skip by hand. */
  private change(move: () => void, url: string): void {
    if (this.held) {
      this.held.push(() => this.change(move, url));
      return;
    }
    if (this.phase.kind === 'handing') {
      const fadeIn = this.phase.fadeIn;
      this.phase = { kind: 'idle' };
      this.currentUrl = url;
      move();
      this.setGain(0);
      this.rampTo(1, fadeIn * 1000);
      return;
    }
    this.cancel();
    this.currentUrl = url;
    const gapless = this.endedAlone;
    this.endedAlone = false;
    if (gapless || !this.playing || this.deps.settings().crossfadeSeconds <= 0) {
      move();
      this.restore();
      return;
    }
    // The dip starts from wherever a fade left the song, never from a jump back to full.
    const after = () => {
      move();
      const held = this.held ?? [];
      this.held = null;
      for (const call of held) call();
      this.rampTo(1, SKIP_FADE_MS);
    };
    this.held = [];
    if (this.gain === 0) after();
    else this.rampTo(0, SKIP_FADE_MS * this.gain, after);
  }

  /** Run now, or after the skip's dip when one is running. */
  private later(call: () => void): void {
    if (this.held) this.held.push(call);
    else call();
  }

  load(url: string, position?: number): void {
    this.change(() => this.inner.load(url, position), url);
  }

  takeOver(url: string): boolean {
    // The inner port takes over exactly when this url is the one preloaded behind a current song.
    if (!this.currentUrl || this.nextUrl !== url) return false;
    this.nextUrl = null;
    this.change(() => {
      if (!this.inner.takeOver(url)) this.inner.load(url);
    }, url);
    return true;
  }

  play(): Promise<void> {
    if (!this.held) return this.inner.play();
    return new Promise((resolve, reject) => {
      this.later(() => {
        this.inner.play().then(resolve, reject);
      });
    });
  }

  pause(): void {
    this.later(() => {
      this.playing = false;
      this.inner.pause();
      this.cancel();
      this.restore();
    });
  }

  seek(seconds: number): void {
    this.later(() => {
      this.cancel();
      this.inner.seek(seconds);
      this.restore();
    });
  }

  setVolume(volume: number): void {
    this.base = volume;
    this.inner.setVolume(this.base * this.gain);
  }

  preload(url: string | null): void {
    if (url !== this.nextUrl && this.phase.kind === 'armed') this.disarm();
    this.nextUrl = url;
    this.later(() => this.inner.preload(url));
  }

  position(): number {
    return this.inner.position();
  }

  duration(): number {
    return this.inner.duration();
  }

  on(listener: (event: AudioEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  destroy(): void {
    if (this.fadeTimer) clearTimeout(this.fadeTimer);
    this.fadeTimer = null;
    this.stopRamp();
    this.deps.tail?.stop();
    this.held = null;
    this.unsubscribe();
    this.listeners.clear();
    this.inner.destroy();
  }
}
