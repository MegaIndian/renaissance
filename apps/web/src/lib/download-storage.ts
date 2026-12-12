/**
 * Where downloads live on web (F38): the files in the Origin Private File System, one flat folder
 * `downloads/` with one file per song, named by `downloadKey`; the manifest in its own IndexedDB
 * database, `renaissance-downloads`, with one row per group and one per song.
 */
import type {
  DownloadGroup,
  DownloadManifest,
  DownloadRecord,
  DownloadStorage,
  DownloadWriter,
} from '@renaissance/core';

const FOLDER = 'downloads';
export const MANIFEST_DB = 'renaissance-downloads';

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotFoundError';
}

export class OpfsStorage implements DownloadStorage {
  private dir: Promise<FileSystemDirectoryHandle> | null = null;

  constructor(
    private readonly root: () => Promise<FileSystemDirectoryHandle> = () =>
      navigator.storage.getDirectory(),
  ) {}

  private folder(): Promise<FileSystemDirectoryHandle> {
    this.dir ??= this.root().then((root) => root.getDirectoryHandle(FOLDER, { create: true }));
    return this.dir;
  }

  async size(name: string): Promise<number> {
    try {
      const handle = await (await this.folder()).getFileHandle(name);
      return (await handle.getFile()).size;
    } catch (error) {
      if (isNotFound(error)) return 0;
      throw error;
    }
  }

  async open(name: string, offset: number): Promise<DownloadWriter> {
    const handle = await (await this.folder()).getFileHandle(name, { create: true });
    const writable = await handle.createWritable({ keepExistingData: offset > 0 });
    if (offset > 0) {
      await writable.truncate(offset);
      await writable.seek(offset);
    }
    return {
      write: (chunk) => writable.write(chunk as Uint8Array<ArrayBuffer>),
      close: () => writable.close(),
      abort: () => writable.abort(),
    };
  }

  async remove(name: string): Promise<void> {
    try {
      await (await this.folder()).removeEntry(name);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async list(): Promise<string[]> {
    const names: string[] = [];
    for await (const name of (await this.folder()).keys()) names.push(name);
    return names;
  }

  /** The finished file, for an object URL. */
  async file(name: string): Promise<File> {
    const handle = await (await this.folder()).getFileHandle(name);
    return handle.getFile();
  }
}

/** One request as a promise. */
function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

type StoreName = 'groups' | 'records';

/**
 * The manifest on plain IndexedDB (no `idb` here: sharing it with the shell's library cache would
 * split the shell into more chunks than it needs).
 */
export class IndexedDbManifest implements DownloadManifest {
  private db: Promise<IDBDatabase>;

  constructor(name = MANIFEST_DB) {
    this.db = (async () => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('groups', { keyPath: 'key' });
        request.result.createObjectStore('records', { keyPath: 'key' });
      };
      return done(request);
    })();
  }

  private async store(name: StoreName, mode: IDBTransactionMode): Promise<IDBObjectStore> {
    return (await this.db).transaction(name, mode).objectStore(name);
  }

  async load(): Promise<{ groups: DownloadGroup[]; records: DownloadRecord[] }> {
    const [groups, records] = await Promise.all([
      this.store('groups', 'readonly').then((s) => done(s.getAll() as IDBRequest<DownloadGroup[]>)),
      this.store('records', 'readonly').then((s) =>
        done(s.getAll() as IDBRequest<DownloadRecord[]>),
      ),
    ]);
    return { groups, records };
  }

  async putGroup(group: DownloadGroup): Promise<void> {
    await done((await this.store('groups', 'readwrite')).put(group));
  }

  async deleteGroup(key: string): Promise<void> {
    await done((await this.store('groups', 'readwrite')).delete(key));
  }

  async putRecord(record: DownloadRecord): Promise<void> {
    await done((await this.store('records', 'readwrite')).put(record));
  }

  async deleteRecord(key: string): Promise<void> {
    await done((await this.store('records', 'readwrite')).delete(key));
  }

  async clear(): Promise<void> {
    await Promise.all(
      (['groups', 'records'] as const).map(async (name) =>
        done((await this.store(name, 'readwrite')).clear()),
      ),
    );
  }

  async close(): Promise<void> {
    (await this.db.catch(() => null))?.close();
  }
}
