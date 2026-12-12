/**
 * Casting from the web app (F51), loaded the first time the cast button is pressed. Pressing it
 * loads Google's Cast sender, opens Chrome's device picker, and once a TV is chosen moves the
 * player's sound to it: the Default Media Receiver fetches the Jellyfin stream itself, the app's
 * play, pause, seek, next and volume drive it, and the queue carries on from song to song. Stopping
 * from the app brings the song back to this device at the same spot, still playing if it was; a
 * session that ends any other way (the TV turned off, another phone took over) leaves it paused here.
 *
 * Everything from the page comes in through `CastHost` (see `CastButton`), never by import.
 */
import { castPlaybackSettings, RemoteAudioPort } from '@renaissance/core/remote-audio';
import type { PlaybackSettings, Player, Store, Track } from '@renaissance/core';

import { createCastControl } from './control';
import type { CastControl } from './control';
import { loadCastSdk } from './sdk';
import type { CastContextLike, CastSdk } from './sdk';
import type { CastState } from './state';

export interface CastHost {
  player: Player;
  state: Store<CastState>;
  artworkUrl: (track: Track, width: number) => string | null;
  /** The device's own playback settings; casting narrows them to what the TV plays. */
  settings: () => PlaybackSettings;
  t: (key: string, options?: Record<string, unknown>) => string;
  toast: (message: string, options?: { tone?: 'info' | 'danger' }) => void;
  debug: (message: string, error: unknown) => void;
}

interface Active {
  control: CastControl;
  port: RemoteAudioPort;
  /** The device's own volume before casting, put back when the sound comes home. */
  localVolume: number;
}

let host: CastHost | null = null;
let context: CastContextLike | null = null;
let active: Active | null = null;

const OFF: CastState = { status: 'off', device: null };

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

function connect(h: CastHost, sdk: CastSdk, ctx: CastContextLike): void {
  if (active) return;
  const control = createCastControl(sdk, ctx);
  const port = new RemoteAudioPort(control, { describe: (track) => describe(h, track) });
  const { status, volume } = h.player.snapshot;
  active = { control, port, localVolume: volume };
  // The slider shows the TV's volume while casting, whichever remote changed it.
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
  const device = ctx.getCurrentSession()?.getCastDevice().friendlyName || h.t('cast.aTv');
  h.state.set({ status: 'on', device });
  h.toast(h.t('cast.playingOn', { device }));
}

/** The sound comes back to this device; `resume` keeps it playing when it was. */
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
  h.state.set(OFF);
}

function setUp(sdk: CastSdk): CastContextLike {
  if (context) return context;
  const ctx = sdk.framework.CastContext.getInstance();
  ctx.setOptions({
    receiverApplicationId: sdk.chromeCast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
    autoJoinPolicy: sdk.chromeCast.AutoJoinPolicy.ORIGIN_SCOPED,
  });
  const { SessionState, CastContextEventType } = sdk.framework;
  ctx.addEventListener(CastContextEventType.SESSION_STATE_CHANGED, ({ sessionState }) => {
    if (!host) return;
    if (
      sessionState === SessionState.SESSION_STARTED ||
      sessionState === SessionState.SESSION_RESUMED
    ) {
      connect(host, sdk, ctx);
    } else if (sessionState === SessionState.SESSION_ENDED && active) {
      handBack(host, false);
      host.toast(host.t('cast.ended'));
    }
  });
  context = ctx;
  return ctx;
}

/** Load the SDK if needed, open the device picker, and cast to the TV chosen. */
export async function startCasting(h: CastHost): Promise<void> {
  if (h.state.get().status !== 'off') return;
  host = h;
  h.state.set({ status: 'connecting', device: null });
  try {
    const sdk = await loadCastSdk();
    const ctx = setUp(sdk);
    await ctx.requestSession();
    // The session event normally connects first; an SDK that resolves before it still casts.
    if (!active && ctx.getCurrentSession()) connect(h, sdk, ctx);
  } catch (error) {
    // Closing the picker rejects with "cancel": nothing to say.
    if (error !== 'cancel') {
      h.debug('cast failed', error);
      h.toast(h.t('cast.failed'), { tone: 'danger' });
    }
  } finally {
    if (!active) h.state.set(OFF);
  }
}

/** Stop casting from the app: the song carries on here from the same spot. */
export function stopCasting(): void {
  const h = host;
  if (!h) return;
  handBack(h, true);
  try {
    context?.endCurrentSession(true);
  } catch (error) {
    h.debug('cast end failed', error);
  }
  h.toast(h.t('cast.backHere'));
}

/** For tests. */
export function resetCastForTests(): void {
  if (host && active) handBack(host, false);
  host?.state.set(OFF);
  host = null;
  active = null;
  context = null;
}
