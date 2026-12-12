/**
 * The phone half of playback (ADR 0003, F21): core's `AudioPort` over react-native-track-player.
 * RNTP keeps its own queue; here it holds at most two items, the current stream and the preloaded
 * next one, and RNTP moves onto the next by itself when this one ends. RNTP's iOS player does not
 * request a queued stream before that moment, so the next song is downloaded into the cache while
 * this one plays (`prefetch.ts`) and RNTP is handed the local file: the switch reads from disk. That move is reported to core as `ended`, and core's `takeOver`
 * then adopts the stream already playing. Every RNTP call is chained, so a fast Next, Next, Pause
 * runs in the order it was pressed. Playback continues in the background (UIBackgroundModes audio).
 */
import type { AudioEvent, AudioPort } from '@renaissance/core';
import TrackPlayer, { Event, State } from 'react-native-track-player';
import type { AddTrack } from 'react-native-track-player';

import { debug } from './log';
import { clearPrefetched, filePrefetcher } from './prefetch';
import type { Fetching, Prefetcher } from './prefetch';

export interface StreamInfo {
  title?: string;
  artist?: string;
  album?: string;
  artwork?: string;
  duration?: number;
}

let setup: Promise<void> | null = null;

/** Set the native player up once per process; a second call (a reload in development) is fine. */
export function setupPlayer(): Promise<void> {
  if (!setup) clearPrefetched();
  setup ??= TrackPlayer.setupPlayer({ autoHandleInterruptions: true })
    .catch((error: unknown) => {
      // "The player has already been initialized" after a JS reload: carry on with it.
      if (!(error instanceof Error && /already been initialized/i.test(error.message))) throw error;
    })
    .then(() => TrackPlayer.updateOptions({ progressUpdateEventInterval: 1, capabilities: [] }));
  return setup;
}

export class RntpAudioPort implements AudioPort {
  private listeners = new Set<(event: AudioEvent) => void>();
  private chain: Promise<unknown> = Promise.resolve();
  private currentUrl: string | null = null;
  private preloadedUrl: string | null = null;
  /** The preloaded stream RNTP moved onto by itself; `takeOver` adopts it. */
  private advancedTo: string | null = null;
  /** Set while this port moves RNTP itself, so that move is not reported as a song ending. */
  private moving = false;
  private lastPosition = 0;
  private lastDuration = 0;
  private subscriptions: { remove(): void }[];
  /** Streams fetched ahead into the cache: stream URL to local file. */
  private local = new Map<string, string>();
  private fetching: { url: string; task: Fetching } | null = null;

  constructor(
    private readonly describe: (url: string) => StreamInfo | undefined = () => undefined,
    private readonly ready: () => Promise<void> = setupPlayer,
    private readonly prefetcher: Prefetcher = filePrefetcher,
  ) {
    this.subscriptions = [
      TrackPlayer.addEventListener(Event.PlaybackProgressUpdated, (e) => {
        if (this.moving) return;
        this.lastPosition = e.position;
        this.lastDuration = e.duration;
        this.emit({ type: 'time', position: e.position, duration: e.duration });
      }),
      TrackPlayer.addEventListener(Event.PlaybackState, (e) => {
        if (this.moving) return;
        if (e.state === State.Playing) this.emit({ type: 'playing' });
        else if (e.state === State.Paused || e.state === State.Ready) this.emit({ type: 'paused' });
        else if (e.state === State.Buffering || e.state === State.Loading) {
          this.emit({ type: 'waiting' });
        }
      }),
      TrackPlayer.addEventListener(Event.PlaybackActiveTrackChanged, (e) => {
        if (this.moving || !e.track || streamOf(e.track) !== this.preloadedUrl) return;
        if (!e.lastTrack || streamOf(e.lastTrack) !== this.currentUrl) return;
        this.advancedTo = this.preloadedUrl;
        this.emit({ type: 'ended' });
      }),
      TrackPlayer.addEventListener(Event.PlaybackQueueEnded, () => {
        // Only the end of the song itself: a late event from a reset or a load is not an ending.
        if (this.moving || !this.currentUrl || !this.nearEnd()) return;
        this.emit({ type: 'ended' });
      }),
      TrackPlayer.addEventListener(Event.PlaybackError, (e) => {
        this.emit({ type: 'error', message: e.message || e.code || 'media' });
      }),
    ];
  }

  /** The song's own length stands in when the stream reports none (a transcode can omit it). */
  private nearEnd(): boolean {
    const duration =
      this.lastDuration > 0
        ? this.lastDuration
        : ((this.currentUrl ? this.describe(this.currentUrl)?.duration : undefined) ?? 0);
    return duration > 0 && this.lastPosition >= duration - 2;
  }

  private emit(event: AudioEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  /** Run RNTP calls one after another; a failure is reported and does not stop the chain. */
  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(async () => {
      await this.ready();
      return task();
    });
    this.chain = next.catch((error: unknown) => debug('rntp call failed', error));
    return next;
  }

