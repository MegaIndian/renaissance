/**
 * The Origin Private File System and `navigator.storage` for jsdom, which has neither: a folder
 * tree in memory, writable streams that keep what was written only on `close`, an estimate and a
 * persist answer the test sets.
 */
import { vi } from 'vitest';

function notFound(): DOMException {
  return new DOMException('not found', 'NotFoundError');
}

export class FakeFileHandle {
  readonly kind = 'file';
  data: number[] = [];
  constructor(readonly name: string) {}
  getFile(): Promise<File> {
    return Promise.resolve(new File([Uint8Array.from(this.data)], this.name));
  }
  createWritable({ keepExistingData = false }: { keepExistingData?: boolean } = {}) {
    const commit = (next: number[]) => (this.data = next);
    let data = keepExistingData ? [...this.data] : [];
    let position = 0;
    return Promise.resolve({
      write(chunk: Uint8Array) {
        const next = [...data];
        chunk.forEach((byte, i) => (next[position + i] = byte));
        data = next;
        position += chunk.length;
        return Promise.resolve();
      },
      seek(offset: number) {
        position = offset;
        return Promise.resolve();
      },
      truncate(size: number) {
        data = data.slice(0, size);
        return Promise.resolve();
      },
      close() {
        commit(data);
        return Promise.resolve();
      },
      abort() {
        return Promise.resolve();
      },
    });
  }
}

export class FakeDirectory {
  readonly kind = 'directory';
  entries = new Map<string, FakeDirectory | FakeFileHandle>();
  constructor(readonly name: string) {}
  getDirectoryHandle(name: string, { create = false } = {}) {
    let entry = this.entries.get(name);
    if (!entry && create) this.entries.set(name, (entry = new FakeDirectory(name)));
    if (!(entry instanceof FakeDirectory)) return Promise.reject(notFound());
    return Promise.resolve(entry);
  }
  getFileHandle(name: string, { create = false } = {}) {
    let entry = this.entries.get(name);
    if (!entry && create) this.entries.set(name, (entry = new FakeFileHandle(name)));
    if (!(entry instanceof FakeFileHandle)) return Promise.reject(notFound());
    return Promise.resolve(entry);
  }
  removeEntry(name: string) {
    if (!this.entries.delete(name)) return Promise.reject(notFound());
    return Promise.resolve();
  }
  async *keys() {
    for (const name of this.entries.keys()) yield name;
  }
  /** The files under `downloads/`, name → bytes. */
  downloads(): Map<string, number[]> {
    const dir = this.entries.get('downloads');
    const out = new Map<string, number[]>();
    if (dir instanceof FakeDirectory) {
      for (const [name, entry] of dir.entries) {
        if (entry instanceof FakeFileHandle) out.set(name, entry.data);
      }
    }
    return out;
  }
}

export interface FakeStorageManager {
  root: FakeDirectory;
  estimate: { usage: number; quota: number };
  persisted: boolean;
  persistAnswer: boolean;
}

/** Installs the fakes; `uninstall` puts jsdom back (no OPFS, as older Safari). */
export function installOpfs(): FakeStorageManager & { uninstall: () => void } {
  const state: FakeStorageManager = {
    root: new FakeDirectory(''),
    estimate: { usage: 5 * 1024 * 1024, quota: 1024 * 1024 * 1024 },
    persisted: false,
    persistAnswer: true,
  };
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: {
      getDirectory: () => Promise.resolve(state.root),
      estimate: () => Promise.resolve(state.estimate),
      persisted: () => Promise.resolve(state.persisted),
      persist: vi.fn(() => {
        state.persisted = state.persistAnswer;
        return Promise.resolve(state.persistAnswer);
      }),
    },
  });
  vi.stubGlobal('FileSystemFileHandle', FakeFileHandle);
  let urls = 0;
  const created = vi.fn(() => `blob:http://localhost/${++urls}`);
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: created });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  return Object.assign(state, {
    uninstall: () => {
      Reflect.deleteProperty(navigator, 'storage');
      vi.unstubAllGlobals();
    },
  });
}

/** A server for `fetch` that answers every download with the whole file of `size` bytes. */
export function fakeDownloadServer(size = 64) {
  const requests: { url: string; range: string | null }[] = [];
  let hold: Promise<void> | null = null;
  let release: () => void = () => undefined;
  const missing = new Set<string>();
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const range = new Headers(init?.headers).get('range');
    requests.push({ url, range });
    if (hold) {
      const signal = init?.signal;
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        void hold?.then(resolve);
      });
    }
    if ([...missing].some((id) => url.includes(id))) return new Response(null, { status: 404 });
    const body = Uint8Array.from({ length: size }, (_, i) => i % 251);
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'audio/mpeg', 'content-length': String(size) },
    });
  });
  return {
    fetch,
    requests,
    missing,
    hold() {
      hold = new Promise((r) => (release = r));
    },
    release() {
      hold = null;
      release();
    },
  };
}
