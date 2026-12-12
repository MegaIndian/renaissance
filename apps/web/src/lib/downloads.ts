/**
 * Downloads on web (F34, F38): the core `DownloadManager` over the Origin Private File System and an
 * IndexedDB manifest (`download-storage.ts`), wired to the session and the settings. Its own chunk:
 * the shell loads it at start only when this browser holds downloads (`DOWNLOADS_HINT`), and the
 * Download buttons, the song menu and the Downloads screen load it when used.
 *
 * Downloads belong to one account (a person on a server, `downloadAccount`): the screen, the marks
 * and the player see only the signed-in account's.
 *
 * One tab downloads at a time: the queue runs in the tab holding the `renaissance-downloads` lock
 * (Web Locks). Another tab reads the manifest, shows it and plays the files, sends what the person
 * asks for (download, pause, resume, retry, remove) to the downloading tab over a BroadcastChannel,
 * and reads the manifest again whenever that tab says it changed. It takes the queue over, from the
 * manifest as it is then, when the first tab closes.
 */
import {
  DownloadManager,
  createStore,
  current as currentTrack,
  downloadAccount,
  downloadKey,
  downloadQualityFor,
  emptyDownloads,
  groupKey,
  peekNext,
  playbackSettingsFrom,
} from '@renaissance/core';
import type {
  DownloadGroupView,
  DownloadKind,
  DownloadManifest,
  DownloadRecord,
  DownloadRequest,
  DownloadsSnapshot,
  StreamQuality,
  Track,
} from '@renaissance/core';
import { useSyncExternalStore } from 'react';

import { IndexedDbManifest, OpfsStorage } from './download-storage';
import {
  DOWNLOADS_HINT,
  downloadedStore,
  downloadsSupported,
  localUrls,
  noteDownloadsLoaded,
} from './downloaded';
import { reportError } from './errors';
import { getPlayer } from './player';
import { sessionStore } from './session';
import { settingsStore } from './settings';

noteDownloadsLoaded();

/** The signed-in account's downloads; groups and files of other accounts are left out. */
export const downloadsStore = createStore<DownloadsSnapshot>(emptyDownloads);

const LOCK = 'renaissance-downloads';
const CHANNEL = 'renaissance-downloads';
const CONCURRENCY = 2;
/** Least time between two "changed" notes to the other tabs. */
const NOTIFY_MS = 300;

interface Runtime {
  manager: DownloadManager;
  storage: OpfsStorage;
  manifest: IndexedDbManifest;
}

/** What a tab that does not download asks the one that does. */
type Command =
  | { op: 'add'; request: DownloadRequest; tracks: Track[] }
  | { op: 'pause' | 'resume' | 'retry'; key: string }
  | { op: 'remove'; key: string; keep: string[] };

type Message = { type: 'changed' } | { type: 'command'; command: Command };

function accountOf(): string | undefined {
  const { session } = sessionStore.get();
  return session ? downloadAccount(session.server.id, session.userId) : undefined;
}

function report(message: string, error: unknown): void {
  reportError('downloads', message, {}, error);
}

let runtime: Promise<Runtime | null> | null = null;
let current: Runtime | null = null;
/** True while this tab runs the queue. */
let holder = false;
let releaseLock: (() => void) | null = null;
let channel: BroadcastChannel | null = null;

/** The URL a download asks for; `null` while it cannot be fetched, so the song waits for `kick`. */
function source(track: Track, quality: StreamQuality, account: string): string | null {
  const { session, adapter } = sessionStore.get();
  if (!session || !adapter || accountOf() !== account) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  return quality === 'original'
    ? adapter.downloadUrl(session, track)
    : adapter.streamUrl(session, track, quality);
}

function qualityOf(track: Track): StreamQuality {
  const settings = settingsStore.get();
  return downloadQualityFor(settings, track, playbackSettingsFrom(settings).directPlayCodecs);
}

function setHint(on: boolean): void {
  try {
    if (on) localStorage.setItem(DOWNLOADS_HINT, '1');
    else localStorage.removeItem(DOWNLOADS_HINT);
  } catch {
    /* a hint only */
  }
}

/** The part of a snapshot that belongs to this account. */
function forAccount(snapshot: DownloadsSnapshot, account: string | undefined): DownloadsSnapshot {
  const done = new Map([...snapshot.done].filter(([, record]) => record.account === account));
  let bytes = 0;
  for (const record of done.values()) bytes += record.file?.bytes ?? 0;
  return {
    ...snapshot,
    groups: snapshot.groups.filter((view) => view.group.account === account),
    done,
    bytes,
  };
}

