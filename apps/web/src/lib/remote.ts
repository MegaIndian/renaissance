/**
 * Play on another Jellyfin app (F57, ADR 0030): the web glue around core's `RemoteControl`. Loaded
 * with the player bar's "Play on…" button, off the first paint.
 *
 * - One control per signed-in user, rebuilt when the user changes; it lists the user's controllable
 *   sessions slowly while the tab is visible, quickly while one is controlled.
 * - `playOn` sends the queue and position, pauses here and flips the bar into remote mode.
 * - While remote, a song started here goes to the other app instead (the local player is paused).
 * - `playHere` pauses the other app and picks up here at its song and position.
 */
import { jumpTo, playNext } from '@renaissance/core';
import type { JellyfinAdapter, QueueState, Session, Track } from '@renaissance/core';
import { RemoteControl } from '@renaissance/core/remote-sessions';
import type {
  HandBack,
  RemoteItem,
  RemoteRequest,
  RemoteSession,
  RemoteTransport,
} from '@renaissance/core/remote-sessions';

import { getPlayer } from './player';
import { remoteModeStore } from './remote-mode';
import { deviceId, sessionStore } from './session';

const TIMEOUT_MS = 10_000;

/** Sessions API calls with this session's token, straight to the server. */
export function transportFor(
  adapter: JellyfinAdapter,
  session: Session,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): RemoteTransport {
  return async (request: RemoteRequest) => {
    const url = new URL(`${adapter.server.url}${request.path}`);
    for (const [key, value] of Object.entries(request.params ?? {})) {
      url.searchParams.set(key, value);
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: adapter.authorizationHeader(session.token),
    };
    const init: RequestInit = { method: request.method, headers };
    if (request.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(request.body);
    }
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(TIMEOUT_MS);
    }
    const response = await fetchImpl(url, init);
    if (!response.ok) throw new Error(`${request.path}: HTTP ${response.status}`);
    const text = await response.text();
    return text ? (JSON.parse(text) as unknown) : undefined;
  };
}

let control: RemoteControl | null = null;
let controlKey: string | null = null;
let following: (() => void) | null = null;
/** Set while this module itself moves the local player, so the follower does not forward it. */
let handing = false;

function visible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

/** The control for the signed-in user, built on first use; null when signed out. */
export function remoteControl(): RemoteControl | null {
  const { status, session, adapter } = sessionStore.get();
  const key = status === 'signedIn' && session ? `${session.server.id}:${session.userId}` : null;
  if (key === controlKey) return control;
  control?.dispose();
  remoteModeStore.set(false);
  control = null;
  controlKey = key;
  if (key && session && adapter) {
    control = new RemoteControl({
      transport: transportFor(adapter, session),
      userId: session.userId,
      ownDeviceId: deviceId(),
      visible,
    });
    control.watch();
  }
  return control;
}

/** Follow sign-outs and the local player; once per page. */
export function startRemote(): void {
  if (following) return;
  const offSession = sessionStore.subscribe(() => {
    remoteControl();
  });
  const offPlayer = getPlayer().subscribe((snapshot) => {
    if (handing || !remoteModeStore.get()) return;
    if (snapshot.status !== 'playing' && snapshot.status !== 'loading') return;
    // A song started here while another app plays: it goes there instead.
    const target = control?.state.target;
    const known = control?.state.sessions.find((s) => s.id === target?.id);
    if (!control || !target) return;
    const queue = snapshot.queue;
    handing = true;
    getPlayer().pause();
    handing = false;
    const track = queue.items[queue.index];
    void control
      .start(
        known ?? stub(target),
        queue.items.map((t) => t.id),
        queue.index,
        0,
        track && shownItem(track),
      )
      .catch(() => undefined);
  });
  following = () => {
    offSession();
    offPlayer();
  };
}

/** A local song as the remote bar shows it until the other app reports. */
function shownItem(track: Track): RemoteItem {
  return {
    id: track.id,
    title: track.title,
    artist: track.artistName,
    album: track.albumTitle ?? '',
    duration: track.duration,
    imageId: track.imageId ?? null,
  };
}

function stub(target: { id: string; deviceName: string }): RemoteSession {
  return {
    id: target.id,
    deviceId: '',
    deviceName: target.deviceName,
    client: '',
    nowPlaying: null,
    position: 0,
    paused: true,
    volume: null,
    muted: false,
    commands: [],
  };
}

/** Send the queue to `target` from where this app is, then pause here. Rejects when it is not reached. */
export async function playOn(target: RemoteSession): Promise<void> {
  const remote = remoteControl();
  if (!remote) throw new Error('signed out');
  const player = getPlayer();
  const { queue, position } = player.snapshot;
  const track = queue.items[queue.index];
  await remote.start(
    target,
    queue.items.map((t) => t.id),
    queue.index,
    position,
    track && shownItem(track),
  );
  handing = true;
  player.pause();
  handing = false;
  remoteModeStore.set(true);
}

/** Where the local queue picks up for a hand-back plan; exported for tests. */
export async function applyHandBack(
  plan: HandBack,
  load: (itemId: string) => Promise<QueueState['items'][number]>,
): Promise<void> {
  const player = getPlayer();
  const queue = player.snapshot.queue;
  handing = true;
  try {
    if (plan.kind === 'queue') {
      player.restore(jumpTo(queue, plan.index), plan.position);
    } else if (plan.kind === 'item') {
      const track = await load(plan.itemId);
      const withIt = playNext(queue, [track]);
      player.restore(
        withIt.index < 0
          ? withIt
          : jumpTo(withIt, Math.min(withIt.index + 1, withIt.items.length - 1)),
        plan.position,
      );
    }
    await player.play();
  } finally {
    handing = false;
  }
}

/**
 * Stop controlling. `here` picks up in this app at the other app's song and position (and pauses
 * it); otherwise the other app keeps playing and this one stays paused.
 */
export async function release(here: boolean): Promise<void> {
  const remote = control;
  if (!remote) {
    remoteModeStore.set(false);
    return;
  }
  const ids = getPlayer().snapshot.queue.items.map((t) => t.id);
  const plan = await remote.release(ids, { pauseRemote: here });
  remoteModeStore.set(false);
  if (!here) return;
  const { session, adapter } = sessionStore.get();
  await applyHandBack(plan, async (itemId) => {
    if (!session || !adapter) throw new Error('signed out');
    return adapter.library(session).track(itemId);
  });
}

/** For tests: drop the control and the followers. */
export function resetRemoteForTests(): void {
  control?.dispose();
  control = null;
  controlKey = null;
  following?.();
  following = null;
  handing = false;
  remoteModeStore.set(false);
}
