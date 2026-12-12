/**
 * Loudness leveling on the phone (F30). Core works out the factor (`levelingFor`); this file finds
 * each song's loudness (ReplayGain tags read from the file's first bytes, Jellyfin's
 * `NormalizationGain` for the song and its album as the fallback) and applies the factor as RNTP
 * volume. The factor multiplies the Player's own volume, so the listener's volume and the phone's
 * volume buttons stay theirs: leveling only scales what they set.
 */
import {
  fetchReplayGainTags,
  levelingFor,
  levelingSettingsFrom,
  playingAlbumInOrder,
} from '@renaissance/core';
import type { AudioEvent, AudioPort, Loudness, Player, QueueState, Track } from '@renaissance/core';

import { libraryStore } from './library';
import { debug } from './log';
import { sessionStore } from './session';
import { settingsStore } from './settings';

/**
 * An `AudioPort` that multiplies the volume by a per-song factor. The factor for a stream comes
 * from `gainFor`: a number when it is known now, a promise when the song's tags are still being
 * read (the factor of the song before stays until then). `refresh` re-asks, after a setting or
 * the queue changed.
 */
export class LevelledAudioPort implements AudioPort {
  private userVolume = 1;
  private factor = 1;
  private current: string | null = null;
  /** Bumped on every new ask, so a late answer for an old ask is dropped. */
  private ask = 0;

  constructor(
    private readonly inner: AudioPort,
    private readonly gainFor: (url: string) => number | Promise<number>,
  ) {}

  /** The factor in force now (for tests and the debug log). */
  get gain(): number {
    return this.factor;
  }

  private apply(): void {
    this.inner.setVolume(Math.min(1, Math.max(0, this.userVolume * this.factor)));
  }

  private level(url: string): void {
    const ask = ++this.ask;
    const set = (factor: number) => {
      if (ask !== this.ask || url !== this.current) return;
      if (Math.abs(factor - this.factor) < 1e-6) return;
      this.factor = factor;
      this.apply();
    };
    let result: number | Promise<number>;
    try {
      result = this.gainFor(url);
    } catch (error) {
      debug('leveling failed', error);
      return;
    }
    if (typeof result === 'number') set(result);
    else result.then(set, (error: unknown) => debug('leveling failed', error));
  }

  /** Work the current song's factor out again (a setting or the queue changed). */
  refresh(): void {
    if (this.current) this.level(this.current);
  }

  load(url: string, position?: number): void {
    this.current = url;
    this.inner.load(url, position);
    this.level(url);
  }

  play(): Promise<void> {
    return this.inner.play();
  }

  pause(): void {
    this.inner.pause();
  }

  seek(seconds: number): void {
    this.inner.seek(seconds);
  }

  setVolume(volume: number): void {
    this.userVolume = volume;
    this.apply();
  }

  preload(url: string | null): void {
    this.inner.preload(url);
    // Read the next song's tags while this one plays, so its factor is ready when it starts.
    if (url) {
      try {
        const warm = this.gainFor(url);
        if (typeof warm !== 'number') warm.catch(() => undefined);
      } catch {
        /* the next song is levelled when it starts */
      }
    }
  }

  takeOver(url: string): boolean {
    if (!this.inner.takeOver(url)) return false;
    this.current = url;
    this.level(url);
    return true;
  }

  position(): number {
    return this.inner.position();
  }

  duration(): number {
    return this.inner.duration();
  }

  on(listener: (event: AudioEvent) => void): () => void {
    return this.inner.on(listener);
  }

  destroy(): void {
    this.current = null;
    this.inner.destroy();
  }
}

export interface LoudnessSources {
  /** The file's first `bytes` bytes; throws when it cannot be read. */
  readHead: (track: Track, bytes: number) => Promise<Uint8Array>;
  /** The server's gain for the song's album, when the library has it. */
  albumGain: (albumId: string) => number | undefined;
}

const CACHE_LIMIT = 200;

/**
 * Each song's loudness, read once per run of the app. A failed read is not kept, so the song's tags
 * are tried again the next time it plays; the server's gains still apply meanwhile.
 */
