/**
 * Downloads for offline play (F34, F38): albums, playlists, artists and single songs, kept on the
 * device as files with a manifest beside them.
 *
 * The manager is a queue of one job per song, two at a time. Each job asks the platform's storage
 * how much of the file it already has and, when that is more than nothing, asks the server for the
 * rest with an HTTP `Range`; a server that answers with the whole file instead starts it over. What
 * arrives is committed every few megabytes, so a reload or a pause loses at most that much. A
 * network failure or a busy server is tried again after 1, 2, 4, 8 seconds (capped), then marked
 * failed; a refusal (401, 403, 404) fails at once; a full disk (`QuotaExceededError`) removes the
 * partial file, fails the song and stops the queue until the person retries or resumes.
 *
 * Everything the queue knows is in the manifest (IndexedDB on web): the groups asked for, and per
 * song its state, attempts and, once done, the file's size, container, bitrate and date. A reload
 * reads it back and carries on. On start the manager also sweeps the storage: a file without a
 * manifest row is deleted, and a finished row whose file is missing or the wrong size is queued again.
 *
 * Storage and fetch are ports, so the whole thing is tested in Node with fakes; the web app gives it
 * the Origin Private File System and `fetch`.
 */
import { diffTrackIds, releasedIds, uniqueIds, unchanged } from './keep-synced';
import type { Track } from './models';
import type { StreamQuality } from './server-adapter';
import type { Store } from './store';
import { createStore } from './store';

export type DownloadKind = 'album' | 'playlist' | 'artist' | 'track';

/** Something the person asked to download, with its songs in order. */
export interface DownloadGroup {
  /** `groupKey(account, kind, id)`. */
  key: string;
  kind: DownloadKind;
  id: string;
  /** Whose download this is: `downloadAccount(serverId, userId)`. */
  account: string;
  name: string;
  subtitle?: string | undefined;
  imageId?: string | undefined;
  trackIds: string[];
  /** ISO datetime; groups download in the order they were asked for. */
  addedAt: string;
  paused: boolean;
}

export interface DownloadedFile {
  /** The file's name in the storage, which is also the manifest key. */
  name: string;
  bytes: number;
  /** Lower case, for example "flac" or "mp3". */
  container: string;
  /** Bits per second the server was asked for; 0 is the original file. */
  bitrate: number;
  downloadedAt: string;
}

export type DownloadFailure = 'quota' | 'http' | 'network';

export interface DownloadRecord {
  /** `downloadKey(account, trackId)`. */
  key: string;
  trackId: string;
  account: string;
  /** The song as it was when asked for, so the list and offline playback need no server. */
  track: Track;
  state: 'queued' | 'failed' | 'done';
  attempts: number;
  failure?: DownloadFailure | undefined;
  file?: DownloadedFile | undefined;
  /**
   * Bits per second asked for when the partial file on the device was started (0 the original). A
   * resume at another quality starts the file over rather than append one encoding to another.
   */
  partialBitrate?: number | undefined;
  /**
   * Asked to download again at the quality set now (F35). The song stays done with its file, and
   * playable, until its new download starts.
   */
  redownload?: true | undefined;
}

/** Where the manifest lives (IndexedDB on web). Every write is one row. */
export interface DownloadManifest {
  load(): Promise<{ groups: DownloadGroup[]; records: DownloadRecord[] }>;
  putGroup(group: DownloadGroup): Promise<void>;
  deleteGroup(key: string): Promise<void>;
  putRecord(record: DownloadRecord): Promise<void>;
  deleteRecord(key: string): Promise<void>;
  clear(): Promise<void>;
}

export interface DownloadWriter {
  write(chunk: Uint8Array): Promise<void>;
  /** Commits what was written. */
  close(): Promise<void>;
  /** Drops what was written since the writer opened. */
  abort(): Promise<void>;
}

/** Flat file storage (the Origin Private File System on web). */
export interface DownloadStorage {
  /** Bytes in the file; 0 when there is none. */
  size(name: string): Promise<number>;
  /** A writer that starts at `offset`, keeping what is before it; 0 starts the file empty. */
  open(name: string, offset: number): Promise<DownloadWriter>;
  /** Resolves when the file is gone, whether or not it was there. */
  remove(name: string): Promise<void>;
  list(): Promise<string[]>;
}

