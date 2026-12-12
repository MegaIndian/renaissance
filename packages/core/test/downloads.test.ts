import { describe, expect, it } from 'vitest';

import {
  DownloadManager,
  bitrateOf,
  containerFor,
  downloadAccount,
  downloadKey,
  formatBytes,
  groupKey,
  parseContentRange,
  quotaSummary,
} from '../src/downloads';
import type {
  DownloadFetch,
  DownloadGroup,
  DownloadManagerDeps,
  DownloadManifest,
  DownloadRecord,
  DownloadResponse,
  DownloadStorage,
  DownloadWriter,
} from '../src/downloads';
import { current } from '../src/queue';
import { chooseSource, Player } from '../src/playback';
import type { AudioEvent, AudioPort } from '../src/playback';
import {
  defaultSettings,
  downloadQualityFor,
  downloadsAllowed,
  parseSettings,
} from '../src/settings';
import type { ServerAdapter, StreamQuality } from '../src/server-adapter';
import type { Track } from '../src/models';
import { session, track } from './fixtures';

const SERVER = 's1';

function bytes(id: string, length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (id.charCodeAt(id.length - 1) + i) % 256);
}

function quotaError(): Error {
  return Object.assign(new Error('full'), { name: 'QuotaExceededError' });
}

/** The Origin Private File System, in memory: writes are kept only once the writer closes. */
class FakeStorage implements DownloadStorage {
  files = new Map<string, Uint8Array>();
  quota = Number.POSITIVE_INFINITY;
  opened: { name: string; offset: number }[] = [];

  private usedExcept(name: string): number {
    let total = 0;
    for (const [n, f] of this.files) if (n !== name) total += f.length;
    return total;
  }

  size(name: string): Promise<number> {
    return Promise.resolve(this.files.get(name)?.length ?? 0);
  }

  open(name: string, offset: number): Promise<DownloadWriter> {
    this.opened.push({ name, offset });
    const pending = [...(this.files.get(name) ?? new Uint8Array()).slice(0, offset)];
    return Promise.resolve({
      write: (chunk) => {
        if (this.usedExcept(name) + pending.length + chunk.length > this.quota) {
          return Promise.reject(quotaError());
        }
        pending.push(...chunk);
        return Promise.resolve();
      },
      close: () => {
        this.files.set(name, Uint8Array.from(pending));
        return Promise.resolve();
      },
      abort: () => Promise.resolve(),
    });
  }

  remove(name: string): Promise<void> {
    this.files.delete(name);
    return Promise.resolve();
  }

  list(): Promise<string[]> {
    return Promise.resolve([...this.files.keys()]);
  }
}

/** IndexedDB, in memory; a second manager over the same instance is a reload. */
class FakeManifest implements DownloadManifest {
  groups = new Map<string, DownloadGroup>();
  records = new Map<string, DownloadRecord>();
  private clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }
  load() {
    return Promise.resolve({
      groups: [...this.groups.values()].map((g) => this.clone(g)),
      records: [...this.records.values()].map((r) => this.clone(r)),
    });
  }
  putGroup(group: DownloadGroup) {
    this.groups.set(group.key, this.clone(group));
    return Promise.resolve();
  }
  deleteGroup(key: string) {
    this.groups.delete(key);
    return Promise.resolve();
  }
  putRecord(record: DownloadRecord) {
    this.records.set(record.key, this.clone(record));
    return Promise.resolve();
  }
  deleteRecord(key: string) {
    this.records.delete(key);
    return Promise.resolve();
  }
  clear() {
    this.groups.clear();
    this.records.clear();
    return Promise.resolve();
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' });
}

/** A Jellyfin that serves files in small chunks and honours `Range`, with failures on demand. */
class FakeServer {
  files = new Map<string, Uint8Array>();
  requests: { id: string; range: string | undefined }[] = [];
  active = 0;
  maxActive = 0;
  chunk = 4;
  ignoreRange = false;
  contentType = 'audio/flac';
  /** Per song, what the next requests do: a status, a thrown network error, or a cut after n bytes. */
  plan = new Map<string, ({ status: number } | 'network' | { cutAfter: number })[]>();
  /** Every body stops after this many bytes of a response until `release`. */
  stallAfter: number | null = null;
  private gate = deferred();
  /** Every body waits here before its first byte until `open()`. */
  held = false;
  private holdGate = deferred();

  release() {
    this.stallAfter = null;
    this.gate.resolve();
    this.gate = deferred();
  }

  open() {
    this.held = false;
    this.holdGate.resolve();
    this.holdGate = deferred();
  }

  add(id: string, length = 20) {
    this.files.set(id, bytes(id, length));
  }

  fetch: DownloadFetch = (url, init) => {
    const id = new URL(url).pathname.slice(1);
    const range = init.headers['Range'];
    this.requests.push({ id, range });
    const step = this.plan.get(id)?.shift();
    if (step === 'network') return Promise.reject(new TypeError('Failed to fetch'));
    if (step && 'status' in step) return Promise.resolve(this.response(step.status, null, {}));
    const file = this.files.get(id);
    if (!file) return Promise.resolve(this.response(404, null, {}));
    let start = 0;
    let status = 200;
    const headers: Record<string, string> = { 'content-type': this.contentType };
    if (range && !this.ignoreRange) {
      start = Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0);
      if (start >= file.length) return Promise.resolve(this.response(416, null, {}));
      status = 206;
      headers['content-range'] = `bytes ${start}-${file.length - 1}/${file.length}`;
    }
    headers['content-length'] = String(file.length - start);
    const cutAfter = step && 'cutAfter' in step ? step.cutAfter : null;
    return Promise.resolve(
      this.response(status, this.body(file.slice(start), init.signal, cutAfter), headers),
    );
  };

  private response(
    status: number,
    body: DownloadResponse['body'],
    headers: Record<string, string>,
  ): DownloadResponse {
    return { status, headers: { get: (name) => headers[name.toLowerCase()] ?? null }, body };
  }

  private body(data: Uint8Array, signal: AbortSignal, cutAfter: number | null) {
    let sent = 0;
    let started = false;
    const waitAbortable = (p: Promise<void>) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(abortError());
        signal.addEventListener('abort', () => reject(abortError()));
        void p.then(resolve);
      });
    return {
      getReader: () => ({
        read: async (): Promise<{ done: boolean; value?: Uint8Array }> => {
          if (!started) {
            started = true;
            this.active += 1;
            this.maxActive = Math.max(this.maxActive, this.active);
            if (this.held) await waitAbortable(this.holdGate.promise).catch(this.finish(true));
          }
          if (signal.aborted) this.finish(true)(abortError());
          if (this.stallAfter !== null && sent >= this.stallAfter) {
            await waitAbortable(this.gate.promise).catch(this.finish(true));
          }
          if (cutAfter !== null && sent >= cutAfter) this.finish(true)(new TypeError('network'));
          if (sent >= data.length) {
            this.finish(false)();
            return { done: true };
          }
          const value = data.slice(sent, sent + this.chunk);
          sent += value.length;
          return { done: false, value };
        },
        cancel: () => Promise.resolve(),
      }),
    };
  }

  private finish(rethrow: boolean) {
    return (error?: unknown): never => {
      this.active -= 1;
      if (rethrow) throw error;
      return undefined as never;
    };
  }
}

