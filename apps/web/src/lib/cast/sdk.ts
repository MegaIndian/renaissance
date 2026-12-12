/**
 * The Cast sender framework, loaded from Google once, when someone first presses the cast button.
 * Only the parts Renaissance uses are typed here; the unit tests hand in a fake with the same shape.
 */

/** The receiver's song (`chrome.cast.media.Media`): what it is, its state and where it is. */
export interface CastMediaSessionLike {
  idleReason?: string | null;
  playerState?: string | null;
  media?: { customData?: unknown } | null;
  getEstimatedTime?(): number;
}

export interface CastSessionLike {
  loadMedia(request: unknown): Promise<string | undefined | void>;
  getMediaSession(): CastMediaSessionLike | null;
  getCastDevice(): { friendlyName?: string };
  /** The receiver's volume, 0 to 1, or null before the receiver has said it. */
  getVolume?(): number | null | undefined;
}

export interface CastContextLike {
  setOptions(options: { receiverApplicationId: string; autoJoinPolicy: string }): void;
  requestSession(): Promise<unknown>;
  getCurrentSession(): CastSessionLike | null;
  endCurrentSession(stopCasting: boolean): void;
  addEventListener(type: string, handler: (event: { sessionState: string }) => void): void;
}

export interface RemotePlayerLike {
  currentTime: number;
  duration: number;
  isPaused: boolean;
  playerState: string | null;
  volumeLevel: number;
}

export interface RemotePlayerControllerLike {
  playOrPause(): void;
  seek(): void;
  setVolumeLevel(): void;
  addEventListener(type: string, handler: (event: { field: string; value: unknown }) => void): void;
  removeEventListener(
    type: string,
    handler: (event: { field: string; value: unknown }) => void,
  ): void;
}

export interface CastMetadataLike {
  title?: string;
  artist?: string;
  albumName?: string;
  images?: unknown[];
}

export interface CastMediaInfoLike {
  streamType?: string;
  duration?: number | null;
  metadata?: CastMetadataLike;
  customData?: unknown;
}

export interface CastLoadRequestLike {
  autoplay?: boolean;
  currentTime?: number;
}

/** `cast.framework` and `chrome.cast`, as the SDK puts them on `window`. */
export interface CastSdk {
  framework: {
    CastContext: { getInstance(): CastContextLike };
    RemotePlayer: new () => RemotePlayerLike;
    RemotePlayerController: new (player: RemotePlayerLike) => RemotePlayerControllerLike;
    CastContextEventType: { SESSION_STATE_CHANGED: string };
    SessionState: {
      SESSION_STARTED: string;
      SESSION_RESUMED: string;
      SESSION_ENDED: string;
    };
    RemotePlayerEventType: { ANY_CHANGE: string };
  };
  chromeCast: {
    AutoJoinPolicy: { ORIGIN_SCOPED: string };
    Image: new (url: string) => unknown;
    media: {
      DEFAULT_MEDIA_RECEIVER_APP_ID: string;
      StreamType: { BUFFERED: string };
      MediaInfo: new (contentId: string, contentType: string) => CastMediaInfoLike;
      MusicTrackMediaMetadata: new () => CastMetadataLike;
      LoadRequest: new (media: CastMediaInfoLike) => CastLoadRequestLike;
    };
  };
}

const SDK_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
const TIMEOUT_MS = 15_000;

interface CastWindow {
  __onGCastApiAvailable?: (available: boolean) => void;
  cast?: { framework?: CastSdk['framework'] };
  chrome?: { cast?: CastSdk['chromeCast'] };
}

let loading: Promise<CastSdk> | null = null;

/** Resolves with the framework once Google's script says casting is available; once per page. */
export function loadCastSdk(doc: Document = document, win: CastWindow = window as CastWindow) {
  if (loading) return loading;
  const pending = new Promise<CastSdk>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('cast-sdk-timeout')), TIMEOUT_MS);
    win.__onGCastApiAvailable = (available) => {
      clearTimeout(timer);
      const framework = win.cast?.framework;
      const chromeCast = win.chrome?.cast;
      if (available && framework && chromeCast) resolve({ framework, chromeCast });
      else reject(new Error('cast-unavailable'));
    };
    const script = doc.createElement('script');
    script.src = SDK_URL;
    script.async = true;
    script.onerror = () => {
      clearTimeout(timer);
      reject(new Error('cast-sdk-load'));
    };
    doc.head.append(script);
  });
  loading = pending;
  // A failed load (offline, blocked) may be tried again on the next press.
  pending.catch(() => {
    if (loading === pending) loading = null;
  });
  return pending;
}

/** For tests. */
export function resetCastSdkForTests(): void {
  loading = null;
}