/** The part of a `fetch` response the manager reads. */
export interface DownloadResponse {
  status: number;
  headers: { get(name: string): string | null };
  body: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
      cancel(reason?: unknown): Promise<void>;
    };
  } | null;
}

export type DownloadFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<DownloadResponse>;

export interface DownloadManagerDeps {
  storage: DownloadStorage;
  manifest: DownloadManifest;
  fetch: DownloadFetch;
  /**
   * The URL for this song of this server at this quality; `null` when it cannot be fetched now
   * (signed out, signed in to another server, offline). Such songs wait for `kick()`.
   */
  source: (track: Track, quality: StreamQuality, account: string) => string | null;
  /** The quality for this song's download starting now (`downloadQualityFor(settings, track)`). */
  quality: (track: Track) => StreamQuality;
  concurrency?: number;
  maxAttempts?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  /** Bytes between commits of a file being written. */
  checkpointBytes?: number;
  /** Least time between two progress updates of the store. */
  progressIntervalMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => Date;
}

export type DownloadGroupStatus = 'queued' | 'downloading' | 'paused' | 'failed' | 'done';

export interface DownloadGroupView {
  group: DownloadGroup;
  status: DownloadGroupStatus;
  /** Songs finished. */
  done: number;
  total: number;
  /** 0 to 1, finished songs plus the parts of the ones downloading. */
  progress: number;
  /** Bytes on the device for this group, partial files being written included. */
  bytes: number;
  failure: DownloadFailure | null;
  /** Songs that failed and wait for a retry. */
  failed: number;
}

export interface DownloadsSnapshot {
  ready: boolean;
  groups: DownloadGroupView[];
  /** Finished songs by `downloadKey`. A new map whenever one is added or removed. */
  done: ReadonlyMap<string, DownloadRecord>;
  /** Bytes of every finished file. */
  bytes: number;
  /** The queue stopped because the device is full. */
  failure: 'quota' | null;
}

export const emptyDownloads: DownloadsSnapshot = {
  ready: false,
  groups: [],
  done: new Map(),
  bytes: 0,
  failure: null,
};

/** Percent-encodes everything but letters and digits, so `_` can join two ids unambiguously. */
function encodePart(value: string): string {
  return encodeURIComponent(value).replace(
    /[^A-Za-z0-9%]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

/**
 * One person on one server: downloads belong to the account that asked for them, so another person
 * signing in to the same server in the same browser neither sees nor plays them.
 */
export function downloadAccount(serverId: string, userId: string): string {
  return `${encodePart(serverId)}~${encodePart(userId)}`;
}

/** The manifest key and file name of one song of one account. */
export function downloadKey(account: string, trackId: string): string {
  return `${encodePart(account)}_${encodePart(trackId)}`;
}

export function groupKey(account: string, kind: DownloadKind, id: string): string {
  return `${encodePart(account)}_${kind}_${encodePart(id)}`;
}

/** `bytes 100-199/1000` → start and total; `null` when absent or malformed. */
export function parseContentRange(
  value: string | null,
): { start: number; total: number | null } | null {
  const match = value ? /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(value.trim()) : null;
  if (!match) return null;
  const start = Number(match[1]);
  const total = match[3] === '*' ? null : Number(match[3]);
  return { start, total };
}

const CONTAINER_BY_TYPE: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/aac': 'aac',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
};

/** The container of a finished file: the server's answer first, then what the song says. */
export function containerFor(track: Track, contentType: string | null): string {
  const type = contentType?.split(';')[0]?.trim().toLowerCase();
  const fromType = type ? CONTAINER_BY_TYPE[type] : undefined;
  return fromType ?? track.container ?? track.codec ?? 'audio';
}

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('name' in error)) return false;
  const name = (error as { name: unknown }).name;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

interface Running {
  controller: AbortController;
  received: number;
  total: number;
  /** Why the job was stopped from outside; `null` while it should run. */
  stop: 'pause' | 'remove' | null;
  finished: Promise<void>;
}

type Outcome = 'done' | 'restart' | { retry: DownloadFailure } | { fail: DownloadFailure };

