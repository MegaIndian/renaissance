/**
 * Casting from the web app (F51), loaded the first time the cast button is pressed. Pressing it
 * loads Google's Cast sender, opens Chrome's device picker, and once a TV is chosen moves the
 * player's sound to it: the Default Media Receiver fetches the Jellyfin stream itself, the app's
 * play, pause, seek, next and volume drive it, and the queue carries on from song to song. Stopping
 * from the app brings the song back to this device at the same spot, still playing if it was; a
 * session that ends any other way (the TV turned off, another phone took over) leaves it paused here.
 * A reload while casting rejoins the TV on its own (`rejoinCasting`) and follows the song it plays.
 *
 * Everything from the page comes in through `CastHost` (see `CastButton`), never by import.
 */
import { castPlaybackSettings, RemoteAudioPort } from '@renaissance/core/remote-audio';
import type { PlaybackSettings, Player, Store, Track } from '@renaissance/core';

import { createCastControl, isLoopback } from './control';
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
  /** The media server's address the app signed in to, which the TV fetches the stream from. */
  serverUrl: () => string | null;
  /** Kept across a reload: whether this page was casting, so the next load rejoins the TV. */
  remember: (casting: boolean) => void;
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
/** How long a reloaded page waits for the TV's session to come back before it stops trying. */
const REJOIN_MS = 10_000;
/** How long a rejoined page waits for the TV to say which song it plays. */
const ADOPT_MS = 10_000;

/** Resolves a rejoin that is waiting for the TV's session. */
let joined: (() => void) | null = null;
/**
 * Who asked for a session: a press of the button (`press`, the song here goes to the TV) or a
 * reload (`rejoin`, the TV's song comes here). A session the SDK joins by itself when neither is
 * waiting (a late auto-join) is left alone.
 */
let asking: 'press' | 'rejoin' | null = null;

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

/**
 * Casting starts, or (`rejoin`) a session that was already there comes back: after a reload the TV
 * is the truth, so nothing here plays and the queue follows the song the TV says it plays.
 */
function connect(h: CastHost, sdk: CastSdk, ctx: CastContextLike, rejoin = false): void {
  if (active) return;
  const control = createCastControl(sdk, ctx);
  const port = new RemoteAudioPort(control, { describe: (track) => describe(h, track) });
  const { status, volume } = h.player.snapshot;
  active = { control, port, localVolume: volume };
  // The slider shows the TV's volume while casting, whichever remote changed it, from the moment
  // the TV says it; setting it sends it to the TV, whose report of it must not set it again. Until
  // the TV has said it, nothing is sent (`CastControl.setVolume`).
  let following = false;
  const showTvVolume = (level: number): void => {
    if (following || Math.abs(level - h.player.snapshot.volume) <= 0.005) return;
    following = true;
    try {
      h.player.setVolume(level);
    } finally {
      following = false;
    }
  };
  control.onVolume(showTvVolume);
  const resume = !rejoin && (status === 'playing' || status === 'loading');
  h.player.setOutput(
    {
      audio: port,
      // The TV fetches the stream from the server on the home network, and plays only some codecs.
      remote: true,
      network: () => 'wifi',
      settings: () => castPlaybackSettings(h.settings()),
    },
    resume,
  );
  const tvVolume = control.volume();
  if (tvVolume !== null) showTvVolume(tvVolume);
  if (rejoin) follow(h, control);
  h.remember(true);
  const device = ctx.getCurrentSession()?.getCastDevice().friendlyName || h.t('cast.aTv');
  h.state.set({ status: 'on', device });
  // What the TV does now: plays the song, holds it paused until Play, or waits for one.
  const said = rejoin
    ? 'cast.rejoined'
    : resume
      ? 'cast.playingOn'
      : currentSong(h)
        ? 'cast.pausedOn'
        : 'cast.readyOn';
  h.toast(h.t(said, { device }));
  joined?.();
}

/** Whether the queue has a song at its current place. */
function currentSong(h: CastHost): boolean {
  const { queue } = h.player.snapshot;
  return queue.items[queue.index] !== undefined;
}

/**
 * The queue moves to the song the TV plays, at its spot, as soon as the TV says what that is (at
 * once, or with its first report). A song this queue does not hold leaves the queue as it is.
 */
