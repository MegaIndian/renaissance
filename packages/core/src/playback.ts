/**
 * The playback engine (F20 to F27): a small state machine in core that owns the queue, decides direct
 * play or transcode through the policy, asks the adapter for stream URLs, preloads the next track for
 * a gapless hand-over, and reports plays. The audio itself is behind `AudioPort`, a thin adapter per
 * platform (two media elements on web, RNTP on mobile). Everything here is unit-tested with a fake port.
 */
import type { Track } from './models';
import { PlaybackReporter } from './play-reporting';
import type { NetworkClass, PlaybackSettings } from './playback-policy';
import { decidePlayback, defaultPlaybackSettings } from './playback-policy';
import * as Q from './queue';
import type { QueueState, RepeatMode } from './queue';
import type { PlayMethod, ServerAdapter, Session, StreamQuality } from './server-adapter';
import type { Store } from './store';
import { createStore } from './store';

export type AudioEvent =
  | { type: 'time'; position: number; duration: number }
  | { type: 'playing' }
  | { type: 'paused' }
  | { type: 'waiting' }
  | { type: 'ended' }
  | { type: 'error'; message: string };

export interface AudioPort {
  /** Load a source into the current slot, starting from `position` seconds once it can. */
  load(url: string, position?: number): void;
  play(): Promise<void>;
  pause(): void;
  seek(seconds: number): void;
  setVolume(volume: number): void;
  /** Buffer the next source in the spare slot; `null` clears it. */
  preload(url: string | null): void;
  /** Make the preloaded source current (gapless). False when that url was not preloaded. */
  takeOver(url: string): boolean;
  position(): number;
  duration(): number;
  on(listener: (event: AudioEvent) => void): () => void;
  destroy(): void;
}

export type PlayerStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'error';

export interface PlayerSnapshot {
  queue: QueueState;
  status: PlayerStatus;
  /** Seconds into the current track. */
  position: number;
  /** Seconds, 0 until the media reports it. */
  duration: number;
  volume: number;
  method: PlayMethod | null;
  /** The cap the stream was asked for; `original` when none. */
  quality: StreamQuality | null;
  error: string | null;
}

export interface PlayerDeps {
  audio: AudioPort;
  adapter: ServerAdapter;
  session: () => Session | null;
  network?: () => NetworkClass;
  settings?: () => PlaybackSettings;
  random?: () => number;
  /** Replace the default reporter (tests); `null` turns reporting off. */
  reporter?: PlaybackReporter | null;
  onReportError?: (error: unknown) => void;
  /**
   * The URL of this song's downloaded file on the device (F34), or `null` when it has none. A
   * download is played from the device first, whether or not the server can be reached.
   */
  localUrl?: (track: Track) => string | null;
  /**
   * True while the app is offline (Q19): a song without a downloaded file cannot play, so it is
   * passed over in the direction of travel and nothing is asked of the server for it.
   */
  offline?: () => boolean;
}

export interface PlaybackSource {
  url: string;
  method: PlayMethod;
  quality: StreamQuality;
  /** True when the song plays from its downloaded file rather than from the server. */
  local: boolean;
}

/**
 * Where a song plays from: its downloaded file when there is one (direct, original quality, no
 * server needed), otherwise the stream the policy chose. `null` when neither is possible (signed out
 * and not downloaded).
 */
export function chooseSource(
  local: string | null | undefined,
  stream: () => { url: string; method: PlayMethod; quality: StreamQuality } | null,
): PlaybackSource | null {
  if (local) return { url: local, method: 'direct', quality: 'original', local: true };
  const remote = stream();
  return remote ? { ...remote, local: false } : null;
}

export const initialPlayerSnapshot: PlayerSnapshot = {
  queue: Q.emptyQueue,
  status: 'idle',
  position: 0,
  duration: 0,
  volume: 1,
  method: null,
  quality: null,
  error: null,
};

export class Player {
  readonly store: Store<PlayerSnapshot>;
  private readonly deps: PlayerDeps;
  private readonly reporter: PlaybackReporter | null;
  private readonly stopListening: () => void;
  private preloaded: { key: number; url: string; playSessionId: string | undefined } | null = null;
  /** The queue key whose stream is loaded in the current slot. */
  private loadedKey: number | undefined;

  constructor(deps: PlayerDeps) {
    this.deps = deps;
    this.store = createStore<PlayerSnapshot>(initialPlayerSnapshot);
    this.reporter =
      deps.reporter === undefined
        ? new PlaybackReporter({
            send: (report) => {
              const session = deps.session();
              return session ? deps.adapter.reportPlayback(session, report) : Promise.resolve();
            },
            ...(deps.onReportError ? { onError: deps.onReportError } : {}),
          })
        : deps.reporter;
    this.stopListening = deps.audio.on((event) => this.onAudio(event));
  }

