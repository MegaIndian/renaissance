/**
 * Downloads on web (F34, F38): the core `DownloadManager` over the Origin Private File System and an
 * IndexedDB manifest (`download-storage.ts`), wired to the session and the settings. Its own chunk:
 * the shell loads it at start only when this browser holds downloads (`DOWNLOADS_HINT`), and the
 * Download buttons, the song menu and the Downloads screen load it when used.
 *
 * One tab downloads at a time: the queue runs in the tab holding the `renaissance-downloads` lock
 * (Web Locks); another tab reads the manifest, shows it and plays the files, and takes the queue
 * over, from the manifest as it is then, when the first tab closes.
 */
import {
  DownloadManager,
  createStore,
  downloadQualityFor,
  emptyDownloads,
  groupKey,
} from '@renaissance/core';
import type {
  DownloadGroupView,
  DownloadKind,
  DownloadRecord,
  DownloadsSnapshot,
  StreamQuality,
  Track,
} from '@renaissance/core';
import { useSyncExternalStore } from 'react';

import { IndexedDbManifest, OpfsStorage } from './download-storage';
import { DOWNLOADS_HINT, downloadedStore, downloadsSupported, localUrls } from './downloaded';
import { reportError } from './errors';
import { sessionStore } from './session';
import { settingsStore } from './settings';

export const downloadsStore = createStore<DownloadsSnapshot>(emptyDownloads);

const LOCK = 'renaissance-downloads';
const CONCURRENCY = 2;

interface Runtime {
  manager: DownloadManager;
  storage: OpfsStorage;
  manifest: IndexedDbManifest;
}

function serverId(): string | undefined {
  return sessionStore.get().session?.server.id;
}

function report(message: string, error: unknown): void {
  reportError('downloads', message, {}, error);
}

let runtime: Promise<Runtime | null> | null = null;
let current: Runtime | null = null;

/** The URL a download asks for; `null` while it cannot be fetched, so the song waits for `kick`. */
function source(track: Track, quality: StreamQuality, serverId: string): string | null {
  const { session, adapter } = sessionStore.get();
  if (!session || !adapter || session.server.id !== serverId) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  return quality === 'original'
    ? adapter.downloadUrl(session, track)
    : adapter.streamUrl(session, track, quality);
}

function setHint(on: boolean): void {
  try {
    if (on) localStorage.setItem(DOWNLOADS_HINT, '1');
    else localStorage.removeItem(DOWNLOADS_HINT);
  } catch {
    /* a hint only */
  }
}

let lastDone: ReadonlyMap<string, DownloadRecord> | null = null;
let lastServer: string | undefined;

let generation = 0;

/**
 * The songs of the signed-in server that are on the device, and an object URL for each. A song is
 * marked downloaded once its URL exists, so a song shown as downloaded always plays from its file;
 * one removed loses its mark and its URL at once.
 */
function syncFiles(snapshot: DownloadsSnapshot, storage: OpfsStorage): void {
  const server = serverId();
  if (snapshot.done === lastDone && server === lastServer) return;
  lastDone = snapshot.done;
  lastServer = server;
  const run = ++generation;
  const records = [...snapshot.done.values()].filter((r) => r.serverId === server);
  const ids = new Set(records.map((r) => r.trackId));
  for (const [id, url] of localUrls) {
    if (ids.has(id)) continue;
    URL.revokeObjectURL(url);
    localUrls.delete(id);
  }
  const marked = () => new Set([...ids].filter((id) => localUrls.has(id)));
  downloadedStore.set(marked());
  const missing = records.filter((r) => !localUrls.has(r.trackId));
  if (!missing.length) return;
  void Promise.all(
    missing.map((record) =>
      storage.file(record.key).then(
        (file) => {
          if (run !== generation || localUrls.has(record.trackId)) return;
          localUrls.set(record.trackId, URL.createObjectURL(file));
        },
        (error: unknown) => report('A downloaded file could not be read', error),
      ),
    ),
  ).then(() => {
    if (run === generation) downloadedStore.set(marked());
  });
}

function makeRuntime(storage: OpfsStorage, concurrency: number): Runtime {
  const manifest = new IndexedDbManifest();
  const manager = new DownloadManager({
    storage,
    manifest,
    fetch: (url, init) => fetch(url, init),
    source,
    quality: () => downloadQualityFor(settingsStore.get()),
    concurrency,
  });
  return { manager, storage, manifest };
}

function attach(rt: Runtime): void {
  rt.manager.store.subscribe((snapshot) => {
    if (current !== rt) return;
    downloadsStore.set(snapshot);
    syncFiles(snapshot, rt.storage);
    if (snapshot.ready) setHint(snapshot.groups.length > 0);
  });
}

/**
 * Asks for the downloads lock without waiting: true when this tab holds it now. When another tab
 * holds it, `onLater` runs once that tab lets go. A browser without Web Locks is always first.
 */
function takeLock(onLater: () => void): Promise<boolean> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    void locks
      .request(LOCK, { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        // Held for the life of the tab.
        return lock ? new Promise<never>(() => undefined) : undefined;
      })
      .catch(() => resolve(true));
  }).then((held) => {
    if (!held) {
      void locks.request(LOCK, () => {
        onLater();
        return new Promise<never>(() => undefined);
      });
    }
    return held as boolean;
  });
}

