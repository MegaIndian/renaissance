/**
 * The Cast SDK presented as core's `RemoteControl`: a `RemotePlayer` and its controller for play,
 * pause, seek, volume and the receiver's state, and the current session for loading a song. Every
 * url sent is absolute, since the TV resolves nothing against this page.
 */
import type {
  RemoteChange,
  RemoteControl,
  RemoteIdleReason,
  RemoteLoadRequest,
  RemoteState,
} from '@renaissance/core/remote-audio';

import type { CastContextLike, CastSdk, RemotePlayerControllerLike, RemotePlayerLike } from './sdk';

const STATES: Record<string, RemoteState> = {
  IDLE: 'idle',
  PLAYING: 'playing',
  PAUSED: 'paused',
  BUFFERING: 'buffering',
};

const IDLE_REASONS: Record<string, RemoteIdleReason> = {
  FINISHED: 'finished',
  ERROR: 'error',
  INTERRUPTED: 'interrupted',
  CANCELLED: 'cancelled',
};

function absolute(url: string, base: string): string {
  return new URL(url, base).toString();
}

export interface CastControl extends RemoteControl {
  /** The TV's volume as it changes (from the app or its own remote). */
  onVolume(listener: (volume: number) => void): () => void;
  /** Stop listening to the receiver (casting ended). */
  dispose(): void;
}

export function createCastControl(
  sdk: CastSdk,
  context: CastContextLike,
  base: string = typeof location === 'undefined' ? 'http://localhost/' : location.href,
): CastControl {
  const remote: RemotePlayerLike = new sdk.framework.RemotePlayer();
  const controller: RemotePlayerControllerLike = new sdk.framework.RemotePlayerController(remote);
  const listeners = new Set<(change: RemoteChange) => void>();
  const volumeListeners = new Set<(volume: number) => void>();
  const anyChange = sdk.framework.RemotePlayerEventType.ANY_CHANGE;
  /**
   * The song's media session, kept: by the time the player says idle, the session may have dropped
   * it, and the idle reason (finished or stopped) is only on it.
   */
  let media: { idleReason?: string | null } | null = null;

  const onChange = (event: { field: string; value: unknown }): void => {
    media = context.getCurrentSession()?.getMediaSession() ?? media;
    if (event.field === 'volumeLevel' && typeof event.value === 'number') {
      for (const listener of volumeListeners) listener(event.value);
      return;
    }
    let change: RemoteChange | null = null;
    if (event.field === 'currentTime' && typeof event.value === 'number') {
      change = { type: 'time', position: event.value };
    } else if (event.field === 'duration' && typeof event.value === 'number') {
      change = { type: 'duration', duration: event.value };
    } else if (event.field === 'playerState' && typeof event.value === 'string') {
      const state = STATES[event.value];
      if (!state) return;
      const reason = media?.idleReason;
      change = {
        type: 'state',
        state,
        idleReason: state === 'idle' && reason ? (IDLE_REASONS[reason] ?? null) : null,
      };
    }
    if (change) for (const listener of listeners) listener(change);
  };
  controller.addEventListener(anyChange, onChange);

  return {
    async load(request: RemoteLoadRequest): Promise<void> {
      const session = context.getCurrentSession();
      if (!session) throw new Error('cast-no-session');
      const { media, Image } = sdk.chromeCast;
      const info = new media.MediaInfo(absolute(request.url, base), request.contentType);
      info.streamType = media.StreamType.BUFFERED;
      info.duration = request.duration;
      if (request.metadata) {
        const metadata = new media.MusicTrackMediaMetadata();
        metadata.title = request.metadata.title;
        metadata.artist = request.metadata.artist;
        metadata.albumName = request.metadata.album;
        metadata.images = request.metadata.images.map((url) => new Image(absolute(url, base)));
        info.metadata = metadata;
      }
      const load = new media.LoadRequest(info);
      load.autoplay = request.autoplay;
      load.currentTime = request.position;
      const failure = await session.loadMedia(load);
      if (failure) throw new Error(String(failure));
    },
    play() {
      if (remote.isPaused) controller.playOrPause();
    },
    pause() {
      if (!remote.isPaused) controller.playOrPause();
    },
    seek(seconds: number) {
      remote.currentTime = seconds;
      controller.seek();
    },
    setVolume(volume: number) {
      remote.volumeLevel = volume;
      controller.setVolumeLevel();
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
      controller.removeEventListener(anyChange, onChange);
      listeners.clear();
      volumeListeners.clear();
    },
  };
}