export class LoudnessCache {
  private known = new Map<string, Loudness>();
  private pending = new Map<string, Promise<Loudness>>();

  constructor(private readonly sources: LoudnessSources) {}

  /** The loudness when it is already known. */
  peek(track: Track): Loudness | undefined {
    return this.known.get(track.id);
  }

  get(track: Track): Promise<Loudness> {
    const known = this.known.get(track.id);
    if (known) return Promise.resolve(known);
    const pending = this.pending.get(track.id);
    if (pending) return pending;
    const server: Loudness = {
      serverTrackGain: track.normalizationGain,
      serverAlbumGain: track.albumId ? this.sources.albumGain(track.albumId) : undefined,
    };
    const read = fetchReplayGainTags((bytes) => this.sources.readHead(track, bytes))
      .then((tags) => {
        const loudness = { ...server, ...tags };
        if (this.known.size >= CACHE_LIMIT) this.known.clear();
        this.known.set(track.id, loudness);
        return loudness;
      })
      .catch((error: unknown) => {
        debug('loudness tags unreadable', error);
        return server;
      })
      .finally(() => this.pending.delete(track.id));
    this.pending.set(track.id, read);
    return read;
  }

  clear(): void {
    this.known.clear();
    this.pending.clear();
  }
}

/** Read a file's first bytes over HTTP with a Range request. */
export async function readHead(url: string, bytes: number): Promise<Uint8Array> {
  const response = await fetch(url, { headers: { Range: `bytes=0-${bytes - 1}` } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const all = new Uint8Array(await response.arrayBuffer());
  // A server that ignores Range sends the whole file; only the head is wanted.
  return all.length > bytes ? all.subarray(0, bytes) : all;
}

/** Where `track` sits in the play order: the current song, the one after it, or wherever it is. */
function indexOf(queue: QueueState, track: Track): number {
  for (const i of [queue.index, queue.index + 1, queue.index - 1]) {
    if (queue.items[i]?.id === track.id) return i;
  }
  return queue.items.findIndex((t) => t.id === track.id);
}

/**
 * Wire leveling to the app: the factor follows the leveling settings, the queue (album mode needs
 * an album playing in order) and the session. Returns the `gainFor` the port asks.
 */
export function attachLeveling(
  player: Player,
  port: LevelledAudioPort,
  trackFor: (url: string) => Track | undefined,
): (url: string) => number | Promise<number> {
  const cache = new LoudnessCache({
    readHead: (track, bytes) => {
      const { adapter, session } = sessionStore.get();
      if (!adapter || !session) return Promise.reject(new Error('signed out'));
      return readHead(adapter.streamUrl(session, track, 'original', undefined, true), bytes);
    },
    albumGain: (albumId) =>
      libraryStore.get().snapshot.albums.find((a) => a.id === albumId)?.normalizationGain,
  });

  let settings = levelingSettingsFrom(settingsStore.get());
  settingsStore.subscribe((next) => {
    const changed = levelingSettingsFrom(next);
    if (
      changed.mode === settings.mode &&
      changed.preampDb === settings.preampDb &&
      changed.preventClipping === settings.preventClipping
    ) {
      return;
    }
    settings = changed;
    port.refresh();
  });

  let queue = player.snapshot.queue;
  player.subscribe((snapshot) => {
    if (snapshot.queue === queue) return;
    queue = snapshot.queue;
    if (settings.mode === 'album') port.refresh();
  });

  let userId = sessionStore.get().session?.userId;
  sessionStore.subscribe((state) => {
    if (state.session?.userId === userId) return;
    userId = state.session?.userId;
    cache.clear();
  });

  return (url) => {
    if (settings.mode === 'off') return 1;
    const track = trackFor(url);
    if (!track) return 1;
    const factor = (loudness: Loudness) => {
      const albumContext = playingAlbumInOrder(
        player.snapshot.queue,
        indexOf(player.snapshot.queue, track),
      );
      return levelingFor(loudness, settings, { albumContext }).factor;
    };
    const known = cache.peek(track);
    return known ? factor(known) : cache.get(track).then(factor);
  };
}
