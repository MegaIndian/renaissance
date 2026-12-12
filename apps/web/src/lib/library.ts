/**
 * The library on the web (F14): an IndexedDB `LibraryStore` per server and user, one in-memory
 * snapshot every screen reads, the instant search index over it, and the sync lifecycle (load from
 * disk, refresh from the server, refresh again on server pushes and every fifteen minutes). When the
 * browser refuses IndexedDB (a private window with site data blocked), core's `MemoryLibraryStore`
 * holds the library for the session instead, so the app still works; it is synced in full on every load.
 */
import {
  LibraryIndex,
  MemoryLibraryStore,
  buildSnapshot,
  createStore,
  emptySnapshot,
  loadSnapshot,
  syncLibrary,
} from '@renaissance/core';
import type {
  Album,
  Artist,
  CacheItem,
  CacheKind,
  LibraryMeta,
  LibrarySnapshot,
  LibraryStore,
  Playlist,
  ServerAdapter,
  Session,
  SyncProgress,
  Track,
  UserDataChange,
} from '@renaissance/core';
import { openDB } from 'idb';
import type { DBSchema, IDBPDatabase } from 'idb';

import { debug, swallow } from './log';

interface LibrarySchema extends DBSchema {
  track: { key: string; value: Track };
  album: { key: string; value: Album };
  artist: { key: string; value: Artist };
  playlist: { key: string; value: Playlist };
  meta: { key: string; value: LibraryMeta };
}

/** A store the web app can hold: core's interface, plus `close` where the platform has one. */
export type WebLibraryStore = LibraryStore & { close?: () => Promise<void> };

/** One database per server and user, so switching users never shows someone else's favourites (F86). */
export class IndexedDbLibraryStore implements LibraryStore {
  private db: Promise<IDBPDatabase<LibrarySchema>>;

  constructor(readonly name: string) {
    // An async wrapper: `indexedDB` missing or a getter that throws becomes a rejection, not a throw.
    this.db = (async () =>
      openDB<LibrarySchema>(name, 1, {
        upgrade(db) {
          for (const kind of ['track', 'album', 'artist', 'playlist'] as const) {
            db.createObjectStore(kind, { keyPath: 'id' });
          }
          db.createObjectStore('meta');
        },
      }))();
  }

  /** Resolves once the database is open; rejects when the browser refuses storage. */
  async ready(): Promise<void> {
    await this.db;
  }

  async read(kind: CacheKind): Promise<CacheItem[]> {
    return (await this.db).getAll(kind);
  }

  async write(kind: CacheKind, items: readonly CacheItem[]): Promise<void> {
    const tx = (await this.db).transaction(kind, 'readwrite');
    await Promise.all([...items.map((item) => tx.store.put(item as never)), tx.done]);
  }

  async remove(kind: CacheKind, ids: readonly string[]): Promise<void> {
    const tx = (await this.db).transaction(kind, 'readwrite');
    await Promise.all([...ids.map((id) => tx.store.delete(id)), tx.done]);
  }

  async replace(kind: CacheKind, items: readonly CacheItem[]): Promise<void> {
    const tx = (await this.db).transaction(kind, 'readwrite');
    await tx.store.clear();
    await Promise.all([...items.map((item) => tx.store.put(item as never)), tx.done]);
  }

  async count(kind: CacheKind): Promise<number> {
    return (await this.db).count(kind);
  }

  async readMeta(): Promise<LibraryMeta | null> {
    return (await (await this.db).get('meta', 'meta')) ?? null;
  }

  async writeMeta(meta: LibraryMeta): Promise<void> {
    await (await this.db).put('meta', meta, 'meta');
  }

  async clear(): Promise<void> {
    const db = await this.db;
    const tx = db.transaction(['track', 'album', 'artist', 'playlist', 'meta'], 'readwrite');
    await Promise.all([
      ...(['track', 'album', 'artist', 'playlist', 'meta'] as const).map((s) =>
        tx.objectStore(s).clear(),
      ),
      tx.done,
    ]);
  }

  async close(): Promise<void> {
    (await this.db).close();
  }
}

/**
 * Open this user's store: IndexedDB when the browser allows it, memory for the session when it does
 * not (`indexedDB` undefined, a getter that throws `SecurityError`, or an open that fails).
 */