let lastDone: ReadonlyMap<string, DownloadRecord> | null = null;
let lastAccount: string | undefined;

let generation = 0;

/**
 * Publishes the account's downloads, and keeps an object URL for each of its finished songs. A
 * song is marked downloaded once its URL exists, so a song shown as downloaded always plays from
 * its file; one removed loses its mark and its URL at once.
 */
function publish(snapshot: DownloadsSnapshot, storage: OpfsStorage): void {
  const account = accountOf();
  downloadsStore.set(forAccount(snapshot, account));
  if (snapshot.done === lastDone && account === lastAccount) return;
  lastDone = snapshot.done;
  lastAccount = account;
  const run = ++generation;
  const records = [...snapshot.done.values()].filter((r) => r.account === account);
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

let notifyTimer: ReturnType<typeof setTimeout> | null = null;

/** Tells the other tabs the manifest changed (throttled). */
function notify(): void {
  if (!channel || notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    channel?.postMessage({ type: 'changed' } satisfies Message);
  }, NOTIFY_MS);
}

/** The manifest, telling the other tabs after every write this tab makes. */
function noting(manifest: IndexedDbManifest): DownloadManifest {
  const after =
    <A extends unknown[]>(write: (...args: A) => Promise<void>) =>
    async (...args: A) => {
      await write(...args);
      notify();
    };
  return {
    load: () => manifest.load(),
    putGroup: after((group) => manifest.putGroup(group)),
    deleteGroup: after((key) => manifest.deleteGroup(key)),
    putRecord: after((record) => manifest.putRecord(record)),
    deleteRecord: after((key) => manifest.deleteRecord(key)),
    clear: after(() => manifest.clear()),
  };
}

function makeRuntime(storage: OpfsStorage, concurrency: number): Runtime {
  const manifest = new IndexedDbManifest();
  const manager = new DownloadManager({
    storage,
    manifest: noting(manifest),
    fetch: (url, init) => fetch(url, init),
    source,
    quality: qualityOf,
    concurrency,
  });
  return { manager, storage, manifest };
}

function attach(rt: Runtime): void {
  rt.manager.store.subscribe((snapshot) => {
    if (current !== rt) return;
    publish(snapshot, rt.storage);
    if (snapshot.ready) setHint(snapshot.groups.length > 0);
  });
}

/** Runs what another tab asked for; only the tab that downloads does. */
async function run(command: Command): Promise<void> {
  const manager = current?.manager;
  if (!manager) return;
  switch (command.op) {
    case 'add':
      await manager.add(command.request, command.tracks);
      return;
    case 'pause':
      await manager.pause(command.key);
      return;
    case 'resume':
      await manager.resume(command.key);
      return;
    case 'retry':
      await manager.retry(command.key);
      return;
    case 'remove':
      await manager.remove(command.key, new Set(command.keep));
  }
}

/** Here when this tab downloads (or no other tab can be told); otherwise sent to the one that does. */
async function act(command: Command): Promise<void> {
  if (holder || !channel) {
    await run(command);
    return;
  }
  channel.postMessage({ type: 'command', command } satisfies Message);
}

let reloadTimer: ReturnType<typeof setTimeout> | null = null;

function openChannel(): void {
  if (channel || typeof BroadcastChannel === 'undefined') return;
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<Message>) => {
    const message = event.data;
    if (message.type === 'command') {
      if (holder)
        void run(message.command).catch((error: unknown) =>
          report('A download request failed', error),
        );
      return;
    }
    if (holder || reloadTimer) return;
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      void current?.manager
        .reload()
        .catch((error: unknown) => report('The downloads could not be read', error));
    }, 50);
  };
}

/**
 * Asks for the downloads lock without waiting: true when this tab holds it now. When another tab
 * holds it, `onLater` runs once that tab lets go. `releaseLock` lets go of it (or stops waiting). A
 * browser without Web Locks is always first.
 */
function takeLock(onLater: () => void): Promise<boolean> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks) return Promise.resolve(true);
  let release: () => void = () => undefined;
  const holding = new Promise<void>((resolve) => (release = resolve));
  releaseLock = () => release();
  return new Promise<boolean>((resolve) => {
    void locks
      .request(LOCK, { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        // Held until released (the life of the tab, unless the downloads could not start).
        return lock ? holding : undefined;
      })
      .catch(() => resolve(true));
  }).then((held) => {
    if (!held) {
      const waiting = new AbortController();
      releaseLock = () => {
        waiting.abort();
        release();
      };
      void locks
        .request(LOCK, { signal: waiting.signal }, () => {
          onLater();
          return holding;
        })
        .catch(() => undefined);
    }
    return held;
  });
}