const flush = async (times = 20) => {
  for (let i = 0; i < times; i += 1) await new Promise((r) => setTimeout(r, 0));
};

function setup(extra: Partial<DownloadManagerDeps> = {}) {
  const server = new FakeServer();
  const storage = new FakeStorage();
  const manifest = new FakeManifest();
  const sleeps: number[] = [];
  let quality: StreamQuality = 'original';
  let sourceOn = true;
  const make = (more: Partial<DownloadManagerDeps> = {}) =>
    new DownloadManager({
      storage,
      manifest,
      fetch: server.fetch,
      source: (t, q) =>
        sourceOn ? `http://jf.test/${t.id}?q=${q === 'original' ? 'o' : q.maxBitrate}` : null,
      quality: () => quality,
      progressIntervalMs: 0,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      now: () => new Date('2026-12-10T12:00:00.000Z'),
      ...extra,
      ...more,
    });
  return {
    server,
    storage,
    manifest,
    sleeps,
    make,
    setQuality: (q: StreamQuality) => (quality = q),
    setSource: (on: boolean) => (sourceOn = on),
  };
}

const albumRequest = (id = 'al1') => ({
  kind: 'album' as const,
  id,
  account: SERVER,
  name: `Album ${id}`,
});

async function until(check: () => boolean, label = 'condition') {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe('download manager', () => {
  it('downloads a group two songs at a time, in the order asked', async () => {
    const env = setup();
    const tracks = ['t1', 't2', 't3', 't4'].map((id) => track(id));
    for (const t of tracks) env.server.add(t.id);
    env.server.add('x1');
    env.server.held = true;
    const manager = env.make();
    await manager.init();
    await manager.add(albumRequest(), tracks);
    await manager.add(albumRequest('al2'), [track('x1')]);
    await flush();
    expect(env.server.requests.map((r) => r.id)).toEqual(['t1', 't2']);
    expect(env.server.active).toBe(2);
    expect(manager.snapshot.groups[0]?.status).toBe('downloading');
    expect(manager.snapshot.groups[1]?.status).toBe('queued');
    env.server.open();
    await until(() => manager.snapshot.done.size === 5, 'all done');
    expect(env.server.requests.map((r) => r.id)).toEqual(['t1', 't2', 't3', 't4', 'x1']);
    expect(env.server.maxActive).toBe(2);
    const view = manager.snapshot.groups[0];
    expect(view).toMatchObject({ status: 'done', done: 4, total: 4, progress: 1, bytes: 80 });
    expect(manager.snapshot.bytes).toBe(100);
    expect(env.storage.files.get(downloadKey(SERVER, 't3'))).toEqual(env.server.files.get('t3'));
    const record = manager.downloaded(SERVER, 't3');
    expect(record?.file).toEqual({
      name: downloadKey(SERVER, 't3'),
      bytes: 20,
      container: 'flac',
      bitrate: 0,
      downloadedAt: '2026-12-10T12:00:00.000Z',
    });
    expect(env.manifest.records.get(downloadKey(SERVER, 't3'))?.state).toBe('done');
  });

  it('a song in two groups downloads once and stays until both are removed', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.add('t2');
    const manager = env.make();
    await manager.init();
    await manager.add(albumRequest(), [track('t1'), track('t2')]);
    await manager.add({ kind: 'track', id: 't1', account: SERVER, name: 'Track t1' }, [
      track('t1'),
    ]);
    await until(() => manager.snapshot.done.size === 2);
    expect(env.server.requests.filter((r) => r.id === 't1')).toHaveLength(1);
    await manager.remove(groupKey(SERVER, 'album', 'al1'));
    expect([...env.storage.files.keys()]).toEqual([downloadKey(SERVER, 't1')]);
    expect(manager.snapshot.groups).toHaveLength(1);
    await manager.remove(groupKey(SERVER, 'track', 't1'));
    expect(env.storage.files.size).toBe(0);
    expect(env.manifest.records.size).toBe(0);
    expect(manager.snapshot.done.size).toBe(0);
  });

  it('pauses mid-file and resumes with a Range request for the rest', async () => {
    const env = setup();
    env.server.add('t1', 40);
    env.server.stallAfter = 12;
    const manager = env.make({ concurrency: 1, checkpointBytes: 1000 });
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1')]);
    await until(() => (manager.snapshot.groups[0]?.bytes ?? 0) === 12, '12 bytes');
    expect(manager.snapshot.groups[0]?.progress).toBeCloseTo(0.3);
    await manager.pause(group.key);
    await until(() => env.server.active === 0, 'stopped');
    await flush();
    expect(manager.snapshot.groups[0]?.status).toBe('paused');
    // What arrived before the pause is committed.
    expect(env.storage.files.get(downloadKey(SERVER, 't1'))?.length).toBe(12);
    env.server.release();
    await manager.resume(group.key);
    await until(() => manager.snapshot.done.size === 1, 'done');
    expect(env.server.requests.map((r) => r.range)).toEqual([undefined, 'bytes=12-']);
    expect(env.storage.files.get(downloadKey(SERVER, 't1'))).toEqual(env.server.files.get('t1'));
  });

  it('starts the file over when it resumes at another quality', async () => {
    const env = setup();
    env.server.add('t1', 40);
    env.server.stallAfter = 12;
    env.setQuality({ maxBitrate: 192_000 });
    const manager = env.make({ concurrency: 1, checkpointBytes: 1000 });
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1')]);
    await until(() => (manager.snapshot.groups[0]?.bytes ?? 0) === 12, '12 bytes');
    await manager.pause(group.key);
    await until(() => env.server.active === 0, 'stopped');
    await flush();
    expect(env.manifest.records.get(downloadKey(SERVER, 't1'))?.partialBitrate).toBe(192_000);
    env.server.release();
    env.setQuality('original');
    await manager.resume(group.key);
    await until(() => manager.snapshot.done.size === 1, 'done');
    // No Range: the 12 bytes of the transcode are not followed by the rest of the original.
    expect(env.server.requests.map((r) => r.range)).toEqual([undefined, undefined]);
    expect(env.storage.files.get(downloadKey(SERVER, 't1'))).toEqual(env.server.files.get('t1'));
    expect(manager.downloaded(SERVER, 't1')).toMatchObject({ partialBitrate: undefined });
  });

  it('starts over when the server answers a Range request with the whole file', async () => {
    const env = setup();
    env.server.add('t1', 30);
    env.storage.files.set(downloadKey(SERVER, 't1'), bytes('zz', 10));
    // A partial file with a queued row, as a reload leaves it.
    env.manifest.records.set(downloadKey(SERVER, 't1'), {
      key: downloadKey(SERVER, 't1'),
      trackId: 't1',
      account: SERVER,
      track: track('t1'),
      state: 'queued',
      attempts: 0,
      partialBitrate: 0,
    });
    env.manifest.groups.set(groupKey(SERVER, 'album', 'al1'), {
      key: groupKey(SERVER, 'album', 'al1'),
      kind: 'album',
      id: 'al1',
      account: SERVER,
      name: 'Album',
      trackIds: ['t1'],
      addedAt: '2026-12-10T00:00:00.000Z',
      paused: false,
    });
    env.server.ignoreRange = true;
    const manager = env.make();
    await manager.init();
    await until(() => manager.snapshot.done.size === 1);
    expect(env.server.requests[0]?.range).toBe('bytes=10-');
    expect(env.storage.opened[0]?.offset).toBe(0);
    expect(env.storage.files.get(downloadKey(SERVER, 't1'))).toEqual(env.server.files.get('t1'));
  });

  it('starts over after a 416 and after a Content-Range that does not start where asked', async () => {
    const env = setup();
    env.server.add('t1', 16);
    const key = downloadKey(SERVER, 't1');
    env.storage.files.set(key, bytes('zz', 30));
    const manager = env.make();
    await manager.init();
    await manager.add(albumRequest(), [track('t1')]);
    await until(() => manager.snapshot.done.size === 1);
    expect(env.server.requests.map((r) => r.range)).toEqual([undefined]);
    // The stray file had no row: the start-up sweep removed it before the job asked.
    expect(env.storage.files.get(key)).toEqual(env.server.files.get('t1'));
    expect(parseContentRange('bytes 5-9/10')).toEqual({ start: 5, total: 10 });
    expect(parseContentRange('bytes 5-9/*')).toEqual({ start: 5, total: null });
    expect(parseContentRange('nonsense')).toBeNull();
    expect(parseContentRange(null)).toBeNull();
  });

  it('a 416 to a Range request drops the partial file and downloads it whole', async () => {
    const env = setup();
    env.server.add('t1', 16);
    env.server.stallAfter = 8;
    const manager = env.make({ checkpointBytes: 4 });
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1')]);
    await until(() => (env.storage.files.get(downloadKey(SERVER, 't1'))?.length ?? 0) >= 8);
    await manager.pause(group.key);
    await until(() => env.server.active === 0);
    env.server.release();
    env.server.plan.set('t1', [{ status: 416 }]);
    await manager.resume(group.key);
    await until(() => manager.snapshot.done.size === 1);
    expect(env.server.requests.map((r) => r.range)).toEqual([undefined, 'bytes=8-', undefined]);
    expect(env.storage.files.get(downloadKey(SERVER, 't1'))).toEqual(env.server.files.get('t1'));
  });

  it('tries again after 1 and 2 seconds when the network fails, then succeeds', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.plan.set('t1', ['network', { status: 503 }]);
    const manager = env.make();
    await manager.init();
    await manager.add(albumRequest(), [track('t1')]);
    await until(() => manager.snapshot.done.size === 1);
    expect(env.sleeps).toEqual([1000, 2000]);
    expect(manager.downloaded(SERVER, 't1')?.attempts).toBe(0);
  });

  it('resumes with Range after the connection drops mid-file', async () => {
    const env = setup();
    env.server.add('t1', 24);
    env.server.plan.set('t1', [{ cutAfter: 8 }]);
    const manager = env.make();
    await manager.init();
    await manager.add(albumRequest(), [track('t1')]);
    await until(() => manager.snapshot.done.size === 1);
    expect(env.server.requests.map((r) => r.range)).toEqual([undefined, 'bytes=8-']);
    expect(env.sleeps).toEqual([1000]);
    expect(env.storage.files.get(downloadKey(SERVER, 't1'))).toEqual(env.server.files.get('t1'));
  });

  it('gives up after five attempts with a capped backoff, and Retry starts again', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.add('t2');
    env.server.plan.set('t1', ['network', 'network', 'network', 'network', 'network']);
    const manager = env.make({ maxBackoffMs: 3000, concurrency: 1 });
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1'), track('t2')]);
    await until(() => manager.snapshot.groups[0]?.status === 'failed', 'failed');
    expect(env.sleeps).toEqual([1000, 2000, 3000, 3000]);
    expect(manager.snapshot.groups[0]).toMatchObject({ done: 1, total: 2, failure: 'network' });
    expect(env.manifest.records.get(downloadKey(SERVER, 't1'))).toMatchObject({
      state: 'failed',
      attempts: 4,
      failure: 'network',
    });
    await manager.retry(group.key);
    await until(() => manager.snapshot.done.size === 2);
    expect(manager.snapshot.groups[0]?.status).toBe('done');
  });

  it('fails at once when the server refuses the song', async () => {
    const env = setup();
    const manager = env.make();
    await manager.init();
    await manager.add(albumRequest(), [track('gone')]);
    await until(() => manager.snapshot.groups[0]?.status === 'failed');
    expect(env.sleeps).toEqual([]);
    expect(manager.snapshot.groups[0]?.failure).toBe('http');
  });

  it('carries on after a reload from the manifest and the partial file', async () => {
    const env = setup();
    env.server.add('t1', 40);
    env.server.add('t2', 40);
    env.server.stallAfter = 16;
    const first = env.make({ checkpointBytes: 8, concurrency: 1 });
    await first.init();
    await first.add(albumRequest(), [track('t1'), track('t2')]);
    await until(() => (env.storage.files.get(downloadKey(SERVER, 't1'))?.length ?? 0) >= 16);
    // The tab closes: the job stops where it is, nothing else is written.
    await first.destroy();
    env.server.release();
    const second = env.make({ concurrency: 1 });
    await second.init();
    expect(second.snapshot.groups[0]?.group.name).toBe('Album al1');
    await until(() => second.snapshot.done.size === 2, 'both');
    expect(env.server.requests.map((r) => `${r.id} ${r.range ?? ''}`)).toEqual([
      't1 ',
      't1 bytes=16-',
      't2 ',
    ]);
    expect(env.storage.files.get(downloadKey(SERVER, 't1'))).toEqual(env.server.files.get('t1'));
    // A third start finds everything done and downloads nothing.
    const third = env.make();
    await third.init();
    await flush();
    expect(env.server.requests).toHaveLength(3);
    expect(third.snapshot.groups[0]?.status).toBe('done');
    expect(third.snapshot.bytes).toBe(80);
  });

  it('keeps a paused group paused across a reload', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.held = true;
    const first = env.make();
    await first.init();
    const group = await first.add(albumRequest(), [track('t1')]);
    await first.pause(group.key);
    await first.destroy();
    env.server.open();
    const second = env.make();
    await second.init();
    await flush();
    expect(second.snapshot.groups[0]?.status).toBe('paused');
    expect(env.server.requests).toHaveLength(1);
    await second.resume(group.key);
    await until(() => second.snapshot.done.size === 1);
  });

  it('sweeps files without a manifest row and queues rows whose file is missing or short', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.add('t2');
    const manager = env.make();
    await manager.init();
    await manager.add(albumRequest(), [track('t1'), track('t2')]);
    await until(() => manager.snapshot.done.size === 2);
    await manager.destroy();
    env.storage.files.set('stray', bytes('s', 5));
    env.storage.files.delete(downloadKey(SERVER, 't1'));
    env.storage.files.set(downloadKey(SERVER, 't2'), bytes('t2', 3));
    // A row no group holds any more (the group was deleted, the record write was lost).
    env.manifest.records.set('orphan', {
      key: 'orphan',
      trackId: 'o',
      account: SERVER,
      track: track('o'),
      state: 'done',
      attempts: 0,
    });
    // A group naming a song whose row never arrived.
    const g = env.manifest.groups.get(groupKey(SERVER, 'album', 'al1'));
    if (g) env.manifest.groups.set(g.key, { ...g, trackIds: [...g.trackIds, 'lost'] });
    const again = env.make();
    await again.init();
    expect(env.storage.files.has('stray')).toBe(false);
    expect(env.manifest.records.has('orphan')).toBe(false);
    expect(env.manifest.groups.get(groupKey(SERVER, 'album', 'al1'))?.trackIds).toEqual([
      't1',
      't2',
    ]);
    await until(() => again.snapshot.done.size === 2);
    expect(env.server.requests.map((r) => r.id)).toEqual(['t1', 't2', 't1', 't2']);
    expect(env.storage.files.get(downloadKey(SERVER, 't2'))).toEqual(env.server.files.get('t2'));
  });

  it('removing a group mid-download stops the job and leaves no file behind', async () => {
    const env = setup();
    env.server.add('t1', 40);
    env.server.stallAfter = 8;
    const manager = env.make({ checkpointBytes: 4 });
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1')]);
    await until(() => (env.storage.files.get(downloadKey(SERVER, 't1'))?.length ?? 0) >= 4);
    await manager.remove(group.key);
    env.server.release();
    await flush();
    expect(env.storage.files.size).toBe(0);
    expect(env.manifest.records.size).toBe(0);
    expect(env.manifest.groups.size).toBe(0);
    expect(manager.snapshot.groups).toEqual([]);
  });

  it('a full disk mid-download removes the partial file, fails the song and stops the queue', async () => {
    const env = setup();
    env.server.add('t1', 20);
    env.server.add('t2', 20);
    env.server.add('t3', 20);
    env.storage.quota = 30;
    const manager = env.make({ concurrency: 1 });
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1'), track('t2'), track('t3')]);
    await until(() => manager.snapshot.failure === 'quota', 'quota');
    await flush();
    expect(manager.snapshot.groups[0]).toMatchObject({
      status: 'failed',
      done: 1,
      failure: 'quota',
    });
    expect(env.storage.files.has(downloadKey(SERVER, 't2'))).toBe(false);
    // t3 was not started: the queue waits for room.
    expect(env.server.requests.map((r) => r.id)).toEqual(['t1', 't2']);
    expect(env.sleeps).toEqual([]);
    env.storage.quota = Number.POSITIVE_INFINITY;
    await manager.retry(group.key);
    await until(() => manager.snapshot.done.size === 3);
    expect(manager.snapshot.failure).toBeNull();
  });

  it('a full disk when the manifest is written is a quota failure too', async () => {
    const env = setup();
    env.server.add('t1');
    let full = true;
    const put = env.manifest.putRecord.bind(env.manifest);
    env.manifest.putRecord = (record) =>
      record.state === 'done' && full ? Promise.reject(quotaError()) : put(record);
    const manager = env.make();
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1')]);
    await until(() => manager.snapshot.failure === 'quota');
    expect(env.storage.files.size).toBe(0);
    full = false;
    await manager.retry(group.key);
    await until(() => manager.snapshot.done.size === 1);
  });

  it('remove keeps the files asked for until prune lets them go', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.add('t2');
    const manager = env.make();
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1'), track('t2')]);
    await until(() => manager.snapshot.done.size === 2);
    const playing = downloadKey(SERVER, 't1');
    await manager.remove(group.key, new Set([playing]));
    expect(manager.snapshot.groups).toEqual([]);
    expect([...env.storage.files.keys()]).toEqual([playing]);
    await manager.prune(new Set([playing]));
    expect(env.storage.files.size).toBe(1);
    await manager.prune();
    expect(env.storage.files.size).toBe(0);
    expect(env.manifest.records.size).toBe(0);
    expect(manager.snapshot.done.size).toBe(0);
  });

  it('remove keeps only finished files, and stops a song still downloading', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.add('t2', 40);
    env.server.stallAfter = 8;
    const manager = env.make({ checkpointBytes: 4 });
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1'), track('t2')]);
    await until(() => (env.storage.files.get(downloadKey(SERVER, 't2'))?.length ?? 0) >= 4);
    // t2 is still downloading: kept or not, it goes, and its job stops.
    await manager.remove(group.key, new Set([downloadKey(SERVER, 't2')]));
    env.server.release();
    await flush();
    expect(env.storage.files.has(downloadKey(SERVER, 't2'))).toBe(false);
    expect(env.manifest.records.has(downloadKey(SERVER, 't2'))).toBe(false);
    expect(env.server.active).toBe(0);
  });

  it('removeAccount removes one account and leaves the others', async () => {
    const env = setup();
    env.server.add('t1');
    const manager = env.make();
    await manager.init();
    await manager.add(albumRequest(), [track('t1')]);
    await manager.add({ ...albumRequest(), account: 'other' }, [track('t1')]);
    await until(() => manager.snapshot.done.size === 2);
    await manager.removeAccount(SERVER);
    expect(manager.snapshot.groups.map((g) => g.group.account)).toEqual(['other']);
    expect([...env.storage.files.keys()]).toEqual([downloadKey('other', 't1')]);
  });

  it('a manager that does not run the queue reads without sweeping, and reloads', async () => {
    const env = setup();
    env.server.add('t1', 40);
    env.server.stallAfter = 8;
    const runner = env.make({ checkpointBytes: 4 });
    await runner.init();
    await runner.add(albumRequest(), [track('t1')]);
    await until(() => (env.storage.files.get(downloadKey(SERVER, 't1'))?.length ?? 0) >= 4);
    const reader = env.make({ concurrency: 0 });
    await reader.init({ sweep: false });
    // The partial file the runner is writing is left alone.
    expect(env.storage.files.has(downloadKey(SERVER, 't1'))).toBe(true);
    expect(reader.snapshot.groups.map((g) => g.status)).toEqual(['queued']);
    env.server.release();
    await until(() => runner.snapshot.done.size === 1, 'done');
    await reader.reload();
    expect(reader.snapshot.groups.map((g) => g.status)).toEqual(['done']);
    expect(reader.downloaded(SERVER, 't1')).toBeDefined();
    expect(env.server.requests).toHaveLength(1);
  });

  it('holds the queue at concurrency 0 and starts when raised', async () => {
    const env = setup();
    env.server.add('t1');
    const manager = env.make({ concurrency: 0 });
    await manager.init();
    await manager.add(albumRequest(), [track('t1')]);
    await flush();
    expect(env.server.requests).toEqual([]);
    manager.setConcurrency(2);
    await until(() => manager.snapshot.done.size === 1);
  });

  it('waits while there is no source and starts on kick', async () => {
    const env = setup();
    env.server.add('t1');
    env.setSource(false);
    const manager = env.make();
    await manager.init();
    await manager.add(albumRequest(), [track('t1')]);
    await flush();
    expect(env.server.requests).toEqual([]);
    expect(manager.snapshot.groups[0]?.status).toBe('queued');
    env.setSource(true);
    manager.kick();
    await until(() => manager.snapshot.done.size === 1);
  });

  it('keeps a transcode with the bitrate asked and the container the server sent', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.contentType = 'audio/mpeg';
    env.setQuality({ maxBitrate: 192_000 });
    const manager = env.make();
    await manager.init();
    await manager.add(albumRequest(), [track('t1', { container: 'flac' })]);
    await until(() => manager.snapshot.done.size === 1);
    expect(manager.downloaded(SERVER, 't1')?.file).toMatchObject({
      container: 'mp3',
      bitrate: 192_000,
    });
    expect(containerFor(track('x', { container: 'm4a' }), null)).toBe('m4a');
    expect(containerFor(track('x', { codec: 'opus' }), 'application/octet-stream')).toBe('opus');
    expect(containerFor(track('x'), null)).toBe('audio');
  });

  it('asking again for a group adds its new songs, retries its failed ones and resumes it', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.add('t2');
    env.server.plan.set('t1', [{ status: 404 }]);
    const manager = env.make();
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1')]);
    await until(() => manager.snapshot.groups[0]?.status === 'failed');
    await manager.pause(group.key);
    await manager.add(albumRequest(), [track('t1'), track('t2')]);
    await until(() => manager.snapshot.done.size === 2);
    expect(manager.snapshot.groups).toHaveLength(1);
    expect(manager.snapshot.groups[0]?.group.trackIds).toEqual(['t1', 't2']);
  });

  it('clear removes every group, record and file, listed or not', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.add('t2', 40);
    env.server.stallAfter = 30;
    const manager = env.make({ checkpointBytes: 4 });
    await manager.init();
    await manager.add(albumRequest(), [track('t1'), track('t2')]);
    await until(() => manager.snapshot.done.size === 1);
    env.storage.files.set('stray', bytes('s', 3));
    await manager.clear();
    env.server.release();
    await flush();
    expect(env.storage.files.size).toBe(0);
    expect(env.manifest.records.size).toBe(0);
    expect(manager.snapshot).toMatchObject({ groups: [], bytes: 0 });
    expect(manager.snapshot.done.size).toBe(0);
  });

  it('lists the songs kept at another quality and downloads them again, each kept until it starts', async () => {
    const env = setup();
    for (const id of ['t1', 't2', 't3']) env.server.add(id);
    const manager = env.make({ concurrency: 1 });
    await manager.init();
    await manager.add(
      albumRequest(),
      ['t1', 't2', 't3'].map((id) => track(id)),
    );
    await manager.add({ ...albumRequest('other'), account: 'someone-else' }, [track('t1')]);
    await until(() => manager.snapshot.done.size === 4, 'all done');
    expect(manager.outdated(SERVER)).toEqual([]);
    env.setQuality({ maxBitrate: 128_000 });
    expect(manager.outdated(SERVER).map((r) => r.trackId)).toEqual(['t1', 't2', 't3']);
    expect(manager.outdated('someone-else')).toHaveLength(1);
    const before = env.server.requests.length;
    env.server.held = true;
    const playing = new Set([downloadKey(SERVER, 't2')]);
    expect(await manager.redownload(SERVER, playing)).toBe(3);
    // Asked for once: no longer offered.
    expect(manager.outdated(SERVER)).toEqual([]);
    await until(() => env.server.active === 1, 't1 started');
    // The song downloading lost its old file; the ones waiting still have theirs and play.
    expect(manager.downloaded(SERVER, 't1')).toBeUndefined();
    expect(env.storage.files.has(downloadKey(SERVER, 't1'))).toBe(false);
    expect(manager.downloaded(SERVER, 't3')?.file?.bitrate).toBe(0);
    expect(manager.snapshot.done.size).toBe(3);
    env.server.open();
    await until(() => manager.downloaded(SERVER, 't3')?.file?.bitrate === 128_000, 't3 again');
    // The song playing waits for the player to move on.
    expect(manager.downloaded(SERVER, 't2')?.file?.bitrate).toBe(0);
    expect(env.server.requests.slice(before).map((r) => r.id)).toEqual(['t1', 't3']);
    await manager.prune(new Set());
    await until(() => manager.downloaded(SERVER, 't2')?.file?.bitrate === 128_000, 't2 again');
    const again = env.server.requests.slice(before);
    expect(again.map((r) => r.id)).toEqual(['t1', 't3', 't2']);
    // Whole files: the old encoding is not resumed from.
    expect(again.every((r) => r.range === undefined)).toBe(true);
    expect(manager.downloaded(SERVER, 't1')?.redownload).toBeUndefined();
    expect(manager.downloaded('someone-else', 't1')?.file?.bitrate).toBe(0);
    expect(await manager.redownload(SERVER)).toBe(0);
  });

  it('a download again that waits keeps its file, and one back at its quality is left as it is', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.add('t2');
    const manager = env.make();
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1'), track('t2')]);
    await until(() => manager.snapshot.done.size === 2, 'done');
    env.setQuality({ maxBitrate: 192_000 });
    // Offline (or Wi-Fi only on mobile data): no source, the songs stay done.
    env.setSource(false);
    expect(await manager.redownload(SERVER)).toBe(2);
    await flush();
    expect(manager.snapshot.done.size).toBe(2);
    expect(env.storage.files.size).toBe(2);
    // A paused group's songs wait too.
    await manager.pause(group.key);
    env.setSource(true);
    manager.kick();
    await flush();
    expect(env.server.requests).toHaveLength(2);
    // The quality goes back before they start: nothing is downloaded again.
    env.setQuality('original');
    await manager.resume(group.key);
    await until(() => !manager.downloaded(SERVER, 't2')?.redownload, 'cleared');
    expect(env.server.requests).toHaveLength(2);
    expect(manager.downloaded(SERVER, 't1')?.file?.bitrate).toBe(0);
  });

  it('a song a removed group left for the player is not outdated', async () => {
    const env = setup();
    env.server.add('t1');
    const manager = env.make();
    await manager.init();
    const group = await manager.add(albumRequest(), [track('t1')]);
    await until(() => manager.snapshot.done.size === 1, 'done');
    await manager.remove(group.key, new Set([downloadKey(SERVER, 't1')]));
    env.setQuality({ maxBitrate: 128_000 });
    expect(manager.outdated(SERVER)).toEqual([]);
  });

  it('interrupt stops the songs downloading, keeps what arrived and resumes with Range', async () => {
    const env = setup();
    env.server.add('t1', 40);
    env.server.stallAfter = 12;
    const manager = env.make({ concurrency: 1, checkpointBytes: 1000 });
    await manager.init();
    await manager.add(albumRequest(), [track('t1')]);
    await until(() => (manager.snapshot.groups[0]?.bytes ?? 0) === 12, '12 bytes');
    // Wi-Fi only and the network turned to mobile data: no source until it is Wi-Fi again.
    env.setSource(false);
    await manager.interrupt();
    await flush();
    expect(env.server.active).toBe(0);
    expect(manager.snapshot.groups[0]?.status).toBe('queued');
    expect(env.storage.files.get(downloadKey(SERVER, 't1'))?.length).toBe(12);
    env.server.release();
    env.setSource(true);
    manager.kick();
    await until(() => manager.snapshot.done.size === 1, 'done');
    expect(env.server.requests.map((r) => r.range)).toEqual([undefined, 'bytes=12-']);
    expect(env.storage.files.get(downloadKey(SERVER, 't1'))).toEqual(env.server.files.get('t1'));
  });

  it('pausing one of two groups that share a song keeps that song downloading', async () => {
    const env = setup();
    env.server.add('t1');
    env.server.held = true;
    const manager = env.make();
    await manager.init();
    const a = await manager.add(albumRequest(), [track('t1')]);
    await manager.add({ kind: 'playlist', id: 'p1', account: SERVER, name: 'P' }, [track('t1')]);
    await flush();
    await manager.pause(a.key);
    env.server.open();
    await until(() => manager.snapshot.done.size === 1);
    expect(env.server.requests).toHaveLength(1);
  });
});

