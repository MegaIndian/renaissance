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

export class RemoteAudioPort implements AudioPort {
  private readonly control: RemoteControl;
  private readonly options: RemoteAudioPortOptions;
  private readonly listeners = new Set<(event: AudioEvent) => void>();
  private readonly stop: () => void;
  /** A song loaded but not yet sent: `play()` sends it, so a paused hand-over costs nothing. */
  private pending: { url: string; position: number; source: AudioSource | undefined } | null = null;
  /** A load is on its way: the receiver's idle for the song it replaces is not this one's end. */
  private loading = false;
  /** Set when the song on the receiver started; its `finished` is reported once. */
  private live = false;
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
    if (this.loading) return;
    switch (state) {
      case 'playing':
        this.live = true;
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
        if (idleReason === 'finished') {
          this.live = false;
          this.emit({ type: 'ended' });
        } else if (idleReason === 'error') {
          this.live = false;
          this.emit({ type: 'error', message: 'cast' });
        }
        return;
    }
  }

  load(url: string, position = 0, source?: AudioSource): void {
    this.pending = { url, position, source };
    this.live = false;
    this.pos = position;
    this.dur = source?.track.duration ?? 0;
  }

  play(): Promise<void> {
    const pending = this.pending;
    if (!pending) {
      this.control.play();
      return Promise.resolve();
    }
    this.pending = null;
    const track = pending.source?.track;
    const request: RemoteLoadRequest = {
      url: pending.url,
      contentType: castContentType(track, pending.source?.method),
      position: pending.position,
      duration: track?.duration || null,
      autoplay: true,
      metadata: track && this.options.describe ? this.options.describe(track) : null,
    };
    this.loading = true;
    return this.control.load(request).then(
      () => {
        this.loading = false;
        this.live = true;
        this.emit({ type: 'playing' });
      },
      (error: unknown) => {
        this.loading = false;
        throw error instanceof Error ? error : new Error('cast');
      },
    );
  }

  pause(): void {
    if (!this.pending) this.control.pause();
  }

  seek(seconds: number): void {
    this.pos = seconds;
    if (this.pending) this.pending.position = seconds;
    else this.control.seek(seconds);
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
    this.stop();
    this.listeners.clear();
    this.pending = null;
  }
}