async function create(): Promise<Runtime> {
  const storage = new OpfsStorage();
  const held = await takeLock(() => void takeOver(storage));
  const rt = makeRuntime(storage, held ? CONCURRENCY : 0);
  current = rt;
  attach(rt);
  await rt.manager.init();
  return rt;
}

/** The other tab closed: this one reads the manifest afresh and runs the queue. */
async function takeOver(storage: OpfsStorage): Promise<void> {
  const before = current;
  const rt = makeRuntime(storage, CONCURRENCY);
  current = rt;
  attach(rt);
  await before?.manager.destroy();
  await before?.manifest.close();
  await rt.manager.init().catch((error: unknown) => {
    report('The downloads could not be read', error);
  });
  runtime = Promise.resolve(rt);
}

/** The manager, created and started once; `null` where the browser cannot keep files. */
export function ensureDownloads(): Promise<Runtime | null> {
  if (!downloadsSupported()) return Promise.resolve(null);
  runtime ??= create().catch((error: unknown) => {
    report('The downloads could not be read', error);
    runtime = null;
    return null;
  });
  return runtime;
}

let following = false;

/** Start at sign-in: the queue carries on, and follows the session and the connection. */
export function startDownloads(): Promise<void> {
  if (!following && typeof window !== 'undefined') {
    following = true;
    sessionStore.subscribe(() => {
      if (!current) return;
      syncFiles(current.manager.snapshot, current.storage);
      current.manager.kick();
    });
    window.addEventListener('online', () => current?.manager.kick());
  }
  return ensureDownloads().then((rt) => rt?.manager.kick());
}

export interface DownloadTarget {
  kind: DownloadKind;
  id: string;
  name: string;
  subtitle?: string | undefined;
  imageId?: string | undefined;
}

/** Download these songs as one group of the signed-in server; false when that cannot happen here. */
export async function download(target: DownloadTarget, tracks: readonly Track[]): Promise<boolean> {
  const server = serverId();
  if (!server || !tracks.length) return false;
  const rt = await startDownloads().then(() => current);
  if (!rt) return false;
  await rt.manager.add({ ...target, serverId: server }, tracks);
  return true;
}

export function keyFor(kind: DownloadKind, id: string): string | null {
  const server = serverId();
  return server ? groupKey(server, kind, id) : null;
}

/** True when the running manager holds this group. */
export function hasGroup(key: string): boolean {
  return current?.manager.snapshot.groups.some((g) => g.group.key === key) ?? false;
}

export async function pauseDownload(key: string): Promise<void> {
  await current?.manager.pause(key);
}

export async function resumeDownload(key: string): Promise<void> {
  await current?.manager.resume(key);
}

export async function retryDownload(key: string): Promise<void> {
  await current?.manager.retry(key);
}

/**
 * Removes a group and its files. Resolves with what an undo needs: the group asked for again, with
 * the songs it held (they download again).
 */
export async function removeDownload(
  key: string,
): Promise<{ target: DownloadTarget; tracks: Track[] } | null> {
  const rt = current;
  const view = rt?.manager.snapshot.groups.find((g) => g.group.key === key);
  if (!rt || !view) return null;
  const { group } = view;
  const tracks = tracksOf(rt, group.serverId, group.trackIds);
  await rt.manager.remove(key);
  return {
    target: {
      kind: group.kind,
      id: group.id,
      name: group.name,
      subtitle: group.subtitle,
      imageId: group.imageId,
    },
    tracks,
  };
}

/** The songs of a group as kept in the manifest, finished or not. */
function tracksOf(rt: Runtime, serverId: string, ids: readonly string[]): Track[] {
  return ids.flatMap((id) => {
    const record = rt.manager.recordOf(serverId, id);
    return record ? [record.track] : [];
  });
}

/** Removes every download from this browser (a sign-out the person asked for). */
export async function wipeDownloads(): Promise<void> {
  setHint(false);
  const rt = await ensureDownloads();
  await rt?.manager.clear();
  for (const url of localUrls.values()) URL.revokeObjectURL(url);
  localUrls.clear();
  downloadedStore.set(new Set());
}

export function useDownloads(): DownloadsSnapshot {
  return useSyncExternalStore(downloadsStore.subscribe, downloadsStore.get);
}

/** The signed-in server's download of this album, playlist, artist or song, if there is one. */
export function useDownloadGroup(
  kind: DownloadKind,
  id: string | undefined,
): DownloadGroupView | undefined {
  const snapshot = useDownloads();
  const key = id ? keyFor(kind, id) : null;
  return key ? snapshot.groups.find((g) => g.group.key === key) : undefined;
}

/** For tests: forget the manager, so the next call builds one over the storage as it is then. */
export async function resetDownloads(): Promise<void> {
  const rt = current;
  current = null;
  runtime = null;
  lastDone = null;
  lastServer = undefined;
  await rt?.manager.destroy();
  await rt?.manifest.close();
  downloadsStore.set(emptyDownloads);
  downloadedStore.set(new Set());
  for (const url of localUrls.values()) URL.revokeObjectURL(url);
  localUrls.clear();
}
