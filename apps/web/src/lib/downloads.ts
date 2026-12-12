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
  downloadsAllowed,
  emptyDownloads,
  groupKey,
  parseSettings,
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
  NetworkClass,
  Playlist,
  Settings,
  StreamQuality,
  Track,
} from '@renaissance/core';
import { useMemo, useSyncExternalStore } from 'react';

import { IndexedDbManifest, OpfsStorage } from './download-storage';
import {
  DOWNLOADS_HINT,
  downloadedStore,
  downloadsSupported,
  localUrls,
  noteDownloadsLoaded,
} from './downloaded';
import { reportError } from './errors';
import { withStrings } from './i18n';
import { libraryStore } from './library';
import { isOffline, offlineStore } from './offline';
import { getPlayer } from './player';
import { forgetPlaylistSongs, refreshPlaylistSongs } from './playlist-songs';
import { sessionStore } from './session';
import { settingsStore, updateSettings } from './settings';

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

/** What a tab asks the one that downloads; `tab` names the tab whose player uses `keys`/`keep`. */
type Command =
  | { op: 'add'; request: DownloadRequest; tracks: Track[] }
  | { op: 'pause' | 'resume' | 'retry'; key: string }
  | { op: 'remove'; key: string; tab: string; keep: string[] }
  | {
      op: 'sync';
      key: string;
      tracks: Track[];
      tab: string;
      keep: string[];
      details: { name?: string; imageId?: string | undefined };
    }
  | { op: 'inUse'; tab: string; keys: string[] }
  | { op: 'removeAccount'; account: string }
  | { op: 'clear'; account: string; tab: string; keep: string[] }
  | { op: 'redownload'; account: string; tab: string; keep: string[] };

type Message =
  | { type: 'changed' }
  | { type: 'command'; id: string; command: Command }
  | { type: 'reply'; id: string; error: string | null; value?: number };

