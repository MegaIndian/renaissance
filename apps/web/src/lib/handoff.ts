/**
 * Picking up on another device. Whatever this device plays is kept on the hub (`/now-playing`):
 * the whole queue when it takes over or the queue changes, the second and play state as they
 * change and every 15 s while playing, and once more as the page closes. Pressing Play here takes
 * the session: the user's other open devices hear of it on `/events`, pause, and line up on the
 * same song and second. A device opened, refreshed or brought back to the front first asks the hub
 * and starts from whatever was played last anywhere, paused if another device is the one playing.
 */
import { current as currentTrack } from '@renaissance/core';
import type { HubClient, HubEvent, NowPlaying, Track } from '@renaissance/core';

import { hubStore, onNowPlayingEvent } from './hub';
import { i18n } from './i18n';
import { libraryStore } from './library';
import { swallow } from './log';
import { cancelResume, getPlayer, queueFromRecord, queueRecord, setAfterRestore } from './player';
import type { RestoreOutcome } from './player';
import { sessionStore } from './session';
import { toast } from './toast';

const DEVICE_KEY = 'renaissance.device';
/** While playing, the second is sent this often: what another device starts from at worst. */
export const TICK_MS = 15_000;
/** A queue edit is sent once the edits stop for this long (adding several songs is one send). */
const QUEUE_DEBOUNCE_MS = 800;
/** How long a refresh waits for the hub before it plays on from this device's own copy. */
const ASK_TIMEOUT_MS = 2_500;

let memoryDevice: string | null = null;