  get snapshot(): PlayerSnapshot {
    return this.store.get();
  }

  subscribe(listener: (snapshot: PlayerSnapshot) => void): () => void {
    return this.store.subscribe(listener);
  }

  destroy(): void {
    this.stopListening();
    this.reporter?.stopped(this.snapshot.position);
    this.deps.audio.destroy();
  }

  private patch(partial: Partial<PlayerSnapshot>): void {
    this.store.set((s) => ({ ...s, ...partial }));
  }

  private get queue(): QueueState {
    return this.snapshot.queue;
  }

  private decide(track: Track) {
    const network = this.deps.network?.() ?? 'wifi';
    const settings = this.deps.settings?.() ?? defaultPlaybackSettings;
    return decidePlayback(track, network, settings);
  }

  /** Can this song play now: always online, and offline only from its downloaded file. */
  private playable(track: Track): boolean {
    return !this.deps.offline?.() || !!this.deps.localUrl?.(track);
  }

  /**
   * The nearest queue position from `queue` on, moving with `step`, whose song can play now; `null`
   * when there is none (each position is looked at once, so a repeating queue ends too).
   */
  private playableFrom(
    queue: QueueState,
    step: (queue: QueueState) => QueueState,
  ): QueueState | null {
    let at = queue;
    for (let seen = 0; seen <= queue.items.length; seen++) {
      const track = Q.current(at);
      if (!track) return null;
      if (this.playable(track)) return at;
      const moved = step(at);
      if (moved === at) return null;
      at = moved;
    }
    return null;
  }

  private streamFor(track: Track, playSessionId?: string): PlaybackSource | null {
    return chooseSource(this.deps.localUrl?.(track), () => {
      const session = this.deps.session();
      if (!session || this.deps.offline?.()) return null;
      const decision = this.decide(track);
      return {
        url: this.deps.adapter.streamUrl(
          session,
          track,
          decision.quality,
          playSessionId,
          decision.method === 'direct',
        ),
        method: decision.method,
        quality: decision.quality,
      };
    });
  }

  /** How this song will play: a downloaded file is direct, anything else follows the policy. */
  private methodFor(track: Track): { method: PlayMethod; quality: StreamQuality } {
    if (this.deps.localUrl?.(track)) return { method: 'direct', quality: 'original' };
    return this.decide(track);
  }

  /**
   * Start the current queue position from `position` seconds and report it as a play. When the
   * next track was preloaded, its slot takes over and the report carries the id its stream was
   * built with, so the server can match `Stopped` to the transcode it is running.
   */
  private start(queue: QueueState, position = 0): void {
    const track = Q.current(queue);
    const key = queue.keys[queue.index];
    if (!track || key === undefined) {
      this.reporter?.stopped(this.snapshot.position);
      this.loadedKey = undefined;
      this.patch({
        queue,
        status: 'idle',
        position: 0,
        duration: 0,
        method: null,
        quality: null,
        error: null,
      });
      return;
    }
    if (!this.playable(track)) {
      // Offline: on to the next song kept on the device; with none left, the player stops here.
      const found = this.playableFrom(queue, (q) => Q.next(q, { manual: true }));
      if (found) {
        this.start(found, 0);
        return;
      }
      this.deps.audio.pause();
      this.deps.audio.preload(null);
      this.preloaded = null;
      this.reporter?.stopped(this.snapshot.position);
      this.loadedKey = undefined;
      this.patch({
        queue,
        status: 'error',
        error: 'offline',
        position: 0,
        method: null,
        quality: null,
      });
      return;
    }
    const lastPosition = this.snapshot.position;
    const method = this.methodFor(track).method;
    const preloaded = this.preloaded;
    this.preloaded = null;
    const canTakeOver = position === 0 && preloaded?.key === key;
    const playSessionId = this.reporter?.started(
      track,
      method,
      position,
      lastPosition,
      canTakeOver ? preloaded.playSessionId : undefined,
    );
    const stream = this.streamFor(track, playSessionId);
    if (!stream) {
      this.patch({ queue, status: 'error', error: 'signed-out', method: null, quality: null });
      return;
    }
    const tookOver = canTakeOver && this.deps.audio.takeOver(preloaded.url);
    if (!tookOver) this.deps.audio.load(stream.url, position);
    this.loadedKey = key;
    this.patch({
      queue,
      status: 'loading',
      position,
      duration: track.duration,
      method: stream.method,
      quality: stream.quality,
      error: null,
    });
    this.deps.audio.play().catch((error: unknown) => {
      this.patch({ status: 'error', error: error instanceof Error ? error.message : 'play' });
    });
    this.preloadNext(queue);
  }