export async function openLibraryStore(
  name: string,
): Promise<{ store: WebLibraryStore; persisted: boolean }> {
  try {
    const store = new IndexedDbLibraryStore(name);
    await store.ready();
    return { store, persisted: true };
  } catch {
    return { store: new MemoryLibraryStore(), persisted: false };
  }
}

/**
 * Remove a user's database from this browser (sign-out, F86). Safe when it does not exist, and when
 * the browser blocks storage altogether (there is nothing to remove).
 */
export function deleteLibrary(session: Session): Promise<void> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(dbName(session));
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

export interface SyncState {
  status: 'idle' | 'loading' | 'syncing' | 'error';
  progress: SyncProgress | null;
  mode: 'full' | 'delta' | null;
  error: string | null;
}

export interface LibraryState {
  snapshot: LibrarySnapshot;
  index: LibraryIndex;
  sync: SyncState;
  /** Set once the first read from disk (or the first sync) finished. */
  ready: boolean;
  /** False when the browser refused IndexedDB and the library lives in memory for this session. */
  persisted: boolean;
}

export const libraryStore = createStore<LibraryState>({
  snapshot: emptySnapshot,
  index: new LibraryIndex(),
  sync: { status: 'idle', progress: null, mode: null, error: null },
  ready: false,
  persisted: true,
});

const REFRESH_INTERVAL_MS = 15 * 60_000;
/** After a failed refresh: 30 s, then doubling to five minutes, until one succeeds. */
const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;
const CHANNEL = 'renaissance-library';

let active: {
  key: string;
  store: WebLibraryStore;
  adapter: ServerAdapter;
  session: Session;
  /** Fired by `stop`: a sync in flight sends no further page and the one in flight is aborted. */
  abort: AbortController;
  stop: () => void;
  /** Ask the other tabs of this browser to refresh too (a heart in one tab shows in the other). */
  broadcast: () => void;
  retry: (ms: number) => void;
} | null = null;
let syncing: Promise<void> | null = null;
/** Whether the running sync is a full one, so a Rebuild during it is not chained twice. */
let syncingFull = false;
/**
 * Ids a server push named that could not be fetched (a timeout, a 401 mid-flight). The delta that
 * follows cannot see them (ADR 0013), so the next refresh fetches them itself (prod AH).
 */
let missedIds = new Set<string>();
/**
 * Local patches made while a sync is in flight. The sync built its snapshot from a read that began
 * before the patch, so each is replayed on the result before it is shown (a heart tapped during a
 * delta stays a heart).
 */
let pendingPatches: {
  kind: CacheKind;
  update: (item: CacheItem) => CacheItem | null;
  persist: boolean;
}[] = [];
let retryDelay = RETRY_FIRST_MS;
/** Bumped by every start and stop, so a start that lost the race while opening its store gives up. */
let generation = 0;

function setSnapshot(snapshot: LibrarySnapshot): void {
  libraryStore.set((s) => ({
    ...s,
    snapshot,
    index: new LibraryIndex(snapshot),
    ready: true,
  }));
}

function patchSync(patch: Partial<SyncState>): void {
  libraryStore.set((s) => ({ ...s, sync: { ...s.sync, ...patch } }));
}

export function dbName(session: Session): string {
  return `renaissance-library-${session.server.id}-${session.userId}`.replace(/[^\w.-]/g, '_');
}

/**
 * Refresh from the server; one at a time, later calls join the running one. A full rebuild asked for
 * while a delta runs follows it instead of being dropped (func AE).
 */
