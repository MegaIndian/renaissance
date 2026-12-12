/**
 * The native Cast SDK (react-native-google-cast) presented as core's `RemoteControl` (ADR 0017,
 * ADR 0027): the session's media client loads a song on the Default Media Receiver and plays,
 * pauses and seeks it, and its status and progress come back as the receiver's changes. Volume is
 * the TV's own (the session's), which the phone's volume buttons also move while casting.
 */
import type {
  RemoteChange,
  RemoteControl,
  RemoteLoadRequest,
} from '@renaissance/core/remote-audio';
import type { RemoteIdleReason, RemoteState } from '@renaissance/core/remote-audio';
import { MediaStreamType } from 'react-native-google-cast';
import type { MediaLoadRequest, MediaStatus } from 'react-native-google-cast';

interface Subscription {
  remove(): void;
}

/** The part of `RemoteMediaClient` used here (a fake in the tests). */
export interface CastClientLike {
  loadMedia(request: MediaLoadRequest): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(options: { position: number }): Promise<void>;
  onMediaStatusUpdated(handler: (status: MediaStatus | null) => void): Subscription;
  onMediaProgressUpdated(
    handler: (progress: number, duration: number) => void,
    interval?: number,
  ): Subscription;
}

/** The part of `CastSession` used here. */
export interface CastSessionLike {
  getClient(): CastClientLike;
  getVolume(): Promise<number>;
  setVolume(volume: number): void;
}

export interface CastControl extends RemoteControl {
  /** The TV's volume as it changes (from the app, the phone's buttons or the TV's remote). */
  onVolume(listener: (volume: number) => void): () => void;
  /** Stop listening to the receiver (casting ended). */
  dispose(): void;
}

const STATES: Record<string, RemoteState> = {
  idle: 'idle',
  playing: 'playing',
  paused: 'paused',
  buffering: 'buffering',
  loading: 'buffering',
};

const IDLE_REASONS: Record<string, RemoteIdleReason> = {
  finished: 'finished',
  error: 'error',
  interrupted: 'interrupted',
  cancelled: 'cancelled',
};

/**
 * Containers the Default Media Receiver plays, in the universal endpoint's syntax. The phone's own
 * list lets ALAC through, which the TV can't play; on the TV Jellyfin converts it to MP3 instead.
 */
export const CAST_CONTAINERS = 'mp3,aac,m4a|aac,flac,ogg|opus,ogg|vorbis,webm|opus,wav';

/** The stream URL for the receiver: a universal stream asks for the TV's containers. */
export function forReceiver(url: string): string {
  return url.replace(
    /([?&])Container=[^&]*/,
    (_match, sep: string) => `${sep}Container=${encodeURIComponent(CAST_CONTAINERS)}`,
  );
}

/** The TV's volume is read every few progress ticks: the SDK sends no event when it changes. */
const VOLUME_EVERY = 3;

/** A rejected native call is reported as the receiver's error, never thrown into the app. */
function quietly(call: () => Promise<void>, onError: (error: unknown) => void): void {
  try {
    call().catch(onError);
  } catch (error) {
    onError(error);
  }
}

export function createCastControl(
  session: CastSessionLike,
  onError: (error: unknown) => void = () => undefined,
): CastControl {
  const client = session.getClient();
  const listeners = new Set<(change: RemoteChange) => void>();
  const volumeListeners = new Set<(volume: number) => void>();
  /** The last state told, so the SDK's many status updates become one change each. */
  let lastState: string | null = null;
  let lastDuration = 0;
  let volume: number | null = null;
  let ticks = 0;

  const tell = (change: RemoteChange): void => {
    for (const listener of listeners) listener(change);
  };

  const readVolume = (): void => {
    session
      .getVolume()
      .then((level) => {
        if (typeof level !== 'number' || level === volume) return;
        volume = level;
        for (const listener of volumeListeners) listener(level);
      })
      .catch(onError);
  };

  const statusSub = client.onMediaStatusUpdated((status) => {
    if (!status?.playerState) return;
    const state = STATES[status.playerState];
    if (!state) return;
    const reason = state === 'idle' ? (IDLE_REASONS[status.idleReason ?? ''] ?? null) : null;
    const key = `${state}:${reason ?? ''}`;
    const duration = status.mediaInfo?.streamDuration;
    if (typeof duration === 'number' && duration > 0 && duration !== lastDuration) {
      lastDuration = duration;
      tell({ type: 'duration', duration });
    }
    if (key === lastState) return;
    lastState = key;
    tell({ type: 'state', state, idleReason: reason });
  });

  const progressSub = client.onMediaProgressUpdated((progress, duration) => {
    if (duration > 0 && duration !== lastDuration) {
      lastDuration = duration;
      tell({ type: 'duration', duration });
    }
    tell({ type: 'time', position: progress });
    ticks = (ticks + 1) % VOLUME_EVERY;
    if (ticks === 0) readVolume();
  }, 1);

  readVolume();

  return {
    async load(request: RemoteLoadRequest): Promise<void> {
      lastState = null;
      lastDuration = request.duration ?? 0;
      const metadata = request.metadata;
      await client.loadMedia({
        autoplay: request.autoplay,
        startTime: request.position,
        mediaInfo: {
          contentUrl: forReceiver(request.url),
          contentType: request.contentType,
          streamType: MediaStreamType.BUFFERED,
          ...(request.duration ? { streamDuration: request.duration } : {}),
          ...(metadata
            ? {
                metadata: {
                  type: 'musicTrack' as const,
                  title: metadata.title,
                  artist: metadata.artist,
                  albumTitle: metadata.album,
                  images: metadata.images.map((url) => ({ url })),
                },
              }
            : {}),
        },
      });
    },
    play() {
      quietly(() => client.play(), onError);
    },
    pause() {
      quietly(() => client.pause(), onError);
    },
    seek(seconds: number) {
      quietly(() => client.seek({ position: seconds }), onError);
    },
    setVolume(level: number) {
      if (volume !== null && Math.abs(level - volume) < 0.005) return;
      volume = level;
      session.setVolume(level);
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onVolume(listener) {
      volumeListeners.add(listener);
      return () => volumeListeners.delete(listener);
    },
    dispose() {
      statusSub.remove();
      progressSub.remove();
      listeners.clear();
      volumeListeners.clear();
    },
  };
}
