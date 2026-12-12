/**
 * Casting from the phone (F51, ADR 0027). The cast button opens the Cast SDK's device picker; once
 * a TV is chosen the player's sound moves to it (`Player.setOutput`, ADR 0017): the Default Media
 * Receiver fetches the Jellyfin stream itself, the app's play, pause, seek, next, previous and
 * volume drive it, and the queue carries on from song to song. Stopping from the app brings the
 * song back to the phone at the same second, still playing if it was; a session that ends any other
 * way (the TV turned off, another phone took over) leaves it paused on the phone.
 *
 * The SDK and the app are handed in (`CastHost`, `CastSdkLike`) so the hand-off is tested with fakes.
 */
import { createStore } from '@renaissance/core';
import type { PlaybackSettings, Player, Track } from '@renaissance/core';
import { castPlaybackSettings, RemoteAudioPort } from '@renaissance/core/remote-audio';

import { createCastControl } from './control';
import type { CastControl, CastSessionLike } from './control';

/** Casting as the button shows it. `searched` is set once the picker was opened. */
export interface CastState {
  status: 'off' | 'connecting' | 'on';
  device: string | null;
  /** The SDK found no Chromecast or Google TV on this network (after a first search). */
  noDevices: boolean;
  searched: boolean;
}

export const castStore = createStore<CastState>({
  status: 'off',
  device: null,
  noDevices: false,
  searched: false,
});

interface Subscription {
  remove(): void;
}

interface SessionLike extends CastSessionLike {
  getCastDevice(): Promise<{ friendlyName?: string } | null>;
}

/** The part of react-native-google-cast's `CastContext` used here. */
export interface CastSdkLike {
  showCastDialog(): Promise<boolean>;
  getCastState(): Promise<string | null>;
  onCastStateChanged(listener: (state: string) => void): Subscription;
  discoveryManager: { startDiscovery(): Promise<void> };
  sessionManager: {
    endCurrentSession(stopCasting?: boolean): Promise<void>;
    getCurrentCastSession(): Promise<SessionLike | null>;
    onSessionStarting(handler: () => void): Subscription;
    onSessionStarted(handler: (session: SessionLike) => void): Subscription;
    onSessionResumed(handler: (session: SessionLike) => void): Subscription;
    onSessionStartFailed(handler: (session: unknown, error: string) => void): Subscription;
    onSessionEnded(handler: (session: unknown, error?: string) => void): Subscription;
  };
}

/** What casting needs from the app. */
export interface CastHost {
  player: Player;
  artworkUrl: (track: Track, width: number) => string | null;
  /** The phone's own playback settings; casting narrows them to what the TV plays. */
  settings: () => PlaybackSettings;
  t: (key: string, options?: Record<string, unknown>) => string;
  toast: (message: string, options?: { tone?: 'info' | 'danger' }) => void;
  debug: (message: string, error: unknown) => void;
}

interface Active {
  control: CastControl;
  port: RemoteAudioPort;
  /** The phone's own volume before casting, put back when the sound comes home. */
  localVolume: number;
}

const NO_DEVICES = 'noDevicesAvailable';
/** How long the search runs before "no TV found" may show: the SDK says none until it has looked. */
export const SEARCH_MS = 4000;

let sdk: CastSdkLike | null = null;
let host: CastHost | null = null;
let subscriptions: Subscription[] = [];
let active: Active | null = null;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

function patch(partial: Partial<CastState>): void {
  castStore.set({ ...castStore.get(), ...partial });
}

function off(): void {
  patch({ status: 'off', device: null });
}

/** Title, artist, album and the artwork for the TV's screen. */
function describe(h: CastHost, track: Track) {
  const art = h.artworkUrl(track, 512);
  return {
    title: track.title || h.t('library.untitled'),
    artist: track.artistName,
    album: track.albumTitle ?? '',
    images: art ? [art] : [],
  };
}