export function refreshLibrary(options: { full?: boolean } = {}): Promise<void> {
  const current = active;
  if (!current) return Promise.resolve();
  if (syncing) {
    if (options.full && !syncingFull) return syncing.then(() => refreshLibrary({ full: true }));
    return syncing;
  }
  patchSync({ status: 'syncing', error: null, progress: null });
  const mine: Promise<void> = syncLibrary(current.adapter.library(current.session), current.store, {
    ...(options.full ? { full: true } : {}),
    onProgress: (progress) => patchSync({ progress }),
    signal: current.abort.signal,
  })
    .then((result) => {
      if (active !== current) return;
      retryDelay = RETRY_FIRST_MS;
      let snapshot = result.snapshot;
      for (const patch of pendingPatches) {
        const applied = applyPatch(snapshot, patch.kind, patch.update);
        snapshot = applied.snapshot;
        // The disk copy may hold the server's row from the sync; the patch is the newer truth.
        if (applied.changed.length && patch.persist) {
          void current.store
            .write(patch.kind, applied.changed)
            .catch(swallow('cache write failed'));
        }
        if (applied.removed.length) {
          void current.store
            .remove(patch.kind, applied.removed)
            .catch(swallow('cache remove failed'));
        }
      }
      pendingPatches = [];
      setSnapshot(snapshot);
      patchSync({ status: 'idle', progress: null, mode: result.mode });
      void fetchMissed(current);
      // Songs still without stream details (after a full sync, or a pass cut short): fill them in.
      if (snapshot.tracks.some((t) => t.bitrate === undefined && !detailsChecked.has(t.id)))
        void fetchDetails(current);
    })
    .catch((error: unknown) => {
      if (active !== current) return;
      patchSync({
        status: 'error',
        progress: null,
        error: error instanceof Error ? error.message : String(error),
      });
      libraryStore.set((s) => ({ ...s, ready: true }));
      // An outage does not wait for the fifteen-minute timer: try again soon, backing off.
      current.retry(retryDelay);
      retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
    })
    .finally(() => {
      // A sync that lost the race (sign-out, then a new sign-in) must not clear the new user's.
      if (syncing === mine) {
        syncing = null;
        pendingPatches = [];
      }
    });
  syncing = mine;
  syncingFull = options.full === true;
  return mine;
}

/** Songs asked for with stream details per request while the details are filled in. */
const DETAILS_PAGE = 200;
/** The session whose details are being filled in, so a second sync does not start a second pass. */
let fillingDetailsFor: object | null = null;
/** Songs a pass looked at this session: one Jellyfin lists no bitrate for is not asked again and again. */
const detailsChecked = new Set<string>();

/**
 * The whole-library song list comes without stream details (codec, bitrate, sample rate), which
 * Jellyfin reads per song (speed pass, 2026-12-05, ADR 0014): they are filled in afterwards in the
 * background, each page saved as it arrives, so a pass cut short resumes after the next sync. The
 * playback policy treats a song without them carefully meanwhile.
 */
async function fetchDetails(current: NonNullable<typeof active>): Promise<void> {
  if (fillingDetailsFor === current) return;
  fillingDetailsFor = current;
  try {
    const library = current.adapter.library(current.session);
    for (let start = 0; ; start += DETAILS_PAGE) {
      if (active !== current) return;
      const page = await library.tracks(
        { start, limit: DETAILS_PAGE, signal: current.abort.signal },
        { sort: 'dateAdded', order: 'desc', details: true },
      );
      const details = new Map<string, Pick<Track, 'codec' | 'bitrate' | 'sampleRate'>>();
      for (const t of page.items) {
        detailsChecked.add(t.id);
        if (t.bitrate !== undefined)
          details.set(t.id, {
            bitrate: t.bitrate,
            ...(t.codec !== undefined ? { codec: t.codec } : {}),
            ...(t.sampleRate !== undefined ? { sampleRate: t.sampleRate } : {}),
          });
      }
      if (active !== current) return;
      if (details.size) {
        patchItems(
          'track',
          (item) => {
            const d = details.get(item.id);
            return d && (item as Track).bitrate === undefined
              ? ({ ...item, ...d } as CacheItem)
              : item;
          },
          { broadcast: false },
        );
      }
      // Nothing left without details: done before the end of the list.
      if (
        !libraryStore
          .get()
          .snapshot.tracks.some((t) => t.bitrate === undefined && !detailsChecked.has(t.id))
      )
        break;
      if (page.items.length < DETAILS_PAGE || start + page.items.length >= page.total) break;
    }
  } catch (error) {
    debug('stream details fetch failed; the next sync resumes it', error);
  } finally {
    if (fillingDetailsFor === current) fillingDetailsFor = null;
  }
}

/** Fetch what earlier pushes named and could not get; a failure keeps the ids for the next time. */
async function fetchMissed(current: NonNullable<typeof active>): Promise<void> {
  if (!missedIds.size) return;
  const ids = [...missedIds].slice(0, PUSH_FETCH_LIMIT);
  missedIds = new Set([...missedIds].filter((id) => !ids.includes(id)));
  try {
    const fetched = await current.adapter.library(current.session).musicByIds(ids);
    if (active !== current) return;
    if (fetched.tracks.length) addItems('track', fetched.tracks);
    if (fetched.albums.length) addItems('album', fetched.albums);
  } catch (error) {
    if (active === current) for (const id of ids) missedIds.add(id);
    debug('missed ids fetch failed', error);
  }
}