export interface DownloadRequest {
  kind: DownloadKind;
  id: string;
  account: string;
  name: string;
  subtitle?: string | undefined;
  imageId?: string | undefined;
}

/** Bits per second a download at this quality is kept at; 0 is the original file. */
export function bitrateOf(quality: StreamQuality): number {
  return quality === 'original' ? 0 : quality.maxBitrate;
}

export class DownloadManager {
  readonly store: Store<DownloadsSnapshot> = createStore(emptyDownloads);
  private readonly deps: Required<Omit<DownloadManagerDeps, 'sleep' | 'now'>> &
    Pick<DownloadManagerDeps, 'sleep' | 'now'>;
  private groups = new Map<string, DownloadGroup>();
  private records = new Map<string, DownloadRecord>();
  private running = new Map<string, Running>();
  /** Songs whose source was `null`; skipped until `kick()`. */
  private blocked = new Set<string>();
  private halted: 'quota' | null = null;
  private ready = false;
  private destroyed = false;
  private lastProgress = 0;
  private doneCache: Map<string, DownloadRecord> | null = null;
  /** Finished songs no group holds that `remove` kept for the player. */
  private kept = new Set<string>();
  /** Songs the players use now (the last `keep` given); a download again waits for them. */
  private inUse: ReadonlySet<string> = new Set();

  constructor(deps: DownloadManagerDeps) {
    this.deps = {
      concurrency: 2,
      maxAttempts: 5,
      backoffMs: 1000,
      maxBackoffMs: 30_000,
      checkpointBytes: 4 * 1024 * 1024,
      progressIntervalMs: 250,
      ...deps,
    };
  }

  get snapshot(): DownloadsSnapshot {
    return this.store.get();
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return (this.deps.sleep ?? defaultSleep)(ms, signal);
  }

  /**
   * Reads the manifest, sweeps the storage against it and starts the queue. A manager that does not
   * run the queue (`sweep: false`, web: another tab downloads) only reads: the tab downloading owns
   * the files, and partial ones it adds after this read must not look stray here.
   */
  async init({ sweep = true }: { sweep?: boolean } = {}): Promise<void> {
    if (!sweep) {
      await this.reload();
      return;
    }
    const { groups, records } = await this.deps.manifest.load();
    for (const record of records) this.records.set(record.key, record);
    const sorted = [...groups].sort((a, b) => a.addedAt.localeCompare(b.addedAt));
    for (const group of sorted) {
      // A song whose row never made it (a reload between the two writes) is not in the group.
      const trackIds = group.trackIds.filter((id) =>
        this.records.has(downloadKey(group.account, id)),
      );
      const kept = trackIds.length === group.trackIds.length ? group : { ...group, trackIds };
      if (kept !== group) await this.deps.manifest.putGroup(kept);
      this.groups.set(group.key, kept);
    }
    const owned = this.ownedKeys();
    for (const key of [...this.records.keys()]) {
      if (owned.has(key)) continue;
      this.records.delete(key);
      await this.deps.manifest.deleteRecord(key);
    }
    for (const name of await this.deps.storage.list()) {
      if (!this.records.has(name)) await this.deps.storage.remove(name);
    }
    for (const record of [...this.records.values()]) {
      if (record.state !== 'done') continue;
      const size = await this.deps.storage.size(record.key);
      if (record.file && size === record.file.bytes) continue;
      await this.deps.storage.remove(record.key);
      await this.write({ ...record, state: 'queued', file: undefined, attempts: 0 });
    }
    this.ready = true;
    this.emit();
    this.pump();
  }

  /**
   * Reads the manifest again, without touching the storage: a manager that does not run the queue
   * follows the one that does. Does nothing while jobs run here.
   */
  async reload(): Promise<void> {
    if (this.running.size > 0 || this.destroyed) return;
    const { groups, records } = await this.deps.manifest.load();
    if (this.running.size > 0 || this.destroyed) return;
    this.records = new Map(records.map((record) => [record.key, record]));
    this.groups = new Map(
      [...groups]
        .sort((a, b) => a.addedAt.localeCompare(b.addedAt))
        .map((group) => [group.key, group]),
    );
    this.doneCache = null;
    this.ready = true;
    this.emit();
    this.pump();
  }