describe('keep-synced playlists (F37)', () => {
  const playlist = { kind: 'playlist' as const, id: 'p1', account: SERVER, name: 'Road' };
  const key = groupKey(SERVER, 'playlist', 'p1');

  it('downloads songs added on the server, deletes songs removed and follows the order', async () => {
    const env = setup();
    for (const id of ['a', 'b', 'c', 'd']) env.server.add(id);
    const manager = env.make();
    await manager.init();
    await manager.add(playlist, [track('a'), track('b'), track('c')]);
    await until(() => manager.snapshot.done.size === 3);
    const result = await manager.sync(key, [track('c'), track('d'), track('a')]);
    expect(result).toEqual({ added: 1, removed: 1 });
    await until(() => manager.snapshot.done.size === 3, 'd done');
    expect(manager.snapshot.groups[0]?.group.trackIds).toEqual(['c', 'd', 'a']);
    expect(env.manifest.groups.get(key)?.trackIds).toEqual(['c', 'd', 'a']);
    expect(env.storage.files.has(downloadKey(SERVER, 'b'))).toBe(false);
    expect(env.manifest.records.has(downloadKey(SERVER, 'b'))).toBe(false);
    expect(env.storage.files.has(downloadKey(SERVER, 'd'))).toBe(true);
    expect(env.server.requests.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('a song removed from the playlist stays when an album or a download by hand holds it', async () => {
    const env = setup();
    for (const id of ['a', 'b', 'c']) env.server.add(id);
    const manager = env.make();
    await manager.init();
    await manager.add(playlist, [track('a'), track('b'), track('c')]);
    await manager.add(albumRequest(), [track('a')]);
    await manager.add({ kind: 'track', id: 'b', account: SERVER, name: 'b' }, [track('b')]);
    await until(() => manager.snapshot.done.size === 3);
    await manager.sync(key, []);
    expect(manager.snapshot.groups.find((g) => g.group.key === key)?.total).toBe(0);
    expect([...env.storage.files.keys()].sort()).toEqual(
      [downloadKey(SERVER, 'a'), downloadKey(SERVER, 'b')].sort(),
    );
  });

  it('a song two kept playlists share stays until both drop it', async () => {
    const env = setup();
    env.server.add('a');
    const manager = env.make();
    await manager.init();
    await manager.add(playlist, [track('a')]);
    await manager.add({ ...playlist, id: 'p2' }, [track('a')]);
    await until(() => manager.snapshot.done.size === 1);
    await manager.sync(key, []);
    expect(env.storage.files.size).toBe(1);
    await manager.sync(groupKey(SERVER, 'playlist', 'p2'), []);
    expect(env.storage.files.size).toBe(0);
  });

  it('the song playing keeps its file until prune lets it go', async () => {
    const env = setup();
    env.server.add('a');
    env.server.add('b');
    const manager = env.make();
    await manager.init();
    await manager.add(playlist, [track('a'), track('b')]);
    await until(() => manager.snapshot.done.size === 2);
    const playing = downloadKey(SERVER, 'a');
    await manager.sync(key, [track('b')], new Set([playing]));
    expect(env.storage.files.has(playing)).toBe(true);
    await manager.prune();
    expect(env.storage.files.has(playing)).toBe(false);
  });

  it('a song removed while downloading stops and leaves no file; nothing changed writes nothing', async () => {
    const env = setup();
    env.server.add('a', 40);
    env.server.stallAfter = 8;
    const manager = env.make({ checkpointBytes: 4 });
    await manager.init();
    await manager.add(playlist, [track('a')]);
    await until(() => (env.storage.files.get(downloadKey(SERVER, 'a'))?.length ?? 0) >= 4);
    await manager.sync(key, []);
    env.server.release();
    await flush();
    expect(env.storage.files.size).toBe(0);
    expect(env.server.active).toBe(0);
    const before = env.manifest.groups.get(key);
    expect(await manager.sync(key, [])).toEqual({ added: 0, removed: 0 });
    expect(env.manifest.groups.get(key)).toEqual(before);
    expect(await manager.sync('missing', [track('a')])).toBeNull();
    await manager.sync(key, [], new Set(), { name: 'Road trip' });
    expect(env.manifest.groups.get(key)?.name).toBe('Road trip');
  });

  it('applies the diff to the group as it is after the rows are written', async () => {
    const env = setup();
    env.server.add('a');
    env.server.add('b');
    env.server.add('x');
    const manifest = env.manifest;
    const manager = env.make();
    let once = true;
    const putRecord = manifest.putRecord.bind(manifest);
    // Another tab's add lands while sync writes the new song's row.
    manifest.putRecord = async (record) => {
      await putRecord(record);
      if (once && record.trackId === 'b' && record.state === 'queued') {
        once = false;
        await manager.add(playlist, [track('x')]);
      }
    };
    await manager.init();
    await manager.add(playlist, [track('a')]);
    await until(() => manager.snapshot.done.size === 1);
    await manager.sync(key, [track('a'), track('b')]);
    // The server's list wins, and x, which no group holds now, leaves nothing behind.
    expect(env.manifest.groups.get(key)?.trackIds).toEqual(['a', 'b']);
    await until(() => manager.snapshot.done.size === 2);
    expect(env.manifest.records.has(downloadKey(SERVER, 'x'))).toBe(false);
    expect(env.storage.files.has(downloadKey(SERVER, 'x'))).toBe(false);
  });

  it('a group removed while sync writes its rows leaves no rows behind', async () => {
    const env = setup();
    env.server.add('a');
    const manifest = env.manifest;
    const manager = env.make({ concurrency: 0 });
    const putRecord = manifest.putRecord.bind(manifest);
    manifest.putRecord = async (record) => {
      await putRecord(record);
      if (record.trackId === 'b') await manager.remove(key);
    };
    await manager.init();
    await manager.add(playlist, [track('a')]);
    expect(await manager.sync(key, [track('a'), track('b')])).toBeNull();
    expect(env.manifest.records.size).toBe(0);
  });

  it('a song added to a paused playlist waits with it', async () => {
    const env = setup();
    env.server.add('a');
    env.server.add('b');
    const manager = env.make();
    await manager.init();
    await manager.add(playlist, [track('a')]);
    await until(() => manager.snapshot.done.size === 1);
    await manager.pause(key);
    await manager.sync(key, [track('a'), track('b')]);
    await flush();
    expect(manager.snapshot.groups[0]).toMatchObject({ status: 'paused', done: 1, total: 2 });
    await manager.resume(key);
    await until(() => manager.snapshot.done.size === 2);
  });
});

describe('download helpers', () => {
  it('keys are distinct for ids that would collide when joined', () => {
    expect(downloadKey('a_b', 'c')).not.toBe(downloadKey('a', 'b_c'));
    expect(downloadKey('s1', 'abc-123')).toMatch(/^[A-Za-z0-9%_]+$/);
    expect(groupKey('s1', 'album', 'x')).not.toBe(groupKey('s1', 'playlist', 'x'));
    expect(downloadAccount('s1', 'u1')).not.toBe(downloadAccount('s1', 'u2'));
    expect(downloadAccount('s~1', 'u')).not.toBe(downloadAccount('s', '1~u'));
  });

  it('sums the quota from the estimate and the downloads', () => {
    expect(quotaSummary({ usage: 300, quota: 1000 }, 200)).toEqual({
      downloads: 200,
      used: 300,
      quota: 1000,
      free: 700,
      fraction: 0.3,
    });
    // An estimate that lags behind the files just written counts the files at least.
    expect(quotaSummary({ usage: 100, quota: 1000 }, 400)).toMatchObject({ used: 400, free: 600 });
    expect(quotaSummary(null, 50)).toEqual({
      downloads: 50,
      used: 50,
      quota: 0,
      free: 0,
      fraction: 0,
    });
    expect(quotaSummary({ usage: 2000, quota: 1000 }, 0).fraction).toBe(1);
  });

  it('formats sizes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5 MB');
    expect(formatBytes(150 * 1024 * 1024)).toBe('150 MB');
    expect(formatBytes(3.25 * 1024 ** 3)).toBe('3.3 GB');
  });

  it('download quality follows the Wi-Fi streaming quality unless set to original', () => {
    expect(downloadQualityFor(defaultSettings)).toBe('original');
    expect(downloadQualityFor({ ...defaultSettings, wifiQuality: 'medium' })).toEqual({
      maxBitrate: 192_000,
    });
    expect(
      downloadQualityFor({ ...defaultSettings, wifiQuality: 'low', downloadQuality: 'original' }),
    ).toBe('original');
    expect(parseSettings({ downloadQuality: 'nonsense' }).downloadQuality).toBe('streaming');
  });

  it('caps a download at a fixed step whatever the streaming quality, or keeps the original', () => {
    const lossless = { ...defaultSettings, wifiQuality: 'lossless' as const };
    expect(downloadQualityFor({ ...lossless, downloadQuality: 'high' })).toEqual({
      maxBitrate: 320_000,
    });
    expect(downloadQualityFor({ ...lossless, downloadQuality: 'medium' })).toEqual({
      maxBitrate: 192_000,
    });
    expect(
      downloadQualityFor({ ...lossless, wifiQuality: 'high', downloadQuality: 'low' }),
    ).toEqual({ maxBitrate: 128_000 });
    expect(
      downloadQualityFor({ ...lossless, downloadQuality: 'original' }, { codec: 'flac' }),
    ).toBe('original');
    expect(bitrateOf('original')).toBe(0);
    expect(bitrateOf({ maxBitrate: 128_000 })).toBe(128_000);
    expect(parseSettings({ downloadQuality: 'low' }).downloadQuality).toBe('low');
  });

  it('Wi-Fi only allows a download on Wi-Fi alone; off, on any network', () => {
    const on = { downloadWifiOnly: true };
    expect(downloadsAllowed(on, 'wifi')).toBe(true);
    expect(downloadsAllowed(on, 'cellular')).toBe(false);
    expect(downloadsAllowed(on, 'unknown')).toBe(false);
    expect(downloadsAllowed(on, 'offline')).toBe(false);
    expect(downloadsAllowed({ downloadWifiOnly: false }, 'cellular')).toBe(true);
    expect(downloadsAllowed({ downloadWifiOnly: false }, 'unknown')).toBe(true);
    expect(parseSettings({ downloadWifiOnly: 'yes' }).downloadWifiOnly).toBe(false);
  });

  it('keeps the original file only in a codec the device plays', () => {
    expect(downloadQualityFor(defaultSettings, { codec: 'flac' })).toBe('original');
    expect(downloadQualityFor(defaultSettings, { container: 'mp3' })).toBe('original');
    expect(downloadQualityFor(defaultSettings, { codec: 'ape' })).toEqual({ maxBitrate: 320_000 });
    expect(downloadQualityFor(defaultSettings, {})).toEqual({ maxBitrate: 320_000 });
    expect(
      downloadQualityFor({ ...defaultSettings, downloadQuality: 'original' }, { codec: 'wma' }),
    ).toEqual({ maxBitrate: 320_000 });
    expect(downloadQualityFor(defaultSettings, { codec: 'alac' }, ['mp3', 'aac'])).toEqual({
      maxBitrate: 320_000,
    });
  });
});

/** A media layer that records what it was asked to load. */
class LoadLog implements AudioPort {
  loads: string[] = [];
  preloads: (string | null)[] = [];
  private listeners = new Set<(e: AudioEvent) => void>();
  load(url: string) {
    this.loads.push(url);
  }
  play() {
    for (const l of this.listeners) l({ type: 'playing' });
    return Promise.resolve();
  }
  pause() {}
  seek() {}
  setVolume() {}
  preload(url: string | null) {
    this.preloads.push(url);
  }
  takeOver() {
    return false;
  }
  position() {
    return 0;
  }
  duration() {
    return 0;
  }
  on(listener: (e: AudioEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: AudioEvent) {
    for (const l of this.listeners) l(event);
  }
  destroy() {}
}

describe('playback source', () => {
  const adapter = {
    streamUrl: (_s: unknown, t: Track) => `http://jf.test/Audio/${t.id}/universal`,
    reportPlayback: () => Promise.resolve(),
  } as unknown as ServerAdapter;

  it('prefers the downloaded file and falls back to the stream', () => {
    const remote = () => ({
      url: 'http://x',
      method: 'transcode' as const,
      quality: 'original' as const,
    });
    expect(chooseSource('blob:abc', remote)).toEqual({
      url: 'blob:abc',
      method: 'direct',
      quality: 'original',
      local: true,
    });
    expect(chooseSource(null, remote)).toEqual({ ...remote(), local: false });
    expect(chooseSource(undefined, () => null)).toBeNull();
  });

  it('plays a downloaded song from its file, signed in or not, and streams the rest', () => {
    const audio = new LoadLog();
    let signedIn = true;
    const player = new Player({
      audio,
      adapter,
      session: () => (signedIn ? session : null),
      reporter: null,
      localUrl: (t) => (t.id === 't1' ? 'blob:local-t1' : null),
    });
    player.playTracks([track('t1'), track('t2')], 0);
    expect(audio.loads).toEqual(['blob:local-t1']);
    expect(player.snapshot.method).toBe('direct');
    expect(audio.preloads.at(-1)).toBe('http://jf.test/Audio/t2/universal');
    player.next();
    expect(audio.loads.at(-1)).toBe('http://jf.test/Audio/t2/universal');
    // The server is gone and so is the session: the downloaded song still plays.
    signedIn = false;
    player.previous();
    expect(audio.loads.at(-1)).toBe('blob:local-t1');
    expect(player.snapshot.status).not.toBe('error');
    player.restore(player.snapshot.queue, 0);
    expect(player.snapshot.method).toBe('direct');
  });
});

describe('offline playback (Q19)', () => {
  const adapter = {
    streamUrl: (_s: unknown, t: Track) => `http://jf.test/Audio/${t.id}/universal`,
    reportPlayback: () => Promise.resolve(),
  } as unknown as ServerAdapter;
  const local = new Set(['t2', 't4']);

  function offlinePlayer(offline: { on: boolean }) {
    const audio = new LoadLog();
    const player = new Player({
      audio,
      adapter,
      session: () => session,
      reporter: null,
      localUrl: (t) => (local.has(t.id) ? `blob:local-${t.id}` : null),
      offline: () => offline.on,
    });
    return { audio, player };
  }
  const four = () => [track('t1'), track('t2'), track('t3'), track('t4')];

  it('passes over songs not on the device, forwards and back, and never asks the server', () => {
    const { audio, player } = offlinePlayer({ on: true });
    player.playTracks(four(), 0);
    expect(audio.loads).toEqual(['blob:local-t2']);
    expect(current(player.snapshot.queue)?.id).toBe('t2');
    // The next song on the device is buffered, never the one between that would need the server.
    expect(audio.preloads.at(-1)).toBe('blob:local-t4');
    player.next();
    expect(audio.loads.at(-1)).toBe('blob:local-t4');
    player.previous();
    expect(audio.loads.at(-1)).toBe('blob:local-t2');
    // Nothing earlier is on the device: back restarts this song.
    player.previous();
    expect(current(player.snapshot.queue)?.id).toBe('t2');
    expect(audio.loads.every((url) => url.startsWith('blob:'))).toBe(true);
  });

  it('stops with an offline error when no song after this one is on the device', () => {
    const { audio, player } = offlinePlayer({ on: true });
    player.playTracks([track('t1'), track('t3')], 0);
    expect(audio.loads).toEqual([]);
    expect(player.snapshot.status).toBe('error');
    expect(player.snapshot.error).toBe('offline');
  });

  it('Next and the end of a song never land on a queued song that is not on the device', () => {
    const { audio, player } = offlinePlayer({ on: true });
    // t2 plays; t3 (not downloaded) was queued after it, and nothing after t3 is on the device.
    player.playTracks([track('t2'), track('t3')], 0);
    expect(audio.loads).toEqual(['blob:local-t2']);
    player.next();
    expect(current(player.snapshot.queue)?.id).toBe('t2');
    expect(player.snapshot.status).toBe('ended');
    expect(player.snapshot.error).toBeNull();
    player.playTracks([track('t2'), track('t3')], 0);
    audio.emit({ type: 'ended' });
    expect(current(player.snapshot.queue)?.id).toBe('t2');
    expect(player.snapshot.status).toBe('ended');
    // With a downloaded song further on, both go straight to it.
    player.playTracks([track('t2'), track('t3'), track('t4')], 0);
    // What the end of t2 starts is buffered ahead, for a gapless hand-over.
    expect(audio.preloads.at(-1)).toBe('blob:local-t4');
    player.next();
    expect(current(player.snapshot.queue)?.id).toBe('t4');
    expect(audio.loads.every((url) => url.startsWith('blob:'))).toBe(true);
  });

  it('streams every song again once back online', () => {
    const offline = { on: true };
    const { audio, player } = offlinePlayer(offline);
    player.playTracks(four(), 0);
    offline.on = false;
    player.jumpTo(0);
    expect(audio.loads.at(-1)).toBe('http://jf.test/Audio/t1/universal');
    expect(audio.preloads.at(-1)).toBe('blob:local-t2');
  });
});
