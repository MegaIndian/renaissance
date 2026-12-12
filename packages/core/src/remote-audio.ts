/**
 * A remote output for the player (F51): an `AudioPort` over a receiver that fetches the stream
 * itself, such as a Chromecast's Default Media Receiver. The platform glue (the Cast SDK on web)
 * implements `RemoteControl`; everything about turning the receiver's state into the player's events
 * lives here and is unit-tested with a fake control. One song is on the receiver at a time: there is
 * no spare slot, so the player's queue loads the next song when the receiver says this one finished.
 */
import type { Track } from './models';
import type { AudioEvent, AudioPort, AudioSource } from './playback';
import type { PlaybackSettings } from './playback-policy';
import type { PlayMethod } from './server-adapter';

/** What the receiver shows for a song: title, artist, album and artwork urls. */
export interface RemoteMetadata {
  title: string;
  artist: string;
  album: string;
  images: string[];
}

export interface RemoteLoadRequest {
  url: string;
  contentType: string;
  /** Seconds to start from. */
  position: number;
  /** Seconds, when known, so the receiver's scrubber is right before the file says. */
  duration: number | null;
  autoplay: boolean;
  metadata: RemoteMetadata | null;
  /** The song's id, kept on the receiver so a page that rejoins it knows what it plays. */
  trackId: string | null;
}

/** What the receiver plays now, as a page that rejoins it finds it. */
export interface RemoteNow {
  trackId: string;
  position: number;
  playing: boolean;
}

export type RemoteState = 'idle' | 'playing' | 'paused' | 'buffering';

/** Why the receiver went idle: `finished` is the end of the song, the rest are not. */
export type RemoteIdleReason = 'finished' | 'error' | 'interrupted' | 'cancelled' | null;

export type RemoteChange =
  | { type: 'time'; position: number }
  | { type: 'duration'; duration: number }
  | { type: 'state'; state: RemoteState; idleReason?: RemoteIdleReason };

/** The receiver, as the platform glue presents it. */
export interface RemoteControl {
  /** Put this song on the receiver; rejects when the receiver refuses it. */
  load(request: RemoteLoadRequest): Promise<void>;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  setVolume(volume: number): void;
  on(listener: (change: RemoteChange) => void): () => void;
  /** The song this app put on the receiver and where it is, or null when it holds none. */
  current?(): RemoteNow | null;
}

/**
 * Codecs the Default Media Receiver plays (Google's supported media list for Cast devices). ALAC,
 * APE and the rest are transcoded to MP3 by the server instead.
 */
export const CAST_CODECS = ['mp3', 'aac', 'flac', 'opus', 'vorbis', 'wav', 'm4a', 'ogg'] as const;

/** The device's playback settings narrowed to what a cast receiver can direct-play. */
export function castPlaybackSettings(settings: PlaybackSettings): PlaybackSettings {
  const castable = new Set<string>(CAST_CODECS);
  return {
    ...settings,
    directPlayCodecs: settings.directPlayCodecs.filter((codec) => castable.has(codec)),
  };
}

const CONTENT_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg',
  aac: 'audio/mp4',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  flac: 'audio/flac',
  opus: 'audio/ogg',
  vorbis: 'audio/ogg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
};

/** The media type the receiver is told: a transcode is MP3, a file its own container or codec. */
export function castContentType(track: Track | undefined, method: PlayMethod | undefined): string {
  if (!track || method !== 'direct') return 'audio/mpeg';
  const kind = (track.container ?? track.codec ?? '').toLowerCase();
  return CONTENT_TYPES[kind] ?? CONTENT_TYPES[(track.codec ?? '').toLowerCase()] ?? 'audio/mpeg';
}

export interface RemoteAudioPortOptions {
  /** Title, artist, album and art for the receiver's screen. */
  describe?: (track: Track) => RemoteMetadata;
}

interface Song {
  url: string;
  position: number;
  source: AudioSource | undefined;
}

export class RemoteAudioPort implements AudioPort {
  private readonly control: RemoteControl;
  private readonly options: RemoteAudioPortOptions;
  private readonly listeners = new Set<(event: AudioEvent) => void>();
  private readonly stop: () => void;
  /** A song loaded but not yet sent: `play()` sends it, so a paused hand-over costs nothing. */
  private pending: Song | null = null;
  /** The song last sent to the receiver. */
  private last: Song | null = null;
  /**
   * The receiver dropped the song without finishing it (stopped from the TV's remote or another
   * phone): the next `play()` sends it again from where it was.
   */
  private stale = false;
  /** A load is on its way: the receiver's reports about the song it replaces are not this one's. */
  private loading = false;
  /** Pressed during a load: applied to the new song once the receiver has it. */
  private pauseAfterLoad = false;
  private seekAfterLoad: number | null = null;
  /** Set when the song on the receiver started; its `finished` is reported once. */
  private live = false;
  /** Counts the loads sent: a load replaced by a newer one settles quietly. */
  private generation = 0;
  private pos = 0;
  private dur = 0;