/** A random id for this browser, kept across visits. */
export function deviceId(): string {
  try {
    const saved = localStorage.getItem(DEVICE_KEY);
    if (saved) return saved;
  } catch {
    /* falls back to one for this page */
  }
  if (!memoryDevice) {
    memoryDevice =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  try {
    localStorage.setItem(DEVICE_KEY, memoryDevice);
  } catch {
    /* this page only */
  }
  return memoryDevice;
}

/** What another device calls this one: "iPhone", "Mac", "Windows". */
export function deviceName(
  agent = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): string {
  if (/iPhone/.test(agent)) return 'iPhone';
  if (/iPad/.test(agent)) return 'iPad';
  if (/Android/.test(agent)) return 'Android';
  if (/Macintosh|Mac OS X/.test(agent)) return 'Mac';
  if (/Windows/.test(agent)) return 'Windows';
  if (/Linux|CrOS/.test(agent)) return 'Linux';
  return 'another device';
}

type Remote = { state: NowPlaying; receivedAt: number };

interface HandoffState {
  /** The user whose restore is done: nothing is sent before, so the restore is never sent as a change. */
  readyFor: string | null;
  /** The device that holds the session, as last heard from the hub. */
  owner: string | null;
  remote: Remote | null;
  /** Set while another device's state is put on this player: those changes are not sent back. */
  applying: boolean;
  leaving: boolean;
}

const state: HandoffState = {
  readyFor: null,
  owner: null,
  remote: null,
  applying: false,
  leaving: false,
};

function client(): HubClient | null {
  const { client: c, status } = hubStore.get();
  return c && status !== 'unauthorized' ? c : null;
}

const isPlaying = (status: string): boolean => status === 'playing' || status === 'loading';

/** The second another device is at now: its last one, plus the time since if it was playing. */
function remotePosition(remote: Remote, now = Date.now()): number {
  const { state: s, receivedAt } = remote;
  return s.playing ? s.position + Math.max(0, now - receivedAt) / 1000 : s.position;
}

function lookup(): (id: string) => Track | undefined {
  const byId = new Map(libraryStore.get().snapshot.tracks.map((t) => [t.id, t]));
  return (id) => byId.get(id);
}

/** Put another device's song and second on this player, paused. False when its songs are not here. */
function apply(remote: Remote): boolean {
  const p = getPlayer();
  const rehydrated = queueFromRecord(remote.state.queue, lookup());
  if (!rehydrated) return false;
  const { queue, currentKept } = rehydrated;
  const track = currentTrack(queue);
  const duration = track?.duration ?? 0;
  let position = currentKept ? remotePosition(remote) : 0;
  if (duration > 0) position = Math.min(position, Math.max(0, duration - 1));
  state.applying = true;
  try {
    if (isPlaying(p.snapshot.status)) p.pause();
    const same =
      currentTrack(p.snapshot.queue)?.id === track?.id &&
      p.snapshot.queue.items.length === queue.items.length &&
      p.snapshot.queue.items.every((t, i) => t.id === queue.items[i]?.id);
    if (same) {
      if (Math.abs(p.snapshot.position - position) > 1) p.seek(position);
    } else {
      p.restore(queue, position);
    }
  } finally {
    state.applying = false;
  }
  return true;
}

function sendState(): void {
  const c = client();
  const userId = state.readyFor;
  if (!c || !userId) return;
  const p = getPlayer();
  if (!p.snapshot.queue.items.length) return;
  const me = deviceId();
  state.owner = me;
  void c
    .setNowPlaying({
      device: me,
      deviceName: deviceName(),
      queue: queueRecord(p.snapshot.queue),
      position: Math.floor(p.snapshot.position),
      playing: isPlaying(p.snapshot.status),
    })
    .catch(swallow('now playing send'));
}

function sendPosition(keepalive = false): void {
  const c = client();
  if (!c || !state.readyFor || state.owner !== deviceId()) return;
  const p = getPlayer();
  if (!p.snapshot.queue.items.length) return;
  const playing = isPlaying(p.snapshot.status);
  void c
    .nowPlayingPosition(
      { device: deviceId(), position: Math.floor(p.snapshot.position), playing },
      keepalive,
    )
    .then((held) => {
      // Another device took over and this one missed the word: stop and line up with it.
      if (!held && !keepalive) void catchUp();
    })
    .catch(swallow('now playing position'));
}

let asking: Promise<void> | null = null;

/** Ask the hub what was played last; another device's state is lined up here, paused. */
function catchUp(): Promise<void> {
  const c = client();
  if (!c || !state.readyFor) return Promise.resolve();
  if (asking) return asking;
  asking = c
    .nowPlaying()
    .then((remote) => {
      if (!remote) return;
      const received = { state: remote, receivedAt: Date.now() - remote.age };
      if (remote.device === deviceId()) {
        state.owner = remote.device;
        return;
      }
      state.owner = remote.device;
      state.remote = received;
      const wasPlayingHere = isPlaying(getPlayer().snapshot.status);
      if (apply(received) && wasPlayingHere) pausedHereToast(remote);
    })
    .catch(swallow('now playing catch-up'))
    .finally(() => {
      asking = null;
    });
  return asking;
}

function pausedHereToast(remote: NowPlaying): void {
  toast(i18n.t('queue.playingElsewhere', { device: remote.deviceName ?? deviceName('') }));
}

type NowPlayingEvent = Extract<HubEvent, { type: 'now-playing' | 'now-playing-position' }>;

/** Another device took over, changed the queue, moved on or paused. */
export function onEvent(event: NowPlayingEvent): void {
  const me = deviceId();
  if (event.type === 'now-playing') {
    state.owner = event.state.device;
    if (event.state.device === me) return; // this device's own send
    const remote = { state: event.state, receivedAt: Date.now() - event.state.age };
    state.remote = remote;
    if (!state.readyFor) return;
    const wasPlayingHere = isPlaying(getPlayer().snapshot.status);
    if (apply(remote) && wasPlayingHere) pausedHereToast(event.state);
    return;
  }
  if (event.device === me || event.device !== state.owner || !state.remote) return;
  state.remote = {
    state: { ...state.remote.state, position: event.position, playing: event.playing, age: 0 },
    receivedAt: Date.now(),
  };
  if (!state.readyFor) return;
  const p = getPlayer();
  if (isPlaying(p.snapshot.status)) {
    // Both playing: the other one pressed Play later, so it holds the session.
    if (event.playing) apply(state.remote);
    return;
  }
  apply(state.remote);
}

/** After the restore: another device's newer state wins; otherwise this one plays on as it was. */
export function decide(outcome: RestoreOutcome): void {
  const finish = (): void => {
    state.readyFor = outcome.userId;
  };
  const c = client();
  if (!c || outcome.inUse) {
    finish();
    outcome.resume?.();
    return;
  }
  let settled = false;
  const fallback = setTimeout(() => {
    if (settled) return;
    settled = true;
    finish();
    outcome.resume?.(); // the hub is slow or away: carry on from this device's own copy
  }, ASK_TIMEOUT_MS);
  void c
    .nowPlaying()
    .catch(() => undefined)
    .then((remote) => {
      if (settled) return;
      settled = true;
      clearTimeout(fallback);
      if (sessionStore.get().session?.userId !== outcome.userId) return;
      finish();
      if (remote) state.owner = remote.device;
      if (remote && remote.device !== deviceId()) {
        const received = { state: remote, receivedAt: Date.now() - remote.age };
        state.remote = received;
        if (apply(received)) {
          cancelResume();
          return;
        }
      }
      outcome.resume?.();
    });
}

let started = false;
const cleanups: Array<() => void> = [];

/** Wires the hand-off for the life of the page; call before the queue is restored. */
export function startHandoff(): () => void {
  if (started) return stopHandoff;
  started = true;
  setAfterRestore(decide);
  onNowPlayingEvent(onEvent);
  const p = getPlayer();
  let lastQueue = p.snapshot.queue;
  let lastPlaying = isPlaying(p.snapshot.status);
  let queueTimer: ReturnType<typeof setTimeout> | undefined;
  cleanups.push(
    p.subscribe((snapshot) => {
      const playing = isPlaying(snapshot.status);
      const queueChanged = snapshot.queue !== lastQueue;
      const playChanged = playing !== lastPlaying && snapshot.status !== 'error';
      lastQueue = snapshot.queue;
      if (snapshot.status !== 'error') lastPlaying = playing;
      if (!state.readyFor || state.applying || state.leaving) return;
      if (sessionStore.get().session?.userId !== state.readyFor) return;
      const me = deviceId();
      if (playChanged && playing && state.owner !== me) {
        // Play pressed here while another device held the session: start from where it is now.
        const remote = state.remote;
        if (remote && remote.state.device === state.owner && !queueChanged) {
          const position = remotePosition(remote);
          if (Math.abs(position - snapshot.position) > 1.5) p.seek(position);
        }
        if (queueTimer) clearTimeout(queueTimer);
        queueTimer = undefined;
        sendState();
        return;
      }
      if (queueChanged) {
        if (queueTimer) clearTimeout(queueTimer);
        queueTimer = setTimeout(() => {
          queueTimer = undefined;
          sendState();
        }, QUEUE_DEBOUNCE_MS);
        return;
      }
      if (playChanged) sendPosition();
    }),
  );
  const tick = setInterval(() => {
    if (isPlaying(getPlayer().snapshot.status)) sendPosition();
  }, TICK_MS);
  cleanups.push(() => clearInterval(tick));
  if (typeof window !== 'undefined') {
    const on = (target: EventTarget, type: string, handler: () => void): void => {
      target.addEventListener(type, handler);
      cleanups.push(() => target.removeEventListener(type, handler));
    };
    on(window, 'pagehide', () => {
      if (queueTimer) {
        clearTimeout(queueTimer);
        queueTimer = undefined;
      }
      sendPosition(true);
      state.leaving = true;
    });
    on(window, 'pageshow', () => {
      state.leaving = false;
    });
    // Back to this device: a phone's stream sleeps in the background, so ask what happened meanwhile.
    on(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible' && !isPlaying(getPlayer().snapshot.status))
        void catchUp();
    });
  }
  // A new sign-in starts over: the restore for that user decides again.
  let lastUser = sessionStore.get().session?.userId;
  cleanups.push(
    sessionStore.subscribe((s) => {
      const userId = s.session?.userId;
      if (userId === lastUser) return;
      lastUser = userId;
      state.readyFor = null;
      state.owner = null;
      state.remote = null;
    }),
  );
  return stopHandoff;
}

export function stopHandoff(): void {
  while (cleanups.length) cleanups.pop()?.();
  setAfterRestore(null);
  onNowPlayingEvent(null);
  started = false;
  state.readyFor = null;
  state.owner = null;
  state.remote = null;
  state.applying = false;
  state.leaving = false;
}