/** How long a tab waits for the downloading tab to answer. */
const REPLY_MS = 10_000;
/** Clear all and download again write a row per song in the downloading tab. */
const BULK_REPLY_MS = 120_000;

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random()}`;
}

/** This tab, for the songs its player uses. */
const TAB = newId();

/** The signed-in account's key for downloads (and the playlists kept with them). */
export function accountOf(): string | undefined {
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
/** In the downloading tab: per tab, the songs its player uses, whose files a remove leaves. */
const keeps = new Map<string, ReadonlySet<string>>();
const waiting = new Map<
  string,
  { resolve: (value?: number) => void; reject: (error: Error) => void }
>();

function keptByAll(): Set<string> {
  return new Set([...keeps.values()].flatMap((keys) => [...keys]));
}

/** The URL a download asks for; `null` while it cannot be fetched, so the song waits for `kick`. */
function source(track: Track, quality: StreamQuality, account: string): string | null {
  const { session, adapter } = sessionStore.get();
  if (!session || !adapter || accountOf() !== account) return null;
  if (isOffline() || !wifiOnlyState().allowed) return null;
  return quality === 'original'
    ? adapter.downloadUrl(session, track)
    : adapter.streamUrl(session, track, quality);
}

export interface WifiOnlyState {
  /** Downloads may run on this network now. */
  allowed: boolean;
  network: NetworkClass;
  /**
   * Where `network` comes from: the Network setting, the browser's `navigator.connection.type`, or,
   * where the browser cannot tell Wi-Fi from mobile data, the kind of device (a computer counts as
   * Wi-Fi, a phone or tablet as unknown).
   */
  from: 'setting' | 'browser' | 'device';
}

/**
 * The network as Wi-Fi only (F35) reads it. Unlike playback (`networkFor`) it ignores the
 * connection's `effectiveType`: a slow Wi-Fi is still Wi-Fi.
 */
export function wifiOnlyState(settings: Settings = settingsStore.get()): WifiOnlyState {
  const state = (network: NetworkClass, from: WifiOnlyState['from']): WifiOnlyState => ({
    allowed: downloadsAllowed(settings, network),
    network,
    from,
  });
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return state('offline', 'browser');
  }
  if (settings.network !== 'auto') return state(settings.network, 'setting');
  const type = (navigator as Navigator & { connection?: { type?: string } }).connection?.type;
  if (type === 'wifi' || type === 'ethernet') return state('wifi', 'browser');
  if (type === 'cellular') return state('cellular', 'browser');
  if (type === 'none') return state('offline', 'browser');
  const coarse =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  return state(coarse ? 'unknown' : 'wifi', 'device');
}

/** `wifiOnlyState()`, kept up to date with the settings and the connection. */
export const wifiOnlyStore = createStore<WifiOnlyState>({
  allowed: true,
  network: 'wifi',
  from: 'device',
});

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

let doneFor: {
  all: ReadonlyMap<string, DownloadRecord>;
  account: string | undefined;
  done: ReadonlyMap<string, DownloadRecord>;
  bytes: number;
} | null = null;

/** The part of a snapshot that belongs to this account; `done` is a new map only when it changes. */
function forAccount(snapshot: DownloadsSnapshot, account: string | undefined): DownloadsSnapshot {
  if (doneFor?.all !== snapshot.done || doneFor.account !== account) {
    const done = new Map([...snapshot.done].filter(([, record]) => record.account === account));
    let bytes = 0;
    for (const record of done.values()) bytes += record.file?.bytes ?? 0;
    doneFor = { all: snapshot.done, account, done, bytes };
  }
  const groups = snapshot.groups.filter((view) => view.group.account === account);
  return {
    ...snapshot,
    groups,
    done: doneFor.done,
    bytes: doneFor.bytes,
    failure: groups.length ? snapshot.failure : null,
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

/** Runs what a tab asked for; only the tab that downloads does. */
async function run(command: Command): Promise<number | void> {
  const manager = current?.manager;
  if (!manager) throw new Error('The downloads are not running');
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
      keeps.set(command.tab, new Set(command.keep));
      await manager.remove(command.key, keptByAll());
      return;
    case 'sync':
      keeps.set(command.tab, new Set(command.keep));
      await manager.sync(command.key, command.tracks, keptByAll(), command.details);
      return;
    case 'inUse':
      keeps.set(command.tab, new Set(command.keys));
      await manager.prune(keptByAll());
      return;
    case 'removeAccount':
      await manager.removeAccount(command.account);
      return;
    case 'clear':
      keeps.set(command.tab, new Set(command.keep));
      for (const view of manager.snapshot.groups) {
        if (view.group.account === command.account) {
          await manager.remove(view.group.key, keptByAll());
        }
      }
      return;
    case 'redownload':
      keeps.set(command.tab, new Set(command.keep));
      return manager.redownload(command.account, keptByAll());
  }
}

/**
 * Here when this tab downloads (or no other tab can be told); otherwise sent to the one that does,
 * resolving when it answers.
 */
async function act(command: Command, timeoutMs = REPLY_MS): Promise<number | void> {
  const out = channel;
  if (holder || !out) return run(command);
  const id = newId();
  return new Promise<number | void>((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error('The downloading tab did not answer'));
    }, timeoutMs);
    waiting.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    out.postMessage({ type: 'command', id, command } satisfies Message);
  });
}

let reloadTimer: ReturnType<typeof setTimeout> | null = null;

function openChannel(): void {
  if (channel || typeof BroadcastChannel === 'undefined') return;
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<Message>) => {
    const message = event.data;
    if (message.type === 'command') {
      if (!holder) return;
      const reply = (error: string | null, value?: number) =>
        channel?.postMessage({
          type: 'reply',
          id: message.id,
          error,
          ...(value === undefined ? {} : { value }),
        } satisfies Message);
      run(message.command).then(
        (value) => reply(null, value ?? undefined),
        (error: unknown) => {
          report('A download request from another tab failed', error);
          reply(error instanceof Error ? error.message : String(error));
        },
      );
      return;
    }
    if (message.type === 'reply') {
      const wait = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error === null) wait?.resolve(message.value);
      else wait?.reject(new Error(message.error));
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
    // The lock came free meanwhile and this tab took the queue over: that runtime is the one.
    if (current !== rt && current) return current;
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
let keepingPlaylists = false;

/** Keep the song ids of the signed-in account's playlists, one fetch at a time (Q19). */
async function keepPlaylists(playlists: readonly Playlist[]): Promise<void> {
  const { session, adapter } = sessionStore.get();
  const account = accountOf();
  if (!session || !adapter || !account) return;
  const library = adapter.library(session);
  keepingPlaylists = true;
  try {
    await refreshPlaylistSongs(
      account,
      playlists,
      async (id) => (await library.playlistTracks(id)).map((entry) => entry.id),
      () => accountOf() === account && !isOffline(),
    );
  } finally {
    keepingPlaylists = false;
  }
}

/** The account whose kept playlists were brought up to date at app open. */
let openedFor: string | undefined;

/**
 * Brings the kept playlists (F37) in line with the server: after each library sync, which also
 * says which playlists are gone, and once at app open. Only the tab that downloads does it; the
 * code and its strings (`downloads`, for the notice) load then.
 */
function keepSynced(librarySynced: boolean): void {
  if (!holder) return;
  void withStrings(() => import('./keep-synced'), ['downloads'])()
    .then((m) => m.syncKeptPlaylists(librarySynced))
    .catch((error: unknown) => report('The kept playlists could not be synced', error));
}

/** Start at sign-in: the queue carries on, and follows the session and the connection. */
export function startDownloads(): Promise<void> {
  if (typeof navigator !== 'undefined') followConnection();
  if (!following && typeof window !== 'undefined') {
    following = true;
    sessionStore.subscribe(() => {
      if (!current) return;
      publish(current.manager.snapshot, current.storage);
      current.manager.kick();
    });
    // Back online (Q19): the songs that waited for a connection start.
    offlineStore.subscribe(() => {
      if (!isOffline()) current?.manager.kick();
    });
    // Offline a playlist page lists the playlist's downloaded songs (Q19): after each library sync,
    // keep which songs each playlist holds.
    let syncedAt: string | undefined;
    libraryStore.subscribe(({ snapshot, sync }) => {
      if (sync.status !== 'idle' || !snapshot.syncedAt || snapshot.syncedAt === syncedAt) return;
      if (isOffline() || keepingPlaylists || !downloadsStore.get().groups.length) return;
      syncedAt = snapshot.syncedAt;
      void keepPlaylists(snapshot.playlists);
    });
    // The screens that play downloads are kept on the device for a visit without a connection.
    void import('./offline-watch').then((m) => m.keepOffline()).catch(() => undefined);
    // Kept playlists follow the server at each library sync that finishes (F37). A sign-out or a
    // switch of account also ends a sync, but empties the library: that is no finished sync.
    let syncStatus = libraryStore.get().sync.status;
    libraryStore.subscribe((state) => {
      const before = syncStatus;
      syncStatus = state.sync.status;
      if (before === 'syncing' && syncStatus === 'idle' && state.ready && state.snapshot.syncedAt) {
        keepSynced(true);
      }
    });
    // A song a remove left because a player used it goes once every tab's player moves on.
    let playing: string | undefined;
    getPlayer().subscribe((snapshot) => {
      const id = currentTrack(snapshot.queue)?.id;
      if (id === playing) return;
      playing = id;
      if (current) act({ op: 'inUse', tab: TAB, keys: [...inUse()] }).catch(() => undefined);
    });
  }
  return ensureDownloads().then((rt) => {
    rt?.manager.kick();
    // At app open, and at a sign-in to another account, the kept playlists catch up.
    const account = accountOf();
    if (rt && account && account !== openedFor && holder) {
      openedFor = account;
      keepSynced(false);
    }
  });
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

/** True when this tab runs the download queue. */
export function isDownloadTab(): boolean {
  return holder;
}

/**
 * Brings a download in line with the songs its source lists now (F37): songs added download,
 * songs gone leave the device unless another download holds them, and the order follows. The song
 * playing and the next keep their files until the player moves on.
 */
export async function syncDownload(
  key: string,
  tracks: readonly Track[],
  details: { name?: string; imageId?: string | undefined } = {},
): Promise<void> {
  await act({ op: 'sync', key, tracks: [...tracks], tab: TAB, keep: [...inUse()], details });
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
  if (!rt) return null;
  const view = downloadsStore.get().groups.find((g) => g.group.key === key);
  // Read before the remove drops the rows.
  const tracks =
    view?.group.trackIds.flatMap((id) => {
      const record = rt.manager.recordOf(view.group.account, id);
      return record ? [record.track] : [];
    }) ?? [];
  // Sent even when this tab has not seen the group yet (asked for here a moment ago).
  await act({ op: 'remove', key, tab: TAB, keep: [...inUse()] });
  if (!view) return null;
  const { group } = view;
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

/**
 * Removes this person's downloads from this browser (a sign-out the person asked for); other
 * accounts' stay. Every tab following the sign-out asks for it, which is harmless twice.
 */
export async function wipeDownloads(serverId: string, userId: string): Promise<void> {
  const rt = await ensureDownloads();
  if (rt) await act({ op: 'removeAccount', account: downloadAccount(serverId, userId) });
  await forgetPlaylistSongs(downloadAccount(serverId, userId));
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

/**
 * The finished songs of a download, in its order: what a playlist page shows when the server cannot
 * list the playlist (offline, Q19). `undefined` when this is not downloaded.
 */
export function useDownloadedTracks(
  kind: DownloadKind,
  id: string | undefined,
): Track[] | undefined {
  const view = useDownloadGroup(kind, id);
  const done = useDownloads().done;
  return useMemo(() => {
    if (!view) return undefined;
    const byId = new Map([...done.values()].map((record) => [record.trackId, record.track]));
    return view.group.trackIds.flatMap((trackId) => {
      const track = byId.get(trackId);
      return track ? [track] : [];
    });
  }, [view, done]);
}

const SETTINGS_KEY = 'renaissance.settings';

/**
 * Wi-Fi only (F35): when the settings or the connection change, songs that waited start, or the
 * ones downloading stop where they are (what arrived stays for a `Range` resume). The settings are
 * read again when another tab changes them, since the queue runs in one tab only.
 */
let connectionFollowed: EventTarget | undefined;

/** Listens to the browser's connection for `change` (once per connection object). */
function followConnection(): void {
  const connection = (navigator as Navigator & { connection?: EventTarget }).connection;
  if (!connection || connection === connectionFollowed) return;
  connectionFollowed = connection;
  connection.addEventListener('change', recheckNetwork);
}

function recheckNetwork(): void {
  const next = wifiOnlyState();
  const before = wifiOnlyStore.get();
  if (
    next.allowed !== before.allowed ||
    next.network !== before.network ||
    next.from !== before.from
  ) {
    wifiOnlyStore.set(next);
  }
  if (next.allowed) current?.manager.kick();
  else if (holder) {
    void current?.manager
      .interrupt()
      .catch((error: unknown) => report('The downloads could not be stopped', error));
  }
}

function followNetwork(): void {
  const recheck = recheckNetwork;
  wifiOnlyStore.set(wifiOnlyState());
  followConnection();
  settingsStore.subscribe(recheck);
  window.addEventListener('online', recheck);
  window.addEventListener('offline', recheck);
  window.addEventListener('storage', (event) => {
    if (event.key !== SETTINGS_KEY || !event.newValue) return;
    try {
      // Only what the queue reads: the language, theme and mode stay this tab's.
      const { downloadQuality, downloadWifiOnly, network, wifiQuality } = parseSettings(
        JSON.parse(event.newValue),
      );
      updateSettings({ downloadQuality, downloadWifiOnly, network, wifiQuality });
    } catch {
      /* the other tab's value is unreadable: keep this one's */
    }
  });
}

if (typeof window !== 'undefined') followNetwork();

export function useWifiOnly(): WifiOnlyState {
  return useSyncExternalStore(wifiOnlyStore.subscribe, wifiOnlyStore.get);
}

/** Finished songs of the signed-in account kept at another quality than a new download would be. */
export function outdatedCount(): number {
  const account = accountOf();
  return account && current ? current.manager.outdated(account).length : 0;
}

/** Bytes of finished downloads of every account on this browser, the signed-in one's included. */
export function browserDownloadBytes(): number {
  return current?.manager.snapshot.bytes ?? 0;
}

/**
 * Downloads the signed-in account's `outdated` songs again at the quality set now; the song playing
 * and the next keep their files. Resolves with how many songs were queued.
 */
export async function redownloadOutdated(): Promise<number> {
  const account = accountOf();
  if (!account || !(await ensureDownloads())) return 0;
  const queued = await act(
    { op: 'redownload', account, tab: TAB, keep: [...inUse()] },
    BULK_REPLY_MS,
  );
  return queued ?? 0;
}

/**
 * Removes every download of the signed-in account from this browser (F35, Clear all); other
 * accounts' stay, and the song playing keeps its file until the player moves on. Resolves with what
 * an undo needs: each group, with its songs, to ask for again (they download again).
 */
export async function clearDownloads(): Promise<{ target: DownloadTarget; tracks: Track[] }[]> {
  const account = accountOf();
  const rt = await ensureDownloads();
  if (!account || !rt) return [];
  const undo = downloadsStore.get().groups.map(({ group }) => ({
    target: {
      kind: group.kind,
      id: group.id,
      name: group.name,
      subtitle: group.subtitle,
      imageId: group.imageId,
    },
    tracks: group.trackIds.flatMap((id) => {
      const record = rt.manager.recordOf(group.account, id);
      return record ? [record.track] : [];
    }),
  }));
  await act({ op: 'clear', account, tab: TAB, keep: [...inUse()] }, BULK_REPLY_MS);
  return undo.filter((item) => item.tracks.length > 0);
}

/** Asks again for groups a Clear all removed, in their order; false when any could not be. */
export async function restoreDownloads(
  items: readonly { target: DownloadTarget; tracks: Track[] }[],
): Promise<boolean> {
  let ok = true;
  for (const item of items) ok = (await download(item.target, item.tracks)) && ok;
  return ok;
}

/** For tests: forget the manager, so the next call builds one over the storage as it is then. */
export async function resetDownloads(): Promise<void> {
  const rt = current;
  current = null;
  runtime = null;
  holder = false;
  openedFor = undefined;
  lastDone = null;
  lastAccount = undefined;
  releaseLock?.();
  releaseLock = null;
  channel?.close();
  channel = null;
  keeps.clear();
  waiting.clear();
  doneFor = null;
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