async function connect(h: CastHost, session: SessionLike): Promise<void> {
  if (active) return;
  const control = createCastControl(session, (error) => h.debug('cast call failed', error));
  const port = new RemoteAudioPort(control, { describe: (track) => describe(h, track) });
  const { status, volume } = h.player.snapshot;
  active = { control, port, localVolume: volume };
  // The app's volume is the TV's while casting, whichever remote changed it.
  control.onVolume((level) => {
    if (Math.abs(level - h.player.snapshot.volume) > 0.005) h.player.setVolume(level);
  });
  h.player.setOutput(
    {
      audio: port,
      // The TV fetches the stream on the home network, and plays only some codecs directly.
      network: () => 'wifi',
      settings: () => castPlaybackSettings(h.settings()),
    },
    status === 'playing' || status === 'loading',
  );
  patch({ status: 'on', device: h.t('cast.aTv') });
  let device: string | undefined;
  try {
    device = (await session.getCastDevice())?.friendlyName || undefined;
  } catch (error) {
    h.debug('cast device name', error);
  }
  if (active?.control !== control) return;
  const name = device ?? h.t('cast.aTv');
  patch({ status: 'on', device: name });
  h.toast(h.t('cast.playingOn', { device: name }));
}

/** The sound comes back to the phone; `resume` keeps it playing when it was. */
function handBack(h: CastHost, resume: boolean): void {
  const current = active;
  if (!current) return;
  active = null;
  const { player } = h;
  const wasPlaying = player.snapshot.status === 'playing' || player.snapshot.status === 'loading';
  player.setOutput(null, resume && wasPlaying);
  player.setVolume(current.localVolume);
  current.port.destroy();
  current.control.dispose();
  off();
}

/**
 * Listen to the Cast SDK once, from the first cast button shown. A session the SDK resumes (the app
 * reopened while a TV still plays) is joined paused, so the song never plays in two places.
 */
export function initCast(h: CastHost, castSdk: CastSdkLike): void {
  host = h;
  if (sdk) return;
  sdk = castSdk;
  const sm = castSdk.sessionManager;
  const join = (session: SessionLike) => {
    if (host) void connect(host, session);
  };
  subscriptions = [
    sm.onSessionStarting(() => {
      if (!active) patch({ status: 'connecting', device: null });
    }),
    sm.onSessionStarted(join),
    sm.onSessionResumed(join),
    sm.onSessionStartFailed((_session, error) => {
      if (active) return;
      off();
      host?.debug('cast start failed', error);
      host?.toast(host.t('cast.failed'), { tone: 'danger' });
    }),
    sm.onSessionEnded((_session, error) => {
      const h = host;
      if (!h) return;
      // Stopped from the app: the sound is already back and the toast said so.
      if (!active) {
        off();
        return;
      }
      handBack(h, false);
      if (error) h.debug('cast session ended', error);
      h.toast(h.t('cast.ended'));
    }),
    castSdk.onCastStateChanged((state) => patch({ noDevices: state === NO_DEVICES })),
  ];
  castSdk
    .getCastState()
    .then((state) => patch({ noDevices: state === NO_DEVICES }))
    .catch((error: unknown) => h.debug('cast state', error));
  // A session already running (the app restarted mid-cast) is joined, not left on its own.
  castSdk.sessionManager
    .getCurrentCastSession()
    .then((session) => {
      if (session) join(session);
    })
    .catch((error: unknown) => h.debug('cast session', error));
}

/** Open the SDK's device picker; choosing a TV starts the session, and the events do the rest. */
export async function startCasting(): Promise<void> {
  const castSdk = sdk;
  if (!castSdk || castStore.get().status !== 'off') return;
  if (searchTimer) clearTimeout(searchTimer);
  patch({ searched: false });
  searchTimer = setTimeout(() => {
    searchTimer = undefined;
    patch({ searched: true });
  }, SEARCH_MS);
  try {
    await castSdk.discoveryManager.startDiscovery();
    await castSdk.showCastDialog();
  } catch (error) {
    host?.debug('cast picker', error);
    host?.toast(host.t('cast.failed'), { tone: 'danger' });
  }
}

/**
 * Stop casting from the app: the song carries on here from the same second. Pressed while a TV is
 * still being joined, it gives up on that TV.
 */
export function stopCasting(): void {
  const h = host;
  const castSdk = sdk;
  if (!h || !castSdk) return;
  const end = () =>
    castSdk.sessionManager
      .endCurrentSession(true)
      .catch((error: unknown) => h.debug('cast end failed', error));
  if (!active) {
    if (castStore.get().status !== 'connecting') return;
    off();
    void end();
    return;
  }
  handBack(h, true);
  void end();
  h.toast(h.t('cast.backHere'));
}

/** For tests. */
export function resetCastForTests(): void {
  if (host && active) handBack(host, false);
  for (const sub of subscriptions) sub.remove();
  subscriptions = [];
  sdk = null;
  host = null;
  active = null;
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = undefined;
  castStore.set({ status: 'off', device: null, noDevices: false, searched: false });
}