/** Called when the session changes: open this user's cache, show it, then refresh. */
export async function startLibrary(adapter: ServerAdapter, session: Session): Promise<void> {
  const key = dbName(session);
  if (active?.key === key) return;
  stopLibrary();
  const mine = ++generation;
  patchSync({ status: 'loading', progress: null, error: null });
  const { store, persisted } = await openLibraryStore(key);
  if (mine !== generation) {
    void store.close?.().catch(swallow('store close failed'));
    return;
  }
  libraryStore.set((s) => ({ ...s, persisted }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (delay = 2000): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void refreshLibrary(), delay);
  };
  const unsubscribe = adapter.subscribe(session, {
    onLibraryChanged: () => schedule(),
    onUserDataChanged: (changes) => {
      // The push names the items: patch them now. The delta that follows cannot see a favourite
      // or a play on 10.10.7 (ADR 0013), so this is how another device's heart reaches this one.
      void applyUserDataChanges(changes).catch(swallow('push apply failed'));
      schedule();
    },
  });
  const interval = setInterval(() => void refreshLibrary(), REFRESH_INTERVAL_MS);
  const onOnline = (): void => void refreshLibrary();
  window.addEventListener('online', onOnline);
  // Other tabs of this browser signed in as the same user: a change there is a refresh here.
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL);
  if (channel) {
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (event.data === key) schedule(500);
    };
  }
  const abort = new AbortController();
  active = {
    key,
    store,
    adapter,
    session,
    abort,
    broadcast: () => channel?.postMessage(key),
    retry: (ms) => {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => void refreshLibrary(), ms);
    },
    stop: () => {
      // A sign-out revokes the token: a sync still paging would only collect 401s (prod AJ).
      abort.abort();
      unsubscribe();
      clearInterval(interval);
      if (timer) clearTimeout(timer);
      if (retryTimer) clearTimeout(retryTimer);
      window.removeEventListener('online', onOnline);
      channel?.close();
      void store.close?.().catch(swallow('store close failed'));
    },
  };
  try {
    const snapshot = await loadSnapshot(store);
    if (active?.key !== key) return;
    setSnapshot(snapshot);
  } catch {
    /* an unreadable cache is rebuilt by the sync below */
  }
  // Nothing on disk at all (a cut-off first sync may have left songs without a sync time: those
  // stay on screen while the sync runs).
  const loaded = libraryStore.get().snapshot;
  const firstEver = !loaded.syncedAt && loaded.tracks.length === 0;
  // Home first, then a quiet moment for the first song, then the library (first-load pass,
  // 2026-12-06): Jellyfin answering the library's pages slowed a song's start on a phone from
  // about 0.5 s to 1.7 s, and the first visit's Home waited behind them.
  if (firstEver && active) await seedHome(active);
  if (active?.key !== key) return;
  await quietStart(firstEver ? FIRST_VISIT_QUIET_MS : STARTUP_QUIET_MS, abort.signal);
  if (active?.key !== key) return;
  await refreshLibrary();
}

/** How long the startup refresh waits with a library on disk; a song that starts cuts it short. */
const STARTUP_QUIET_MS = import.meta.env.MODE === 'test' ? 0 : 5000;
/** The same on a first visit, after Home's songs are on screen (Library and Search want the rest). */
const FIRST_VISIT_QUIET_MS = import.meta.env.MODE === 'test' ? 0 : 1500;
/** However busy the player, the refresh starts by then. */
const QUIET_CAP_MS = 12_000;
/** After the first song starts playing, this long before the refresh. */
const AFTER_START_MS = 800;

let songStarting = false;
const startWaiters = new Set<() => void>();

/** The player says when a song is loading (true) and when it plays or stops (false). */
export function noteSongStarting(starting: boolean): void {
  if (songStarting === starting) return;
  songStarting = starting;
  if (!starting) for (const wake of [...startWaiters]) wake();
}

/**
 * Resolves after `ms`, or earlier once a song has started playing, but never while a song is still
 * loading (until the cap), so the library's pages do not race the song's first bytes.
 */
