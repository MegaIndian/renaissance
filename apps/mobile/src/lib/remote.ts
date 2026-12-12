/**
 * Remote controls (F25): the lock screen, Control Center, the Android media notification, and
 * headphone or Bluetooth buttons all arrive as RNTP remote events, and each one drives core's
 * Player the way the app's own buttons do. The OS maps the gestures: a single press is play/pause,
 * and on iOS (AirPods, wired EarPods) a double press is Next and a triple press is Previous; an
 * Android headset sends Next on a double press where its media session maps one.
 *
 * Interruptions (a call, Siri, another app taking the audio) arrive as `remote-duck`. This decides
 * the resume: only a song that was playing when the interruption began plays again, so a song
 * paused by hand stays paused. The native player may report its own pause before `remote-duck`
 * arrives, so "was playing" is read from the last moment the player was seen moving, not from its
 * status at that instant.
 */
import TrackPlayer, { Event } from 'react-native-track-player';
import type { RemoteDuckEvent, RemoteSeekEvent } from 'react-native-track-player';

interface Status {
  status: string;
}

/** The part of core's Player the remote controls drive. */
export interface RemoteTarget {
  readonly snapshot: Status;
  subscribe(listener: (snapshot: Status) => void): () => void;
  play(): Promise<void>;
  pause(): void;
  next(): void;
  previous(): void;
  seek(seconds: number): void;
}

type Handlers = Partial<Record<Event, (payload: never) => void>>;

/** How recently the player must have been moving for an interruption to count as pausing it. */
export const INTERRUPTION_WINDOW_MS = 2000;

const isMoving = (s: Status) => s.status === 'playing' || s.status === 'loading';

/**
 * The remote event → player mapping, as plain functions (tested without the native player).
 * `stop` ends the watch on the player's status.
 */
export function remoteHandlers(
  target: RemoteTarget,
  now: () => number = Date.now,
): { handlers: Handlers; stop: () => void } {
  /** Set while an interruption holds a song that was playing when it began. */
  let interrupted = false;
  let movingAt = isMoving(target.snapshot) ? now() : -Infinity;
  const stop = target.subscribe((snapshot) => {
    if (isMoving(snapshot)) movingAt = now();
  });
  const wasPlaying = () => isMoving(target.snapshot) || now() - movingAt <= INTERRUPTION_WINDOW_MS;

  const handlers: Handlers = {
    [Event.RemotePlay]: () => {
      interrupted = false;
      void target.play();
    },
    // iOS sends Pause for a headset press whenever its native player is not paused (also when it
    // is idle or ready after a restore): a press on a song that is not moving starts it, unless an
    // interruption holds it (then Pause keeps it paused after the call).
    [Event.RemotePause]: () => {
      const held = interrupted;
      interrupted = false;
      if (held || isMoving(target.snapshot)) target.pause();
      else void target.play();
    },
    [Event.RemoteStop]: () => {
      interrupted = false;
      target.pause();
    },
    [Event.RemoteNext]: () => target.next(),
    [Event.RemotePrevious]: () => target.previous(),
    [Event.RemoteSeek]: (e: RemoteSeekEvent) => {
      if (Number.isFinite(e.position)) target.seek(e.position);
    },
    [Event.RemoteDuck]: (e: RemoteDuckEvent) => {
      if (e.paused) {
        // A second "paused" during the same interruption keeps what the first one found.
        if (e.permanent) interrupted = false;
        else if (!interrupted) interrupted = wasPlaying();
        target.pause();
        return;
      }
      if (!interrupted) return;
      interrupted = false;
      void target.play();
    },
  };
  return { handlers, stop };
}

let detach: (() => void) | null = null;

/**
 * Listen to RNTP's remote events for this target. Called from the playback service, which RNTP may
 * start more than once (an Android service restart): the earlier listeners are removed first.
 */
export function attachRemoteControls(target: RemoteTarget): () => void {
  detach?.();
  const { handlers, stop } = remoteHandlers(target);
  const subscriptions = Object.entries(handlers).map(([event, handler]) =>
    TrackPlayer.addEventListener(event as Event, handler as (payload: unknown) => void),
  );
  const remove = () => {
    stop();
    for (const sub of subscriptions) sub.remove();
    if (detach === remove) detach = null;
  };
  detach = remove;
  return remove;
}