  /** Download these songs as one group; asking again for the same group adds any new songs and resumes it. */
  async add(request: DownloadRequest, tracks: readonly Track[]): Promise<DownloadGroup> {
    const key = groupKey(request.account, request.kind, request.id);
    const existing = this.groups.get(key);
    const ids = [...(existing?.trackIds ?? [])];
    for (const track of tracks) {
      if (!ids.includes(track.id)) ids.push(track.id);
      const recordKey = downloadKey(request.account, track.id);
      const record = this.records.get(recordKey);
      if (!record) {
        await this.write({
          key: recordKey,
          trackId: track.id,
          account: request.account,
          track,
          state: 'queued',
          attempts: 0,
        });
      } else if (record.state === 'failed') {
        await this.write({ ...record, state: 'queued', attempts: 0, failure: undefined });
      }
    }
    const group: DownloadGroup = {
      key,
      kind: request.kind,
      id: request.id,
      account: request.account,
      name: request.name,
      subtitle: request.subtitle,
      imageId: request.imageId,
      trackIds: ids,
      addedAt: existing?.addedAt ?? this.now().toISOString(),
      paused: false,
    };
    this.groups.set(key, group);
    await this.deps.manifest.putGroup(group);
    this.halted = null;
    this.emit();
    this.pump();
    return group;
  }

  /** Stops this group's songs where they are; what arrived stays for a `Range` resume. */
  async pause(key: string): Promise<void> {
    const group = this.groups.get(key);
    if (!group || group.paused) return;
    await this.putGroup({ ...group, paused: true });
    for (const [recordKey, run] of this.running) {
      if (!this.runnable(recordKey)) {
        run.stop = 'pause';
        run.controller.abort();
      }
    }
    this.emit();
  }

  async resume(key: string): Promise<void> {
    const group = this.groups.get(key);
    if (!group) return;
    if (group.paused) await this.putGroup({ ...group, paused: false });
    this.halted = null;
    this.emit();
    this.pump();
  }

  /** Queues this group's failed songs again from their first attempt, and resumes it. */
  async retry(key: string): Promise<void> {
    const group = this.groups.get(key);
    if (!group) return;
    for (const id of group.trackIds) {
      const record = this.records.get(downloadKey(group.account, id));
      if (record?.state === 'failed') {
        await this.write({ ...record, state: 'queued', attempts: 0, failure: undefined });
      }
    }
    await this.resume(key);
  }

  /**
   * Removes the group, and the files of its songs no other group holds. Running jobs are stopped
   * first, so nothing is written after the file is gone. A finished song in `keep` (web: the one
   * playing) stays until `prune` lets it go.
   */
  async remove(key: string, keep: ReadonlySet<string> = new Set()): Promise<void> {
    this.inUse = keep;
    const group = this.groups.get(key);
    if (!group) return;
    this.groups.delete(key);
    await this.deps.manifest.deleteGroup(key);
    const owned = this.ownedKeys();
    for (const id of group.trackIds) {
      const recordKey = downloadKey(group.account, id);
      if (owned.has(recordKey)) continue;
      if (keep.has(recordKey) && this.records.get(recordKey)?.state === 'done') {
        this.kept.add(recordKey);
      } else {
        await this.drop(recordKey);
      }
    }
    this.emit();
    this.pump();
  }