  /** Buffer what `next()` will land on so the hand-over at the end of this track is gapless (F21). */
  private preloadNext(queue: QueueState): void {
    const moved = Q.next(queue);
    // What the end of this song starts: offline (Q19), the next song kept on the device.
    const advanced =
      moved === queue || queue.repeat === 'one' ? null : this.playableFrom(moved, (q) => Q.next(q));
    const nextTrack = advanced && Q.current(advanced);
    if (!advanced || !nextTrack) {
      this.preloaded = null;
      this.deps.audio.preload(null);
      return;
    }
    const key = advanced.keys[advanced.index];
    if (key === undefined) return;
    if (this.preloaded?.key === key) return;
    const playSessionId = this.reporter?.newId();
    const stream = this.streamFor(nextTrack, playSessionId);
    if (!stream) {
      this.preloaded = null;
      this.deps.audio.preload(null);
      return;
    }
    this.preloaded = { key, url: stream.url, playSessionId };
    this.deps.audio.preload(stream.url);
  }

  private onAudio(event: AudioEvent): void {
    switch (event.type) {
      case 'time': {
        const duration = event.duration || this.snapshot.duration;
        this.patch({ position: event.position, duration });
        this.reporter?.progress(event.position, this.snapshot.status === 'paused');
        return;
      }
      case 'playing':
        this.patch({ status: 'playing', error: null });
        return;
      case 'paused':
        if (this.snapshot.status === 'playing') this.patch({ status: 'paused' });
        return;
      case 'waiting':
        if (this.snapshot.status === 'playing') this.patch({ status: 'loading' });
        return;
      case 'ended':
        this.onEnded();
        return;
      case 'error':
        // The spare slot buffered beside this failure (a refused stream, an outage) is not trusted:
        // the next start loads its track fresh instead of adopting a broken element.
        this.preloaded = null;
        this.deps.audio.preload(null);
        this.patch({ status: 'error', error: event.message });
        return;
    }
  }

  private onEnded(): void {
    const queue = this.queue;
    if (queue.repeat === 'one') {
      this.start(queue, 0);
      return;
    }
    const advanced = Q.next(queue);
    // Offline (Q19) a queued song that is not on the device is passed over; with none kept after
    // this one, the queue ends here instead of on a song that cannot play.
    const found = advanced === queue ? null : this.playableFrom(advanced, (q) => Q.next(q));
    if (!found) {
      this.reporter?.stopped(this.snapshot.duration || this.snapshot.position);
      this.loadedKey = undefined;
      this.patch({ status: 'ended', position: this.snapshot.duration });
      return;
    }
    this.start(found, 0);
  }

  /** Replace the queue with these tracks and play from `startAt`. */
  playTracks(tracks: Track[], startAt = 0): void {
    this.start(Q.replace(this.queue, tracks, startAt, this.deps.random), 0);
  }

  /**
   * Put the queue back after a reload (F22). Nothing is loaded and nothing is reported: the stream
   * is fetched and `started` goes to the server on the first real `play()`, so a reload never counts
   * as a play and never starts a transcode.
   */
  restore(queue: QueueState, position = 0): void {
    const track = Q.current(queue);
    if (!track) {
      this.patch({ queue });
      return;
    }
    this.reporter?.stopped(this.snapshot.position);
    this.loadedKey = undefined;
    this.preloaded = null;
    this.deps.audio.pause();
    this.deps.audio.preload(null);
    const decision = this.methodFor(track);
    this.patch({
      queue,
      status: 'paused',
      position: Math.max(0, position),
      duration: track.duration,
      method: decision.method,
      quality: decision.quality,
      error: null,
    });
  }

  playNext(tracks: Track[]): void {
    const wasEmpty = this.queue.index < 0;
    const queue = Q.playNext(this.queue, tracks);
    if (wasEmpty) this.start(queue, 0);
    else {
      this.patch({ queue });
      this.preloadNext(queue);
    }
  }

  addToEnd(tracks: Track[]): void {
    const wasEmpty = this.queue.index < 0;
    const queue = Q.addToEnd(this.queue, tracks);
    if (wasEmpty) this.start(queue, 0);
    else {
      this.patch({ queue });
      this.preloadNext(queue);
    }
  }