  constructor(control: RemoteControl, options: RemoteAudioPortOptions = {}) {
    this.control = control;
    this.options = options;
    this.stop = control.on((change) => this.onChange(change));
  }

  private emit(event: AudioEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private onChange(change: RemoteChange): void {
    // Until the new song is on the receiver, its times and states are the old song's; before the
    // first send (a session joined paused), they are about media this port never put there.
    if (this.loading || this.pending || !this.last) return;
    switch (change.type) {
      case 'time':
        this.pos = change.position;
        this.emit({ type: 'time', position: this.pos, duration: this.dur });
        return;
      case 'duration':
        if (change.duration > 0) this.dur = change.duration;
        this.emit({ type: 'time', position: this.pos, duration: this.dur });
        return;
      case 'state':
        this.onState(change.state, change.idleReason ?? null);
        return;
    }
  }

  private onState(state: RemoteState, idleReason: RemoteIdleReason): void {
    switch (state) {
      case 'playing':
        this.live = true;
        this.stale = false;
        this.emit({ type: 'playing' });
        return;
      case 'paused':
        this.emit({ type: 'paused' });
        return;
      case 'buffering':
        this.emit({ type: 'waiting' });
        return;
      case 'idle':
        if (!this.live) return;
        this.live = false;
        // A receiver that no longer says why counts a song within two seconds of its end as done.
        if (
          idleReason === 'finished' ||
          (idleReason === null && this.dur > 0 && this.pos >= this.dur - 2)
        ) {
          this.emit({ type: 'ended' });
        } else if (idleReason === 'error') {
          this.emit({ type: 'error', message: 'cast' });
        } else {
          this.stale = true;
          this.emit({ type: 'paused' });
        }
        return;
    }
  }

  private send(song: Song): Promise<void> {
    const track = song.source?.track;
    const request: RemoteLoadRequest = {
      url: song.url,
      contentType: castContentType(track, song.source?.method),
      position: song.position,
      duration: track?.duration || null,
      autoplay: true,
      metadata: track && this.options.describe ? this.options.describe(track) : null,
      trackId: track?.id ?? null,
    };
    this.last = song;
    this.stale = false;
    this.loading = true;
    this.pauseAfterLoad = false;
    this.seekAfterLoad = null;
    const generation = ++this.generation;
    return this.control.load(request).then(
      () => {
        if (generation !== this.generation) return;
        this.loading = false;
        this.live = true;
        this.pos = song.position;
        if (this.seekAfterLoad !== null) {
          this.pos = this.seekAfterLoad;
          this.control.seek(this.seekAfterLoad);
          this.seekAfterLoad = null;
        }
        if (this.pauseAfterLoad) {
          this.pauseAfterLoad = false;
          this.control.pause();
          this.emit({ type: 'paused' });
        } else {
          this.emit({ type: 'playing' });
        }
      },
      (error: unknown) => {
        // A load the receiver dropped for a newer one (a fast Next, Next) is not a failure.
        if (generation !== this.generation) return;
        this.loading = false;
        throw error instanceof Error ? error : new Error('cast');
      },
    );
  }

  load(url: string, position = 0, source?: AudioSource): void {
    this.pending = { url, position, source };
    this.live = false;
    this.stale = false;
    this.pos = position;
    this.dur = source?.track.duration ?? 0;
  }

  /** The receiver already plays this song (rejoined after a reload): follow it, send nothing. */
  adopt(url: string, position: number, source: AudioSource, playing: boolean): void {
    this.generation += 1;
    this.pending = null;
    this.loading = false;
    this.pauseAfterLoad = false;
    this.seekAfterLoad = null;
    this.last = { url, position, source };
    this.stale = false;
    this.live = true;
    this.pos = position;
    this.dur = source.track.duration ?? 0;
    this.emit({ type: playing ? 'playing' : 'paused' });
  }

  play(): Promise<void> {
    const pending = this.pending;
    if (pending) {
      this.pending = null;
      return this.send(pending);
    }
    if (this.stale && this.last) return this.send({ ...this.last, position: this.pos });
    if (this.loading) this.pauseAfterLoad = false;
    else this.control.play();
    return Promise.resolve();
  }

  pause(): void {
    if (this.pending || this.stale) return;
    if (this.loading) this.pauseAfterLoad = true;
    else this.control.pause();
  }

  seek(seconds: number): void {
    this.pos = seconds;
    if (this.pending) this.pending.position = seconds;
    else if (this.loading) this.seekAfterLoad = seconds;
    else if (!this.stale) this.control.seek(seconds);
  }

  setVolume(volume: number): void {
    this.control.setVolume(volume);
  }

  /** The receiver holds one song: nothing is buffered ahead. */
  preload(): void {}

  takeOver(): boolean {
    return false;
  }

  position(): number {
    return this.pos;
  }

  duration(): number {
    return this.dur;
  }

  on(listener: (event: AudioEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  destroy(): void {
    this.generation += 1;
    this.stop();
    this.listeners.clear();
    this.pending = null;
  }
}