  /**
   * Brings a group in line with the songs its source lists now (F37, a kept playlist after a library
   * sync): songs added are queued, songs gone leave the device unless another group holds them (a
   * finished one in `keep`, web: the one playing, stays until `prune` lets it go), and the group
   * takes the new order, and the name and artwork in `details` (a rename on the server). Resolves
   * with how many songs were added and removed; `null` when there is no such group.
   */
  async sync(
    key: string,
    tracks: readonly Track[],
    keep: ReadonlySet<string> = new Set(),
    details: Partial<Pick<DownloadGroup, 'name' | 'imageId'>> = {},
  ): Promise<{ added: number; removed: number } | null> {
    this.inUse = keep;
    const group = this.groups.get(key);
    if (!group) return null;
    const ids = uniqueIds(tracks.map((track) => track.id));
    const first = diffTrackIds(group.trackIds, ids);
    const renamed =
      (details.name !== undefined && details.name !== group.name) ||
      ('imageId' in details && details.imageId !== group.imageId);
    if (unchanged(first) && !renamed) return { added: 0, removed: 0 };
    const byId = new Map(tracks.map((track) => [track.id, track]));
    const created: string[] = [];
    for (const id of ids) {
      const recordKey = downloadKey(group.account, id);
      const record = this.records.get(recordKey);
      const track = byId.get(id);
      if (!track) continue;
      if (!record) {
        created.push(recordKey);
        await this.write({
          key: recordKey,
          trackId: id,
          account: group.account,
          track,
          state: 'queued',
          attempts: 0,
        });
      } else if (record.state === 'failed' && first.added.includes(id)) {
        await this.write({ ...record, state: 'queued', attempts: 0, failure: undefined });
      }
    }
    // The group may have changed while the rows were written (another tab's add, a remove): the
    // diff that is applied is against the group as it is now.
    const now = this.groups.get(key);
    if (!now) {
      const owned = this.ownedKeys();
      for (const recordKey of created) if (!owned.has(recordKey)) await this.drop(recordKey);
      return null;
    }
    const diff = diffTrackIds(now.trackIds, ids);
    const released = releasedIds(this.groups.values(), group.account, diff.removed, key);
    await this.putGroup({ ...now, ...details, trackIds: diff.next });
    for (const id of released) {
      const recordKey = downloadKey(group.account, id);
      if (keep.has(recordKey) && this.records.get(recordKey)?.state === 'done') {
        this.kept.add(recordKey);
      } else {
        await this.drop(recordKey);
      }
    }
    if (diff.added.length) this.halted = null;
    this.emit();
    this.pump();
    return { added: diff.added.length, removed: diff.removed.length };
  }

  /**
   * Drops the songs `remove` kept, but those in `keep` and those a group holds again. The next
   * `init` sweeps any that are left.
   */
  async prune(keep: ReadonlySet<string> = new Set()): Promise<void> {
    this.inUse = keep;
    // A song waiting to download again while it played may start now.
    this.pump();
    if (!this.kept.size) return;
    const owned = this.ownedKeys();
    let dropped = false;
    for (const key of [...this.kept]) {
      if (keep.has(key)) continue;
      this.kept.delete(key);
      if (owned.has(key)) continue;
      await this.drop(key);
      dropped = true;
    }
    if (dropped) this.emit();
  }

  /** Removes every group and song of one account (a sign-out the person asked for). */
  async removeAccount(account: string): Promise<void> {
    for (const group of [...this.groups.values()]) {
      if (group.account === account) await this.remove(group.key);
    }
    for (const record of [...this.records.values()]) {
      if (record.account === account) await this.drop(record.key);
    }
    this.emit();
  }

  /** Removes every download and every file in the storage, listed in the manifest or not. */
  async clear(): Promise<void> {
    const runs = [...this.running.values()];
    // Emptied before the jobs stop, so a job's end starts nothing and writes nothing back.
    this.groups.clear();
    this.records.clear();
    await Promise.all(runs.map((run) => this.stop(run, 'remove')));
    this.doneCache = null;
    this.blocked.clear();
    this.kept.clear();
    this.halted = null;
    await this.deps.manifest.clear();
    for (const name of await this.deps.storage.list()) await this.deps.storage.remove(name);
    this.emit();
  }

  /**
   * This account's finished songs, held by a group, kept at another quality than a download starting
   * now would ask for and not yet asked to download again (F35: the download quality changed).
   */
  outdated(account: string): DownloadRecord[] {
    const owned = this.ownedKeys();
    return [...this.records.values()].filter(
      (record) =>
        record.account === account &&
        record.state === 'done' &&
        !record.redownload &&
        owned.has(record.key) &&
        record.file !== undefined &&
        record.file.bitrate !== bitrateOf(this.deps.quality(record.track)),
    );
  }

  /**
   * Downloads this account's `outdated` songs again at the quality asked for now. Each stays done
   * with its file until its new download starts, in the queue's order; a song in `keep` (web: the
   * one playing and the next) waits until a later `prune` or `remove` no longer keeps it. Resolves
   * with how many songs were asked for.
   */
  async redownload(account: string, keep: ReadonlySet<string> = new Set()): Promise<number> {
    this.inUse = keep;
    const records = this.outdated(account);
    for (const record of records) await this.write({ ...record, redownload: true });
    if (records.length) {
      this.halted = null;
      this.emit();
      this.pump();
    }
    return records.length;
  }

