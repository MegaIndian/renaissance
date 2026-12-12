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
import type {
  AudioEvent,
  AudioPort,
  Loudness,
  Player,
  QueueState,
  ReplayGainTags,
  Track,
} from '@renaissance/core';

import { libraryStore } from './library';
import { debug } from './log';
import { networkFor } from './network';
import { sessionStore } from './session';
import { settingsStore } from './settings';

/**
 * A stream's factor: a number when it is known now, or the answer still to come (the song's tags
 * are being read) with, when there is one, a factor to use until then.
 */
export type Gain = number | { now?: number | undefined; later: Promise<number> };

/**
 * An `AudioPort` that multiplies the volume by a per-song factor from `gainFor`. While a song's
 * factor is still being worked out, the factor in force stays. `refresh` re-asks, after a setting
 * or the queue changed.
 */
export class LevelledAudioPort implements AudioPort {
  private userVolume = 1;
  private factor = 1;
  private current: string | null = null;
  private preloaded: string | null = null;
  /** The preloaded stream's factor, once known, so a gapless move can apply it at once. */
  private preloadedFactor: number | undefined;
  /** Bumped on every new ask, so a late answer for an old ask is dropped. */
  private ask = 0;
  private unsubscribe: () => void;

  constructor(
    private readonly inner: AudioPort,
    private readonly gainFor: (url: string) => Gain,
  ) {
    // RNTP moves onto the preloaded song by itself and says so as `ended`; level it right there
    // rather than after core has handled the event and called `takeOver`.
    this.unsubscribe = inner.on((event) => {
      if (event.type !== 'ended' || !this.preloaded || this.preloadedFactor === undefined) return;
      this.current = this.preloaded;
      this.ask++;
      this.set(this.preloadedFactor);
    });
  }

  /** The factor in force now (for tests and the debug log). */
  get gain(): number {
    return this.factor;
  }

  private apply(): void {
    this.inner.setVolume(Math.min(1, Math.max(0, this.userVolume * this.factor)));
  }

  private set(factor: number): void {
    if (Math.abs(factor - this.factor) < 1e-6) return;
    this.factor = factor;
    this.apply();
  }

  private query(url: string): Gain | undefined {
    try {
      return this.gainFor(url);
    } catch (error) {
      debug('leveling failed', error);
      return undefined;
    }
  }

  private level(url: string): void {
    const ask = ++this.ask;
    const result = this.query(url);
    if (result === undefined) return;
    if (typeof result === 'number') {
      this.set(result);
      return;
    }
    if (result.now !== undefined) this.set(result.now);
    result.later.then(
      (factor) => {
        if (ask === this.ask && url === this.current) this.set(factor);
      },
      (error: unknown) => debug('leveling failed', error),
    );
  }

  /** Work the current song's factor out again (a setting or the queue changed). */
  refresh(): void {
    if (this.current) this.level(this.current);
    if (this.preloaded) this.warm(this.preloaded);
  }

  /** Work the next song's factor out while this one plays. */
  private warm(url: string): void {
    this.preloadedFactor = undefined;
    const result = this.query(url);
    if (result === undefined) return;
    if (typeof result === 'number') {
      this.preloadedFactor = result;
      return;
    }
    result.later.then(
      (factor) => {
        if (url === this.preloaded) this.preloadedFactor = factor;
      },
      () => undefined,
    );
  }

  load(url: string, position?: number): void {
    this.current = url;
    this.preloaded = null;
    this.preloadedFactor = undefined;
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
    if (url === this.preloaded) return;
    this.preloaded = url;
    this.preloadedFactor = undefined;
    if (url) this.warm(url);
  }

  takeOver(url: string): boolean {
    if (!this.inner.takeOver(url)) return false;
    this.current = url;
    this.preloaded = null;
    this.preloadedFactor = undefined;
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
    this.unsubscribe();
    this.current = null;
    this.preloaded = null;
    this.inner.destroy();
  }
}

/** Jellyfin's gains for a song and its album, in dB. */
export interface ServerGains {
  track?: number | undefined;
  album?: number | undefined;
}

export interface LoudnessSources {
  /** The file's first `bytes` bytes; throws when it cannot be read. */
  readHead: (track: Track, bytes: number) => Promise<Uint8Array>;
  /** The most bytes a tag read may fetch now (less on mobile data). */
  maxBytes: () => number;
  /** The server's current gains for the song and its album; throws when it cannot be asked. */
  serverGains: (track: Track) => Promise<ServerGains>;
  /** The gains the phone already holds (the song as queued, the album in the library). */
  heldGains: (track: Track) => ServerGains;
}

interface Entry {
  tags: ReplayGainTags | null;
  /** Null when the server could not be asked; the held gains stand in for anything it lacks, read afresh each time. */
  server: ServerGains | null;
}

const CACHE_LIMIT = 200;
const FIRST_READ = 65_536;

