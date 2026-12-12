/**
 * The library on a phone (F14): core's `LibraryController` over a SQLite store per server and user.
 * "Resumed" is the app coming back to the foreground or the network coming back. When SQLite cannot
 * open, core's `MemoryLibraryStore` holds the library for the run and it is synced in full next time.
 */
import {
  LibraryIndex,
  MemoryLibraryStore,
  createLibraryController,
  libraryKey,
} from '@renaissance/core';
import type {
  CacheItem,
  CacheKind,
  LibraryState,
  Session,
  Store,
  Track,
  UserDataChange,
} from '@renaissance/core';
import { kidSafe } from '@renaissance/core/profiles';
import * as Network from 'expo-network';
import * as SQLite from 'expo-sqlite';
import { AppState } from 'react-native';

import { kidSafeStore } from './kid-safe';
import { debug, swallow } from './log';
import { SqliteLibraryStore } from './sqlite-store';
import type { SqlDatabase } from './sqlite-store';

export type { LibraryState, SyncState } from '@renaissance/core';

function fileName(key: string): string {
  return `${key}.db`;
}

export async function openLibraryStore(key: string) {
  try {
    const store = new SqliteLibraryStore(
      () => SQLite.openDatabaseAsync(fileName(key)) as unknown as Promise<SqlDatabase>,
    );
    await store.opened();
    return { store, persisted: true };
  } catch (error) {
    debug('sqlite open failed', error);
    return { store: new MemoryLibraryStore(), persisted: false };
  }
}

/** Remove a user's database from this device (sign-out, F86). Safe when it does not exist. */
export async function deleteLibrary(session: Session): Promise<void> {
  await SQLite.deleteDatabaseAsync(fileName(libraryKey(session))).catch(
    swallow('sqlite delete failed'),
  );
}

const controller = createLibraryController({
  openStore: openLibraryStore,
  onResume: (listener) => {
    let last = AppState.currentState;
    const app = AppState.addEventListener('change', (next) => {
      if (last !== 'active' && next === 'active') listener();
      last = next;
    });
    let online: boolean | null = null;
    const net = Network.addNetworkStateListener((state) => {
      const now = state.isInternetReachable ?? state.isConnected ?? null;
      if (online === false && now) listener();
      online = now;
    });
    return () => {
      app.remove();
      net.remove();
    };
  },
  log: debug,
});

/**
 * The library the screens read: the controller's, with songs an adult rating marks left out while
 * the active profile is kid-safe (F73). The view is kept per controller state, so it is the same
 * object until either changes (`useSyncExternalStore` needs that), and search reads the same songs.
 */
let viewOf: { state: LibraryState; hide: boolean; view: LibraryState } | null = null;
/** The filtered snapshot and its index, kept while the songs are the same (a sync tick is not). */
let filteredOf: {
  snapshot: LibraryState['snapshot'];
  hide: boolean;
  snapshotView: LibraryState['snapshot'];
  index: LibraryIndex | null;
} | null = null;

function libraryView(): LibraryState {
  const state = controller.state.get();
  const hide = kidSafeStore.get();
  if (viewOf?.state === state && viewOf.hide === hide) return viewOf.view;
  if (filteredOf?.snapshot !== state.snapshot || filteredOf.hide !== hide) {
    const tracks = kidSafe(state.snapshot.tracks, hide) as Track[];
    const snapshotView =
      tracks === state.snapshot.tracks ? state.snapshot : { ...state.snapshot, tracks };
    filteredOf = {
      snapshot: state.snapshot,
      hide,
      snapshotView,
      index: snapshotView === state.snapshot ? null : new LibraryIndex(snapshotView),
    };
  }
  const view = filteredOf.index
    ? { ...state, snapshot: filteredOf.snapshotView, index: filteredOf.index }
    : state;
  viewOf = { state, hide, view };
  return view;
}

export const libraryStore: Store<LibraryState> = {
  get: libraryView,
  set: (next) =>
    controller.state.set(typeof next === 'function' ? (s) => next(s) : (next as LibraryState)),
  subscribe: (listener) => {
    const a = controller.state.subscribe(() => listener(libraryView()));
    const b = kidSafeStore.subscribe(() => listener(libraryView()));
    return () => {
      a();
      b();
    };
  },
};

export function refreshLibrary(options: { full?: boolean } = {}): Promise<void> {
  return controller.refresh(options);
}

export const startLibrary = controller.start.bind(controller);
export const stopLibrary = controller.stop.bind(controller);

export function patchItems(
  kind: CacheKind,
  update: (item: CacheItem) => CacheItem | null,
  options: { broadcast?: boolean } = {},
): void {
  controller.patchItems(kind, update, options);
}

export function addItems(kind: CacheKind, items: CacheItem[]): void {
  controller.addItems(kind, items);
}

export function applyUserDataChanges(changes: UserDataChange[]): Promise<void> {
  return controller.applyUserDataChanges(changes);
}