  /**
   * Stops the songs downloading now, keeping what arrived; each goes back to the queue, and starts
   * again when `source` gives it a URL (F35: Wi-Fi only and the network changed to mobile data).
   */
  async interrupt(): Promise<void> {
    await Promise.all([...this.running.values()].map((run) => this.stop(run, 'pause')));
  }

  /**
   * How many songs download at once; 0 holds the queue (web: another tab of the same browser is
   * downloading). Raising it starts the queue.
   */
  setConcurrency(concurrency: number): void {
    this.deps.concurrency = Math.max(0, concurrency);
    this.pump();
  }

  /** Try the songs whose source was not there again (after a sign-in). */
  kick(): void {
    this.blocked.clear();
    this.pump();
  }

  /** Stops every job, keeping what arrived; nothing starts after this. */
  async destroy(): Promise<void> {
    this.destroyed = true;
    await Promise.all([...this.running.values()].map((run) => this.stop(run, 'pause')));
  }

  /** This song's record in any state, if a group holds it. */
  recordOf(account: string, trackId: string): DownloadRecord | undefined {
    return this.records.get(downloadKey(account, trackId));
  }

  /** The finished record of this song, if it has one. */
  downloaded(account: string, trackId: string): DownloadRecord | undefined {
    const record = this.records.get(downloadKey(account, trackId));
    return record?.state === 'done' ? record : undefined;
  }

  private stop(run: Running, why: 'pause' | 'remove'): Promise<void> {
    run.stop = why;
    run.controller.abort();
    return run.finished;
  }

  private async drop(recordKey: string): Promise<void> {
    const run = this.running.get(recordKey);
    if (run) await this.stop(run, 'remove');
    this.records.delete(recordKey);
    this.doneCache = null;
    this.blocked.delete(recordKey);
    await this.deps.manifest.deleteRecord(recordKey);
    // By name, whatever the manifest said: a partial file has no row of its own.
    await this.deps.storage.remove(recordKey);
  }

  private async putGroup(group: DownloadGroup): Promise<void> {
    this.groups.set(group.key, group);
    await this.deps.manifest.putGroup(group);
  }

  /** Keeps a record in memory and in the manifest; a record removed meanwhile stays removed. */
  private async write(record: DownloadRecord, onlyIfKept = false): Promise<void> {
    if (onlyIfKept && !this.records.has(record.key)) return;
    const before = this.records.get(record.key);
    this.records.set(record.key, record);
    if ((before?.state === 'done') !== (record.state === 'done')) this.doneCache = null;
    await this.deps.manifest.putRecord(record);
  }

  private ownedKeys(): Set<string> {
    const keys = new Set<string>();
    for (const group of this.groups.values()) {
      for (const id of group.trackIds) keys.add(downloadKey(group.account, id));
    }
    return keys;
  }

  /** True when some group holding this song is not paused. */
  private runnable(recordKey: string): boolean {
    for (const group of this.groups.values()) {
      if (group.paused) continue;
      if (group.trackIds.some((id) => downloadKey(group.account, id) === recordKey)) return true;
    }
    return false;
  }

  private nextJob(): DownloadRecord | undefined {
    for (const group of this.groups.values()) {
      if (group.paused) continue;
      for (const id of group.trackIds) {
        const key = downloadKey(group.account, id);
        const record = this.records.get(key);
        if (!record || this.running.has(key) || this.blocked.has(key)) continue;
        if (record.state === 'queued') return record;
        if (record.state === 'done' && record.redownload && !this.inUse.has(key)) return record;
      }
    }
    return undefined;
  }

  private pump(): void {
    if (!this.ready || this.destroyed || this.halted) return;
    while (this.running.size < this.deps.concurrency) {
      const record = this.nextJob();
      if (!record) return;
      this.start(record);
    }
  }

  private start(record: DownloadRecord): void {
    const run: Running = {
      controller: new AbortController(),
      received: 0,
      total: 0,
      stop: null,
      finished: Promise.resolve(),
    };
    this.running.set(record.key, run);
    run.finished = this.job(record.key, run)
      .catch(() => undefined)
      .finally(() => {
        this.running.delete(record.key);
        this.emit();
        this.pump();
      });
    this.emit();
  }

