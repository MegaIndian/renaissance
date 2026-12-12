/**
 * Kept playlists on web (F37): a playlist kept downloaded follows the server. After each library
 * sync, and once at app open, the tab that downloads asks the server for each kept playlist's songs
 * and hands them to the manager (`syncDownload`), which downloads the songs added, deletes the
 * songs taken out unless another download holds them, and takes the new order. A playlist the
 * library sync no longer lists was deleted on the server: its download is removed and a notice
 * says so.
 *
 * Loaded with the `downloads` strings by `downloads.ts`; nothing of it is in the shell.
 */
import { isKeptSynced } from '@renaissance/core';
import type { DownloadKind, Track } from '@renaissance/core';

import { downloadsStore, isDownloadTab, removeDownload, syncDownload } from './downloads';
import { reportError } from './errors';
import { i18n } from './i18n';
import { libraryStore } from './library';
import { isOffline } from './offline';
import { sessionStore } from './session';
import { toast } from './toast';

/** What a kept download's source says now: its songs and name, or that it is gone. */
export type KeepSourceResult =
  { tracks: Track[]; name?: string; imageId?: string | undefined } | 'gone' | null;

/**
 * Lists a kept download's songs as the server has them. `librarySynced` is true right after a
 * library sync, when the library's own list says whether the item still exists. `null` skips it
 * this time (it cannot be read now).
 */
export type KeepSource = (id: string, librarySynced: boolean) => Promise<KeepSourceResult>;

const playlistSource: KeepSource = async (id, librarySynced) => {
  const { session, adapter } = sessionStore.get();
  if (!session || !adapter) return null;
  const playlist = libraryStore.get().snapshot.playlists.find((p) => p.id === id);
  if (!playlist) return librarySynced ? 'gone' : null;
  const entries = await adapter.library(session).playlistTracks(id);
  return {
    tracks: entries.map(({ entryId: _entryId, ...track }) => track),
    name: playlist.name,
    imageId: playlist.imageId,
  };
};

/**
 * The source of each kind that follows the server (`KEEP_SYNCED_KINDS`). A smart playlist (F17)
 * registers its own with `registerKeepSource` when it lands.
 */
const sources = new Map<DownloadKind, KeepSource>([['playlist', playlistSource]]);

export function registerKeepSource(kind: DownloadKind, source: KeepSource): void {
  sources.set(kind, source);
}

let running: Promise<void> | null = null;
let again: boolean | null = null;

/**
 * Brings every kept download of the signed-in account in line with the server, one at a time.
 * A call while one runs is queued once (a library sync wins over an app-open call).
 */
export function syncKeptPlaylists(librarySynced: boolean): Promise<void> {
  if (running) {
    again = (again ?? false) || librarySynced;
    return running;
  }
  running = run(librarySynced).finally(() => {
    running = null;
    const next = again;
    again = null;
    if (next !== null) void syncKeptPlaylists(next);
  });
  return running;
}

async function run(librarySynced: boolean): Promise<void> {
  const kept = downloadsStore.get().groups.filter((view) => isKeptSynced(view.group.kind));
  for (const { group } of kept) {
    if (!isDownloadTab() || isOffline()) return;
    const source = sources.get(group.kind);
    if (!source) continue;
    try {
      const result = await source(group.id, librarySynced);
      if (result === null) continue;
      if (result === 'gone') {
        await removeDownload(group.key);
        toast(i18n.t('downloads.keepGone', { name: group.name }), { durationMs: 10_000 });
        continue;
      }
      await syncDownload(group.key, result.tracks, {
        ...(result.name !== undefined ? { name: result.name } : {}),
        ...('imageId' in result ? { imageId: result.imageId } : {}),
      });
    } catch (error) {
      // The next library sync tries again.
      reportError('downloads', 'A kept playlist could not be synced', { kind: group.kind }, error);
    }
  }
}

/** For tests: forget a run in progress. */
export function resetKeepSynced(): void {
  running = null;
  again = null;
}