function quietStart(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    let timedOut = false;
    const finish = (): void => {
      startWaiters.delete(onSong);
      signal.removeEventListener('abort', finish);
      for (const t of timers) clearTimeout(t);
      resolve();
    };
    const onSong = (): void => {
      timers.push(setTimeout(finish, timedOut ? 0 : AFTER_START_MS));
    };
    startWaiters.add(onSong);
    signal.addEventListener('abort', finish);
    timers.push(
      setTimeout(() => {
        timedOut = true;
        if (!songStarting) finish();
      }, ms),
      setTimeout(finish, Math.max(ms, QUIET_CAP_MS)),
    );
  });
}

/**
 * A first visit has nothing cached and the whole library to sync: Home's songs (recently played and
 * favourites, two small requests) are shown while it runs, instead of after it (speed pass,
 * 2026-12-05). Never saved; the sync's result replaces it.
 */
async function seedHome(current: NonNullable<typeof active>): Promise<void> {
  try {
    const library = current.adapter.library(current.session);
    const [recent, favorites] = await Promise.all([
      library.recentlyPlayed(12),
      library.favorites({ start: 0, limit: 50 }),
    ]);
    if (active !== current || libraryStore.get().snapshot.syncedAt) return;
    const byId = new Map([...recent, ...favorites.items].map((t) => [t.id, t]));
    setSnapshot(buildSnapshot([...byId.values()], [], [], [], null));
  } catch (error) {
    debug('home seed failed; the sync brings everything', error);
  }
}

export function stopLibrary(): void {
  generation += 1;
  active?.stop();
  active = null;
  syncing = null;
  syncingFull = false;
  pendingPatches = [];
  missedIds = new Set();
  libraryStore.set({
    snapshot: emptySnapshot,
    index: new LibraryIndex(),
    sync: { status: 'idle', progress: null, mode: null, error: null },
    ready: false,
    persisted: true,
  });
}

/** Tell the other tabs of this browser, signed in as the same user, to refresh from the server. */
export function broadcastLibraryChange(): void {
  active?.broadcast();
}

const LIST_KEY = {
  track: 'tracks',
  album: 'albums',
  artist: 'artists',
  playlist: 'playlists',
} as const;

/** One patch over a snapshot: the new snapshot plus what changed, so the caller can write it. */
function applyPatch(
  snapshot: LibrarySnapshot,
  kind: CacheKind,
  update: (item: CacheItem) => CacheItem | null,
): { snapshot: LibrarySnapshot; changed: CacheItem[]; removed: string[] } {
  const listKey = LIST_KEY[kind];
  const changed: CacheItem[] = [];
  const removed: string[] = [];
  const next = (snapshot[listKey] as CacheItem[]).flatMap((item) => {
    const result = update(item);
    if (result === item) return [item];
    if (result === null) {
      removed.push(item.id);
      return [];
    }
    changed.push(result);
    return [result];
  });
  if (!changed.length && !removed.length) return { snapshot, changed, removed };
  const out = { ...snapshot, [listKey]: next } as LibrarySnapshot;
  if (kind === 'artist') {
    const ids = new Set(snapshot.albumArtists.map((a) => a.id));
    out.albumArtists = out.artists.filter((a) => ids.has(a.id));
  }
  return { snapshot: out, changed, removed };
}

/**
 * Apply a local change (favourite toggled, playlist renamed) to the snapshot and the disk cache at
 * once. The other tabs are told to refresh unless the caller asks to wait (an optimistic change
 * broadcasts once the server has it, so the other tab never reads the old state back). A patch made
 * while a sync runs is kept and replayed on the sync's result, which was read before the patch.
 * `persist: false` changes the screen only, for a change the server has not agreed to yet and that
 * must not outlive a reload without it (a rating waiting to be written); `persistItems` saves it.
 */
export function patchItems<K extends CacheKind>(
  kind: K,
  update: (item: CacheItem) => CacheItem | null,
  options: { broadcast?: boolean; persist?: boolean } = {},
): void {
  const state = libraryStore.get();
  const { snapshot, changed, removed } = applyPatch(state.snapshot, kind, update);
  if (!changed.length && !removed.length) return;
  const persist = options.persist !== false;
  if (syncing) pendingPatches.push({ kind, update, persist });
  setSnapshot(snapshot);
  if (active) {
    if (changed.length && persist) {
      void active.store.write(kind, changed).catch(swallow('cache write failed'));
    }
    if (removed.length) {
      void active.store.remove(kind, removed).catch(swallow('cache remove failed'));
    }
    if (options.broadcast !== false) active.broadcast();
  }
}