  private async job(key: string, run: Running): Promise<void> {
    let restarts = 0;
    for (;;) {
      const record = this.records.get(key);
      if (!record || run.stop) return;
      const quality = this.deps.quality(record.track);
      const url = this.deps.source(record.track, quality, record.account);
      if (!url) {
        this.blocked.add(key);
        return;
      }
      if (record.state === 'done') {
        // A download again starting: the old file goes, unless it already has this quality.
        if (record.file?.bitrate === bitrateOf(quality)) {
          await this.write({ ...record, redownload: undefined }, true);
          return;
        }
        await this.write(
          {
            ...record,
            state: 'queued',
            attempts: 0,
            failure: undefined,
            file: undefined,
            partialBitrate: undefined,
            redownload: undefined,
          },
          true,
        );
        continue;
      }
      let outcome: Outcome;
      try {
        outcome = await this.transfer(record, run, url, quality);
      } catch (error) {
        if (run.stop) return;
        if (isQuotaError(error)) {
          await this.deps.storage.remove(key).catch(() => undefined);
          await this.fail(key, 'quota');
          this.halted = 'quota';
          return;
        }
        outcome = { retry: 'network' };
      }
      if (outcome === 'done') return;
      if (outcome === 'restart') {
        restarts += 1;
        if (restarts <= 2) continue;
        outcome = { retry: 'http' };
      }
      if ('fail' in outcome) {
        await this.fail(key, outcome.fail);
        return;
      }
      const current = this.records.get(key);
      if (!current) return;
      const attempts = current.attempts + 1;
      if (attempts >= this.deps.maxAttempts) {
        await this.fail(key, outcome.retry);
        return;
      }
      await this.write({ ...current, attempts, failure: outcome.retry }, true);
      const delay = Math.min(this.deps.backoffMs * 2 ** (attempts - 1), this.deps.maxBackoffMs);
      await this.sleep(delay, run.controller.signal);
    }
  }

  private async fail(key: string, failure: DownloadFailure): Promise<void> {
    const record = this.records.get(key);
    if (!record) return;
    await this.write({ ...record, state: 'failed', failure }, true);
  }

