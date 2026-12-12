/**
 * Offline mode (Q19, F36): the app is offline when the person turned offline mode on (kept in this
 * browser) or when the media server cannot be reached. Offline, only downloaded songs play, the
 * library shows what is downloaded, and nothing is asked of the server. The shell holds only this
 * state; checking whether the server answers again, the banner and keeping the screens on the device
 * are their own chunk (`offline-watch.ts`), loaded when first needed.
 */
import { createStore } from '@renaissance/core';
import { useSyncExternalStore } from 'react';

export interface OfflineState {
  /** The person turned offline mode on. */
  manual: boolean;
  /** The browser has no network, or the server did not answer the last check. */
  unreachable: boolean;
}

const MANUAL_KEY = 'renaissance.offline';

function storedManual(): boolean {
  try {
    return localStorage.getItem(MANUAL_KEY) === '1';
  } catch {
    return false;
  }
}

export const offlineStore = createStore<OfflineState>({
  manual: storedManual(),
  unreachable: typeof navigator !== 'undefined' && navigator.onLine === false,
});

export function isOffline(state: OfflineState = offlineStore.get()): boolean {
  return state.manual || state.unreachable;
}

/** True while offline; re-renders when that changes. */
export function useOffline(): boolean {
  return useSyncExternalStore(offlineStore.subscribe, () => isOffline());
}

/**
 * Why a control that needs the server is off while offline, for its tooltip. The banner's chunk
 * brings the words (`downloads`) and sets it, so the shell carries no string of its own for it.
 */
export const offlineHint = createStore('');

/** Offline: the tooltip for a control that needs the server ('' until its words load). Online: null. */
export function useOfflineHint(): string | null {
  const offline = useOffline();
  const hint = useSyncExternalStore(offlineHint.subscribe, offlineHint.get);
  return offline ? hint : null;
}

/** The offline state itself, for the banner and Settings. */
export function useOfflineState(): OfflineState {
  return useSyncExternalStore(offlineStore.subscribe, offlineStore.get);
}

export function setOfflineMode(on: boolean): void {
  try {
    if (on) localStorage.setItem(MANUAL_KEY, '1');
    else localStorage.removeItem(MANUAL_KEY);
  } catch {
    /* this visit only */
  }
  offlineStore.set((s) => ({ ...s, manual: on }));
  // Back on: find out at once whether the server answers.
  if (!on) checkServer();
}

let answers = 0;

/** How many answers the server has given this visit: a check that fails after one counts for nothing. */
export const answerCount = (): number => answers;

/** The server answered something: it can be reached. */
export function noteServerAnswered(): void {
  answers++;
  if (offlineStore.get().unreachable) offlineStore.set((s) => ({ ...s, unreachable: false }));
}

const watch = () => import('./offline-watch');

/**
 * A request to the server failed without an answer (or the browser says it went offline): the
 * watcher checks the server and keeps checking while it does not answer.
 */
export function checkServer(): void {
  void watch()
    .then((m) => m.check())
    .catch(() => {
      // The watcher's chunk itself could not load: there is no network.
      offlineStore.set((s) => ({ ...s, unreachable: true }));
    });
}

let started = false;

/** At start: follow the browser's connection, and load the watcher at once if already offline. */
export function startOffline(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  window.addEventListener('offline', () => offlineStore.set((s) => ({ ...s, unreachable: true })));
  window.addEventListener('online', checkServer);
  // The screens kept for offline are read from the browser's list of loaded files (`keepOffline`):
  // room for a long visit's pictures and every script.
  try {
    performance.setResourceTimingBufferSize(2000);
  } catch {
    /* the default room */
  }
  if (isOffline()) checkServer();
}