  /** Run a task that moves RNTP's queue itself; its events are this port's, not the song's. */
  private move(task: () => Promise<void>): Promise<void> {
    return this.run(async () => {
      this.moving = true;
      try {
        await task();
      } finally {
        this.moving = false;
      }
    });
  }

  private item(url: string): AddTrack {
    const info = this.describe(url) ?? {};
    return { id: url, url: this.local.get(url) ?? url, ...info };
  }

  /** Fetch the preloaded stream ahead; once on disk, swap RNTP's queued item for the file. */
  private fetchAhead(url: string): void {
    if (this.fetching?.url === url || this.local.has(url)) return;
    this.fetching?.task.cancel();
    this.fetching = null;
    let task: Fetching;
    try {
      task = this.prefetcher.fetch(url);
    } catch (error) {
      // No room in the cache, say: the next song streams as before.
      debug('fetching ahead failed; the next song streams', error);
      return;
    }
    this.fetching = { url, task };
    task.done.then(
      (file) => {
        if (this.fetching?.task === task) this.fetching = null;
        // Moved on meanwhile, or RNTP is about to: the streamed item stays.
        if (this.preloadedUrl !== url || !this.currentUrl || this.nearEnd()) {
          this.prefetcher.discard(file);
          return;
        }
        this.local.set(url, file);
        void this.move(async () => {
          if (this.preloadedUrl !== url) return;
          await TrackPlayer.removeUpcomingTracks();
          await TrackPlayer.add(this.item(url));
        });
      },
      (error: unknown) => {
        if (this.fetching?.task === task) this.fetching = null;
        debug('fetching ahead failed; the next song streams', error);
      },
    );
  }

  /**
   * Drop fetched files and downloads for streams that are neither playing nor next. The files are
   * deleted on the call chain, after the RNTP calls queued before them have moved off those files.
   */
  private prune(): void {
    if (this.fetching && this.fetching.url !== this.preloadedUrl) {
      this.fetching.task.cancel();
      this.fetching = null;
    }
    const stale: string[] = [];
    for (const [url, file] of this.local) {
      if (url === this.currentUrl || url === this.preloadedUrl) continue;
      this.local.delete(url);
      stale.push(file);
    }
    if (stale.length) {
      void this.run(async () => {
        for (const file of stale) this.prefetcher.discard(file);
      });
    }
  }

  load(url: string, position = 0): void {
    this.currentUrl = url;
    this.preloadedUrl = null;
    this.advancedTo = null;
    this.lastPosition = position;
    this.lastDuration = 0;
    void this.move(async () => {
      await TrackPlayer.reset();
      await TrackPlayer.add(this.item(url));
      if (position > 0) await TrackPlayer.seekTo(position);
    });
    this.prune();
  }

  play(): Promise<void> {
    return this.run(() => TrackPlayer.play());
  }

  pause(): void {
    void this.run(() => TrackPlayer.pause());
  }

  seek(seconds: number): void {
    this.lastPosition = seconds;
    void this.run(() => TrackPlayer.seekTo(seconds));
  }

  setVolume(volume: number): void {
    void this.run(() => TrackPlayer.setVolume(volume));
  }

  preload(url: string | null): void {
    if (url === this.preloadedUrl) return;
    this.preloadedUrl = url;
    if (this.currentUrl) {
      void this.move(async () => {
        await TrackPlayer.removeUpcomingTracks();
        if (url) await TrackPlayer.add(this.item(url));
      });
    }
    this.prune();
    if (!this.currentUrl) return;
    if (url) this.fetchAhead(url);
  }

  takeOver(url: string): boolean {
    if (!this.currentUrl || this.preloadedUrl !== url) return false;
    const auto = this.advancedTo === url;
    this.currentUrl = url;
    this.preloadedUrl = null;
    this.advancedTo = null;
    this.lastPosition = 0;
    this.lastDuration = 0;
    void this.move(async () => {
      // Pressed Next with the next song buffered: move onto it here.
      if (!auto) await TrackPlayer.skipToNext();
      const index = await TrackPlayer.getActiveTrackIndex();
      if (index) await TrackPlayer.remove([...Array(index).keys()]);
    });
    this.prune();
    return true;
  }

  position(): number {
    return this.lastPosition;
  }

  duration(): number {
    return this.lastDuration;
  }

  on(listener: (event: AudioEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  destroy(): void {
    for (const sub of this.subscriptions) sub.remove();
    this.listeners.clear();
    this.currentUrl = null;
    this.preloadedUrl = null;
    void this.run(() => TrackPlayer.reset());
    this.prune();
  }
}

/** The stream URL an RNTP item stands for: its id, since a fetched-ahead item plays a file. */
function streamOf(track: { id?: unknown; url: unknown }): unknown {
  return typeof track.id === 'string' ? track.id : track.url;
}
