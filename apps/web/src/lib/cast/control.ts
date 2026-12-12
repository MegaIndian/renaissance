/**
 * The Cast SDK presented as core's `RemoteControl`: a `RemotePlayer` and its controller for play,
 * pause, seek, volume and the receiver's state, and the current session for loading a song. Every
 * url sent is absolute, since the TV resolves nothing against this page; a stream the TV cannot
 * fetch (a path on this page, a `localhost` address) is refused before it is sent.
 */
import type {
  RemoteChange,
  RemoteControl,
  RemoteIdleReason,
  RemoteLoadRequest,
  RemoteNow,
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

/** `localhost`, 127.x, ::1 and 0.0.0.0: on the TV these name the TV itself. */
export function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      host === '::' ||
      host === '0.0.0.0' ||
      /^127\./.test(host) ||
      // IPv4-mapped loopback, as the URL parser writes it: ::ffff:127.0.0.1 is ::ffff:7f00:1.
      /^::ffff:(7f[0-9a-f]{2}:|127\.)/.test(host)
    );
  } catch {
    return false;
  }
}

/** The stream as the TV fetches it: an absolute address that is not the TV itself. */
function reachable(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('cast-unreachable');
  }
  if (!/^https?:$/.test(parsed.protocol) || isLoopback(parsed.href)) {
    throw new Error('cast-unreachable');
  }
  return parsed.toString();
}

function trackIdOf(customData: unknown): string | null {
  const id = (customData as { trackId?: unknown } | null | undefined)?.trackId;
  return typeof id === 'string' && id ? id : null;
}

export interface CastControl extends RemoteControl {
  /** The TV's volume, or null until the receiver has reported it. */
  volume(): number | null;
  /** The TV's volume as it changes (from the app or its own remote). */
  onVolume(listener: (volume: number) => void): () => void;
  /** Stop listening to the receiver (casting ended). */
  dispose(): void;
}

/** How long a volume this app sent may still come back from the receiver as an echo. */
const ECHO_MS = 2_000;

export function createCastControl(
  sdk: CastSdk,
  context: CastContextLike,
  base: string = typeof location === 'undefined' ? 'http://localhost/' : location.href,
  now: () => number = Date.now,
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
  /**
   * The volumes this app sent in the last moments, and whether one is being sent now: the receiver
   * reports each back (sometimes before `setVolumeLevel` returns, sometimes after newer ones were
   * sent during a slider drag), and those echoes are not changes from the TV.
   */
  let sentVolumes: { level: number; at: number }[] = [];
  let sendingVolume = false;
  /**
   * The TV's volume as last reported or sent, null until the receiver says it: the `RemotePlayer`
   * starts at 1 before it connects, so its own value is not the TV's.
   */
  const reported = context.getCurrentSession()?.getVolume?.();
  let level: number | null = typeof reported === 'number' ? reported : null;
  const isEcho = (level: number): boolean => {
    const recent = now() - ECHO_MS;
    sentVolumes = sentVolumes.filter((sent) => sent.at >= recent);
    return sentVolumes.some((sent) => Math.abs(sent.level - level) < 0.005);
  };

  const onChange = (event: { field: string; value: unknown }): void => {
    media = context.getCurrentSession()?.getMediaSession() ?? media;
    if (event.field === 'volumeLevel' && typeof event.value === 'number') {
      // A late echo of a level sent during a drag is not where the TV is now.
      if (level !== null && (sendingVolume || isEcho(event.value))) return;
      level = event.value;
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
      const info = new media.MediaInfo(reachable(request.url), request.contentType);
      info.streamType = media.StreamType.BUFFERED;
      info.duration = request.duration;
      if (request.trackId) info.customData = { trackId: request.trackId };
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
      // Until the TV has said its volume, a level sent would be the laptop's, not a change to it.
      if (sendingVolume || level === null || Math.abs(volume - level) < 0.005) return;
      level = volume;
      sentVolumes.push({ level: volume, at: now() });
      remote.volumeLevel = volume;
      sendingVolume = true;
      try {
        controller.setVolumeLevel();
      } finally {
        sendingVolume = false;
      }
    },
    current(): RemoteNow | null {
      const now = context.getCurrentSession()?.getMediaSession();
      const trackId = trackIdOf(now?.media?.customData);
      const state = STATES[now?.playerState ?? ''];
      if (!now || !trackId || !state || state === 'idle') return null;
      const estimated = now.getEstimatedTime?.();
      return {
        trackId,
        position: typeof estimated === 'number' && estimated >= 0 ? estimated : remote.currentTime,
        playing: state === 'playing' || state === 'buffering',
      };
    },
    volume() {
      return level;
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