async function create(): Promise<Runtime> {
  openChannel();
  const storage = new OpfsStorage();
  const held = await takeLock(() => void takeOver(storage));
  holder = held;
  const rt = makeRuntime(storage, held ? CONCURRENCY : 0);
  current = rt;
  attach(rt);
  try {
    await rt.manager.init({ sweep: held });
  } catch (error) {
    // Let go of the lock, so the next attempt (or another tab) can take the queue.
    holder = false;
    current = null;
    releaseLock?.();
    releaseLock = null;
    await rt.manifest.close().catch(() => undefined);
    throw error;
  }
  return rt;
}

/** The other tab closed: this one reads the manifest afresh and runs the queue. */
async function takeOver(storage: OpfsStorage): Promise<void> {
  const before = current;
  const rt = makeRuntime(storage, CONCURRENCY);
  current = rt;
  holder = true;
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

/** Record keys of the song playing and the one after it, whose files a remove leaves for now. */
function inUse(): Set<string> {
  const account = accountOf();
  if (!account) return new Set();
  const { queue } = getPlayer().snapshot;
  const tracks = [currentTrack(queue), peekNext(queue)];
  return new Set(tracks.flatMap((track) => (track ? [downloadKey(account, track.id)] : [])));
}

let following = false;

/** Start at sign-in: the queue carries on, and follows the session and the connection. */
export function startDownloads(): Promise<void> {
  if (!following && typeof window !== 'undefined') {
    following = true;
    sessionStore.subscribe(() => {
      if (!current) return;
      publish(current.manager.snapshot, current.storage);
      current.manager.kick();
    });
    window.addEventListener('online', () => current?.manager.kick());
    // A song a remove left because it was playing goes once the player moves on.
    let playing: string | undefined;
    getPlayer().subscribe((snapshot) => {
      const id = currentTrack(snapshot.queue)?.id;
      if (id === playing) return;
      playing = id;
      if (holder) void current?.manager.prune(inUse()).catch(() => undefined);
    });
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

/** Download these songs as one group of the signed-in account; false when that cannot happen here. */
export async function download(target: DownloadTarget, tracks: readonly Track[]): Promise<boolean> {
  const account = accountOf();
  if (!account || !tracks.length) return false;
  const rt = await startDownloads().then(() => current);
  if (!rt) return false;
  await act({ op: 'add', request: { ...target, account }, tracks: [...tracks] });
  return true;
}

export function keyFor(kind: DownloadKind, id: string): string | null {
  const account = accountOf();
  return account ? groupKey(account, kind, id) : null;
}

/** True when the signed-in account has this group. */
export function hasGroup(key: string): boolean {
  return downloadsStore.get().groups.some((g) => g.group.key === key);
}

export async function pauseDownload(key: string): Promise<void> {
  await act({ op: 'pause', key });
}

export async function resumeDownload(key: string): Promise<void> {
  await act({ op: 'resume', key });
}

export async function retryDownload(key: string): Promise<void> {
  await act({ op: 'retry', key });
}

/**
 * Removes a group and its files; the song playing keeps its file until the player moves on.
 * Resolves with what an undo needs: the group asked for again, with the songs it held (they
 * download again).
 */
export async function removeDownload(
  key: string,
): Promise<{ target: DownloadTarget; tracks: Track[] } | null> {
  const rt = current;
  const view = downloadsStore.get().groups.find((g) => g.group.key === key);
  if (!rt || !view) return null;
  const { group } = view;
  const tracks = group.trackIds.flatMap((id) => {
    const record = rt.manager.recordOf(group.account, id);
    return record ? [record.track] : [];
  });
  await act({ op: 'remove', key, keep: [...inUse()] });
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

/** The signed-in account's download of this album, playlist, artist or song, if there is one. */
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
  holder = false;
  lastDone = null;
  lastAccount = undefined;
  releaseLock?.();
  releaseLock = null;
  channel?.close();
  channel = null;
  if (notifyTimer) clearTimeout(notifyTimer);
  notifyTimer = null;
  if (reloadTimer) clearTimeout(reloadTimer);
  reloadTimer = null;
  await rt?.manager.destroy();
  await rt?.manifest.close();
  downloadsStore.set(emptyDownloads);
  downloadedStore.set(new Set());
  for (const url of localUrls.values()) URL.revokeObjectURL(url);
  localUrls.clear();
}