/**
 * Each song's loudness, read once per run of the app: its tags from the file and its gains from the
 * server, both asked at once. A failed tag read is not kept, so the file is tried again the next
 * time the song plays.
 */
export class LoudnessCache {
  private known = new Map<string, Entry>();
  private pending = new Map<string, Promise<Loudness>>();
  /** Bumped by `clear`, so a read started before it writes nothing after it. */
  private generation = 0;

  constructor(private readonly sources: LoudnessSources) {}

  private merge(track: Track, entry: Entry | null): Loudness {
    const held = this.sources.heldGains(track);
    return {
      serverTrackGain: entry?.server?.track ?? held.track,
      serverAlbumGain: entry?.server?.album ?? held.album,
      ...entry?.tags,
    };
  }

  /** The loudness when the song has been read. */
  peek(track: Track): Loudness | undefined {
    const entry = this.known.get(track.id);
    return entry ? this.merge(track, entry) : undefined;
  }

  /** What the phone knows before anything is read: the server gains it already holds. */
  held(track: Track): Loudness {
    return this.merge(track, null);
  }

  get(track: Track): Promise<Loudness> {
    if (this.known.has(track.id)) return Promise.resolve(this.peek(track)!);
    const pending = this.pending.get(track.id);
    if (pending) return pending;
    const generation = this.generation;
    const max = Math.max(FIRST_READ, this.sources.maxBytes());
    const tags = fetchReplayGainTags((bytes) => this.sources.readHead(track, bytes), {
      first: FIRST_READ,
      max,
    }).then(
      (found) => ({ ok: true as const, found }),
      (error: unknown) => {
        debug('loudness tags unreadable', error);
        return { ok: false as const, found: null };
      },
    );
    const server = this.sources.serverGains(track).catch((error: unknown) => {
      debug('server loudness unreadable', error);
      return null;
    });
    const read = Promise.all([tags, server]).then(([t, s]) => {
      const entry: Entry = { tags: t.found, server: s };
      if (generation === this.generation) {
        this.pending.delete(track.id);
        if (t.ok) {
          if (this.known.size >= CACHE_LIMIT) this.known.clear();
          this.known.set(track.id, entry);
        }
      }
      return this.merge(track, entry);
    });
    this.pending.set(track.id, read);
    return read;
  }

  clear(): void {
    this.generation++;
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

/** Tag reads on mobile data stop at the first read; on Wi-Fi they may reach past cover art. */
const MAX_TAG_BYTES_WIFI = 1024 * 1024;

/**
 * Wire leveling to the app: the factor follows the leveling settings, the queue (album mode needs
 * an album playing in order) and the session. Returns the `gainFor` the port asks.
 */
export function attachLeveling(
  player: Player,
  port: LevelledAudioPort,
  trackFor: (url: string) => Track | undefined,
): (url: string) => Gain {
  const cache = new LoudnessCache({
    readHead: (track, bytes) => {
      const { adapter, session } = sessionStore.get();
      if (!adapter || !session) return Promise.reject(new Error('signed out'));
      return readHead(adapter.streamUrl(session, track, 'original', undefined, true), bytes);
    },
    maxBytes: () =>
      networkFor(settingsStore.get()) === 'cellular' ? FIRST_READ : MAX_TAG_BYTES_WIFI,
    serverGains: async (track) => {
      const { adapter, session } = sessionStore.get();
      if (!adapter || !session) throw new Error('signed out');
      const ids = track.albumId ? [track.id, track.albumId] : [track.id];
      const { tracks, albums } = await adapter.library(session).musicByIds(ids);
      return {
        track: tracks.find((t) => t.id === track.id)?.normalizationGain,
        album: albums.find((a) => a.id === track.albumId)?.normalizationGain,
      };
    },
    heldGains: (track) => ({
      track: track.normalizationGain,
      album: track.albumId
        ? libraryStore.get().snapshot.albums.find((a) => a.id === track.albumId)?.normalizationGain
        : undefined,
    }),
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

  // The player's stream map is trimmed now and then; the songs asked about here are kept.
  const seen = new Map<string, Track>();
  const remember = (url: string): Track | undefined => {
    const track = trackFor(url) ?? seen.get(url);
    if (track && !seen.has(url)) {
      if (seen.size >= 8) seen.delete(seen.keys().next().value!);
      seen.set(url, track);
    }
    return track;
  };

  return (url) => {
    const track = remember(url);
    if (settings.mode === 'off' || !track) return 1;
    const asked = settings;
    const factor = (loudness: Loudness) => {
      const albumContext = playingAlbumInOrder(
        player.snapshot.queue,
        indexOf(player.snapshot.queue, track),
      );
      return levelingFor(loudness, asked, { albumContext }).factor;
    };
    const known = cache.peek(track);
    if (known) return factor(known);
    const held = cache.held(track);
    const hasHeld = held.serverTrackGain !== undefined || held.serverAlbumGain !== undefined;
    return { now: hasHeld ? factor(held) : undefined, later: cache.get(track).then(factor) };
  };
}