  jumpTo(index: number): void {
    const queue = Q.jumpTo(this.queue, index);
    if (queue !== this.queue) this.start(queue, 0);
    else if (index === this.queue.index) void this.play();
  }

  removeAt(index: number): void {
    const before = this.queue;
    const queue = Q.removeAt(before, index);
    if (queue === before) return;
    if (index === before.index) {
      if (Q.current(queue)) this.start(queue, 0);
      else {
        this.deps.audio.pause();
        this.start(queue, 0);
      }
      return;
    }
    this.patch({ queue });
    this.preloadNext(queue);
  }

  move(from: number, to: number): void {
    const queue = Q.move(this.queue, from, to);
    if (queue === this.queue) return;
    this.patch({ queue });
    this.preloadNext(queue);
  }

  clear(): void {
    this.deps.audio.pause();
    this.deps.audio.preload(null);
    this.preloaded = null;
    this.start(Q.clear(this.queue), 0);
  }

  async play(): Promise<void> {
    const { status, queue } = this.snapshot;
    if (!Q.current(queue)) return;
    if (status === 'ended') {
      this.start(queue, 0);
      return;
    }
    // After a failure the loaded stream is the broken one: load it again, as for an unloaded key.
    if (status === 'error' || this.loadedKey !== queue.keys[queue.index]) {
      this.start(queue, this.snapshot.position);
      return;
    }
    this.patch({ status: 'loading' });
    try {
      await this.deps.audio.play();
      this.reporter?.progress(this.snapshot.position, false, true);
    } catch (error) {
      this.patch({ status: 'error', error: error instanceof Error ? error.message : 'play' });
    }
  }

  pause(): void {
    if (this.snapshot.status !== 'playing' && this.snapshot.status !== 'loading') return;
    this.deps.audio.pause();
    this.patch({ status: 'paused' });
    this.reporter?.progress(this.snapshot.position, true, true);
  }

  toggle(): void {
    if (this.snapshot.status === 'playing' || this.snapshot.status === 'loading') this.pause();
    else void this.play();
  }

  /** The user pressed Next: always moves on, repeat one included. */
  next(): void {
    const moved = Q.next(this.queue, { manual: true });
    // Offline (Q19), on to the next song kept on the device; with none, as at the end of the queue.
    const queue =
      moved === this.queue
        ? moved
        : (this.playableFrom(moved, (q) => Q.next(q, { manual: true })) ?? this.queue);
    if (queue === this.queue) {
      if ((this.queue.repeat === 'off' || moved !== this.queue) && Q.current(this.queue)) {
        this.deps.audio.pause();
        this.reporter?.stopped(this.snapshot.position);
        this.loadedKey = undefined;
        this.patch({ status: 'ended' });
      }
      return;
    }
    this.start(queue, 0);
  }

  /** Previous within the first three seconds goes back a track; later it restarts this one. */
  previous(): void {
    if (this.snapshot.position > 3) {
      this.seek(0);
      return;
    }
    const back = Q.previous(this.queue);
    // Offline, back means the nearest earlier song kept on the device.
    const queue = back === this.queue ? null : this.playableFrom(back, (q) => Q.previous(q));
    if (!queue) this.seek(0);
    else this.start(queue, 0);
  }

  seek(seconds: number): void {
    const duration = this.snapshot.duration;
    const position = Math.max(0, duration ? Math.min(seconds, duration) : seconds);
    this.deps.audio.seek(position);
    this.patch({ position });
    this.reporter?.progress(position, this.snapshot.status === 'paused', true);
  }

  setVolume(volume: number): void {
    const clamped = Math.min(1, Math.max(0, volume));
    this.deps.audio.setVolume(clamped);
    this.patch({ volume: clamped });
  }

  setShuffle(shuffle: boolean, albumAware?: boolean): void {
    const queue = Q.setShuffle(
      this.queue,
      shuffle,
      this.deps.random,
      albumAware === undefined ? {} : { albumAware },
    );
    this.patch({ queue });
    this.preloadNext(queue);
  }

  setRepeat(repeat: RepeatMode): void {
    const queue = Q.setRepeat(this.queue, repeat);
    this.patch({ queue });
    this.preloadNext(queue);
  }

  /** Off, all, one, off. */
  cycleRepeat(): void {
    const order: RepeatMode[] = ['off', 'all', 'one'];
    const next = order[(order.indexOf(this.queue.repeat) + 1) % order.length] ?? 'off';
    this.setRepeat(next);
  }
}
