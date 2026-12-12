/**
 * Remote controls (F25): the lock screen, Control Center, the Android media notification, and
 * headphone or Bluetooth buttons all arrive as RNTP remote events, and each one drives core's
 * Player the way the app's own buttons do. The OS maps the gestures: a single press toggles play,
 * a double press is Next and a triple press is Previous (iOS and most Android headsets).
 *
 * Interruptions (a call, Siri, another app taking the audio) arrive as `remote-duck`. RNTP pauses
 * and resumes the native player itself (`autoHandleInterruptions`); this keeps core's state in step
 * and resumes only what the interruption paused, so a song paused by hand stays paused.
 */
import TrackPlayer, { Event } from 'react-native-track-player';
import type { RemoteDuckEvent, RemoteSeekEvent } from 'react-native-track-player';

/** The part of core's Player the remote controls drive. */
export interface RemoteTarget {
  readonly snapshot: { status: string };
  play(): Promise<void>;
  pause(): void;
  next(): void;
  previous(): void;
  seek(seconds: number): void;
}

type Handlers = Partial<Record<Event, (payload: never) => void>>;

function isMoving(target: RemoteTarget): boolean {
  return target.snapshot.status === 'playing' || target.snapshot.status === 'loading';
}

/** The remote event → player mapping, as plain functions (tested without the native player). */
export function remoteHandlers(target: RemoteTarget): Handlers {
  /** Set while an interruption holds a song that was playing when it began. */
  let interrupted = false;
  return {
    [Event.RemotePlay]: () => {
      interrupted = false;
      void target.play();
    },
    [Event.RemotePause]: () => {
      interrupted = false;
      target.pause();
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
        // A second "paused" during the same interruption (or the permanent end) keeps the flag.
        if (!interrupted && isMoving(target)) interrupted = true;
        if (e.permanent) interrupted = false;
        target.pause();
        return;
      }
      if (!interrupted) return;
      interrupted = false;
      void target.play();
    },
  };
}

let detach: (() => void) | null = null;

/**
 * Listen to RNTP's remote events for this target. Called from the playback service, which RNTP may
 * start more than once (an Android service restart): the earlier listeners are removed first.
 */
export function attachRemoteControls(target: RemoteTarget): () => void {
  detach?.();
  const subscriptions = Object.entries(remoteHandlers(target)).map(([event, handler]) =>
    TrackPlayer.addEventListener(event as Event, handler as (payload: unknown) => void),
  );
  const remove = () => {
    for (const sub of subscriptions) sub.remove();
    if (detach === remove) detach = null;
  };
  detach = remove;
  return remove;
}