/** Save these items as the snapshot holds them now (after a `persist: false` patch). */
export function persistItems(kind: CacheKind, ids: readonly string[]): void {
  if (!active) return;
  const want = new Set(ids);
  const items = (libraryStore.get().snapshot[LIST_KEY[kind]] as CacheItem[]).filter((item) =>
    want.has(item.id),
  );
  if (items.length) void active.store.write(kind, items).catch(swallow('cache write failed'));
}

let ratingHeld: (id: string) => boolean = () => false;

/**
 * The rating code (its own chunk) names the songs whose rating it has not written yet: a push about
 * one of them keeps the rating on screen instead of the server's older one (F18).
 */
export function holdRatings(held: (id: string) => boolean): void {
  ratingHeld = held;
}

/**
 * What another device changed, from the server's push: patch the cached rows by id, and fetch the
 * tracks or albums the cache does not hold yet (an item outside the delta's reach). No broadcast:
 * every tab has its own socket.
 */
export async function applyUserDataChanges(changes: UserDataChange[]): Promise<void> {
  if (!changes.length) return;
  const byId = new Map(changes.map((c) => [c.itemId, c]));
  const merge =
    (kind: CacheKind) =>
    (item: CacheItem): CacheItem => {
      const change = byId.get(item.id);
      if (!change) return item;
      const next = {
        ...item,
        ...(change.isFavorite !== undefined ? { isFavorite: change.isFavorite } : {}),
        ...(change.playCount !== undefined ? { playCount: change.playCount } : {}),
        ...(change.lastPlayed !== undefined ? { lastPlayed: change.lastPlayed } : {}),
      } as CacheItem;
      // Only songs carry a rating (F18); `null` is a rating cleared on another device.
      if (kind === 'track' && change.rating !== undefined && !ratingHeld(item.id)) {
        const record = next as Record<string, unknown>;
        if (change.rating === null) delete record['rating'];
        else record['rating'] = change.rating;
      }
      const same = (['isFavorite', 'playCount', 'lastPlayed', 'rating'] as const).every(
        (key) => (next as Record<string, unknown>)[key] === (item as Record<string, unknown>)[key],
      );
      return same ? item : next;
    };
  const known = new Set<string>();
  const { snapshot } = libraryStore.get();
  for (const kind of ['track', 'album', 'artist', 'playlist'] as const) {
    for (const item of snapshot[LIST_KEY[kind]] as CacheItem[]) {
      if (byId.has(item.id)) known.add(item.id);
    }
    patchItems(kind, merge(kind), { broadcast: false });
  }
  // The push names whatever any device touched, films included: one request for the unknown ids,
  // sorted by the type the server returns, and no more than a page of them per push (a bigger
  // batch is the delta's job).
  const missing = changes
    .map((c) => c.itemId)
    .filter((id) => !known.has(id))
    .slice(0, PUSH_FETCH_LIMIT);
  const current = active;
  if (!missing.length || !current) return;
  let fetched: Awaited<ReturnType<ReturnType<ServerAdapter['library']>['musicByIds']>>;
  try {
    fetched = await current.adapter.library(current.session).musicByIds(missing);
  } catch (error) {
    // Kept for the next refresh: the delta cannot bring them (ADR 0013).
    if (active === current) for (const id of missing) missedIds.add(id);
    debug('push fetch failed', error);
    return;
  }
  if (active !== current) return;
  if (fetched.tracks.length) addItems('track', fetched.tracks);
  if (fetched.albums.length) addItems('album', fetched.albums);
}

/** Unknown ids fetched per push, at most; the ones past it reach the cache through the next sync. */
export const PUSH_FETCH_LIMIT = 100;

/** Add brand-new items (a created playlist) to the snapshot and the cache. */
export function addItems(kind: CacheKind, items: CacheItem[]): void {
  const state = libraryStore.get();
  const listKey = LIST_KEY[kind];
  const existing = new Set((state.snapshot[listKey] as CacheItem[]).map((i) => i.id));
  const fresh = [
    ...new Map(items.filter((i) => !existing.has(i.id)).map((i) => [i.id, i])).values(),
  ];
  if (!fresh.length) return;
  setSnapshot({
    ...state.snapshot,
    [listKey]: [...(state.snapshot[listKey] as CacheItem[]), ...fresh],
  } as LibrarySnapshot);
  if (active) {
    void active.store.write(kind, fresh).catch(swallow('cache write failed'));
    active.broadcast();
  }
}