function follow(h: CastHost, control: CastControl): void {
  let done = false;
  const tryNow = (): void => {
    if (done || active?.control !== control) return;
    const now = control.current?.();
    // Between songs, or a song this queue does not hold: the TV's next report may be one it does.
    if (!now || !h.player.adopt(now)) return;
    done = true;
    stop();
    clearTimeout(timer);
  };
  const stop = control.on(tryNow);
  const timer = setTimeout(() => {
    done = true;
    stop();
  }, ADOPT_MS);
  tryNow();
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
  h.remember(false);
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
    if (sessionState === SessionState.SESSION_STARTED) {
      if (asking) connect(host, sdk, ctx, asking === 'rejoin');
    } else if (sessionState === SessionState.SESSION_RESUMED) {
      if (asking === 'press') connect(host, sdk, ctx);
      else if (asking === 'rejoin' && !playingHere(host)) connect(host, sdk, ctx, true);
    } else if (sessionState === SessionState.SESSION_ENDED && active) {
      handBack(host, false);
      host.toast(host.t('cast.ended'));
    }
  });
  context = ctx;
  return ctx;
}

/** A song playing on this device's own output: a reload's rejoin must not take it away. */
function playingHere(h: CastHost): boolean {
  const { status } = h.player.snapshot;
  return h.player.onDevice && (status === 'playing' || status === 'loading');
}

/** Load the SDK if needed, open the device picker, and cast to the TV chosen. */
export async function startCasting(h: CastHost): Promise<void> {
  if (h.state.get().status !== 'off') return;
  // The TV fetches the stream itself: on the TV, `localhost` is the TV.
  const server = h.serverUrl();
  if (server && isLoopback(server)) {
    h.toast(h.t('cast.localhost'), { tone: 'danger' });
    return;
  }
  host = h;
  asking = 'press';
  joined?.();
  h.state.set({ status: 'connecting', device: null });
  try {
    const sdk = await loadCastSdk();
    const ctx = setUp(sdk);
    // This site's session already on a TV (another tab): the SDK joins it, and the song here goes.
    if (!active && ctx.getCurrentSession()) connect(h, sdk, ctx);
    if (!active) await ctx.requestSession();
    // The session event normally connects first; an SDK that resolves before it still casts.
    if (!active && ctx.getCurrentSession()) connect(h, sdk, ctx);
  } catch (error) {
    // Closing the picker rejects with "cancel": nothing to say.
    if (error !== 'cancel') {
      h.debug('cast failed', error);
      h.toast(h.t('cast.failed'), { tone: 'danger' });
    }
  } finally {
    if (asking === 'press') asking = null;
    if (!active) h.state.set(OFF);
  }
}

/**
 * After a reload while casting: load the SDK, which joins this site's session on the TV by itself
 * (origin-scoped auto-join), and follow what the TV plays. Nothing plays here meanwhile; no
 * session within a few seconds (the TV was turned off) and casting is forgotten.
 */
export async function rejoinCasting(h: CastHost): Promise<void> {
  if (h.state.get().status !== 'off' || asking) return;
  host = h;
  asking = 'rejoin';
  // The button stays free meanwhile: a press picks a TV instead, and this rejoin stops waiting.
  try {
    const sdk = await loadCastSdk();
    if (asking !== 'rejoin') return;
    // A song started here meanwhile wins: casting is forgotten.
    if (playingHere(h)) return;
    const ctx = setUp(sdk);
    if (!active && ctx.getCurrentSession()) connect(h, sdk, ctx, true);
    if (!active && asking === 'rejoin') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, REJOIN_MS);
        joined = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } catch (error) {
    h.debug('cast rejoin failed', error);
  } finally {
    joined = null;
    if (asking === 'rejoin') {
      asking = null;
      if (!active) h.remember(false);
    }
  }
}

/** Signed out: the TV stops, nothing comes back here, and the next load does not rejoin. */
export function endCasting(): void {
  const h = host;
  if (!h) return;
  handBack(h, false);
  h.remember(false);
  try {
    context?.endCurrentSession(true);
  } catch (error) {
    h.debug('cast end failed', error);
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
  joined = null;
  asking = null;
}