  private async transfer(
    record: DownloadRecord,
    run: Running,
    url: string,
    quality: StreamQuality,
  ): Promise<Outcome> {
    const { storage } = this.deps;
    const bitrate = bitrateOf(quality);
    let offset = await storage.size(record.key);
    if (offset > 0 && record.partialBitrate !== bitrate) {
      // Bytes of another encoding (or of unknown origin): start the file over.
      await storage.remove(record.key);
      offset = 0;
    }
    if (offset === 0 && record.partialBitrate !== bitrate) {
      await this.write({ ...record, partialBitrate: bitrate }, true);
    }
    const headers: Record<string, string> = offset > 0 ? { Range: `bytes=${offset}-` } : {};
    const response = await this.deps.fetch(url, { headers, signal: run.controller.signal });
    const { status } = response;
    const drain = () =>
      response.body
        ?.getReader()
        .cancel()
        .catch(() => undefined);
    if (status === 416) {
      // What is on the device is not a prefix the server recognises: start the file over.
      void drain();
      await storage.remove(record.key);
      return 'restart';
    }
    if (status === 408 || status === 429 || status >= 500) {
      void drain();
      return { retry: 'http' };
    }
    if (status >= 400) {
      void drain();
      return { fail: 'http' };
    }
    if (status !== 200 && status !== 206) {
      void drain();
      return { retry: 'http' };
    }
    let total: number | null;
    if (status === 206) {
      const range = parseContentRange(response.headers.get('content-range'));
      if (!range || range.start !== offset) {
        void drain();
        await storage.remove(record.key);
        return 'restart';
      }
      total = range.total;
    } else {
      // The whole file: whatever was there is replaced.
      offset = 0;
      const length = Number(response.headers.get('content-length'));
      total = Number.isFinite(length) && length > 0 ? length : null;
    }
    if (!response.body) return { retry: 'network' };
    run.received = offset;
    run.total = total ?? 0;
    const reader = response.body.getReader();
    let writer = await storage.open(record.key, offset);
    let sinceCommit = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        await writer.write(value);
        run.received += value.byteLength;
        sinceCommit += value.byteLength;
        if (sinceCommit >= this.deps.checkpointBytes) {
          await writer.close();
          writer = await storage.open(record.key, run.received);
          sinceCommit = 0;
        }
        this.progress();
      }
      await writer.close();
    } catch (error) {
      // Keep what arrived (a pause, a dropped connection): the next attempt asks for the rest.
      await writer.close().catch(() => writer.abort().catch(() => undefined));
      void reader.cancel().catch(() => undefined);
      throw error;
    }
    if (total !== null && run.received !== total) return { retry: 'network' };
    await this.write(
      {
        ...record,
        state: 'done',
        attempts: 0,
        failure: undefined,
        partialBitrate: undefined,
        file: {
          name: record.key,
          bytes: run.received,
          container: containerFor(record.track, response.headers.get('content-type')),
          bitrate,
          downloadedAt: this.now().toISOString(),
        },
      },
      true,
    );
    return 'done';
  }

  private progress(): void {
    const now = Date.now();
    if (now - this.lastProgress < this.deps.progressIntervalMs) return;
    this.lastProgress = now;
    this.emit();
  }

  private doneMap(): Map<string, DownloadRecord> {
    if (!this.doneCache) {
      this.doneCache = new Map([...this.records].filter(([, record]) => record.state === 'done'));
    }
    return this.doneCache;
  }

  private emit(): void {
    const done = this.doneMap();
    let bytes = 0;
    for (const record of done.values()) bytes += record.file?.bytes ?? 0;
    const groups = [...this.groups.values()].map((group) => this.view(group));
    this.store.set({ ready: this.ready, groups, done, bytes, failure: this.halted });
  }

  private view(group: DownloadGroup): DownloadGroupView {
    let done = 0;
    let part = 0;
    let bytes = 0;
    let running = 0;
    let queued = 0;
    let failure: DownloadFailure | null = null;
    let failed = 0;
    for (const id of group.trackIds) {
      const key = downloadKey(group.account, id);
      const record = this.records.get(key);
      const run = this.running.get(key);
      if (record?.state === 'done') {
        done += 1;
        bytes += record.file?.bytes ?? 0;
      } else if (run) {
        running += 1;
        bytes += run.received;
        if (run.total > 0) part += Math.min(1, run.received / run.total);
      } else if (record?.state === 'failed') {
        failed += 1;
        failure ??= record.failure ?? 'network';
      } else {
        queued += 1;
      }
    }
    const total = group.trackIds.length;
    const status: DownloadGroupStatus =
      total > 0 && done === total
        ? 'done'
        : group.paused
          ? 'paused'
          : running > 0
            ? 'downloading'
            : failure && (queued === 0 || this.halted)
              ? 'failed'
              : 'queued';
    return {
      group,
      status,
      done,
      total,
      progress: total ? (done + part) / total : 0,
      bytes,
      failure,
      failed,
    };
  }
}

export interface StorageEstimate {
  usage?: number | undefined;
  quota?: number | undefined;
}

export interface QuotaSummary {
  /** Bytes the downloads take. */
  downloads: number;
  /** Bytes this site uses in all (downloads, the library cache, the app's own files). */
  used: number;
  /** Bytes the browser allows this site; 0 when it does not say. */
  quota: number;
  /** Bytes left before the browser refuses a write. */
  free: number;
  /** `used / quota`, 0 to 1. */
  fraction: number;
}

/** What the Downloads screen shows from `navigator.storage.estimate()` and the manifest. */
export function quotaSummary(estimate: StorageEstimate | null, downloads: number): QuotaSummary {
  const used = Math.max(estimate?.usage ?? 0, downloads);
  const quota = Math.max(0, estimate?.quota ?? 0);
  return {
    downloads,
    used,
    quota,
    free: quota ? Math.max(0, quota - used) : 0,
    fraction: quota ? Math.min(1, used / quota) : 0,
  };
}

/** `1536` → `1.5 KB`; binary units with one decimal under 100, Latin figures in every language. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = unit === 0 || value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${shown} ${units[unit]}`;
}
