/**
 * Keep-synced downloads (F37): a playlist kept downloaded follows the server. Each library sync
 * (and the app opening) reads its songs again; songs added are downloaded, songs removed leave the
 * device unless another download still holds them, and the order follows the server's. A playlist
 * deleted on the server stops being kept.
 *
 * These are the pure parts: the diff of two song lists, the reference count over the download
 * groups, and the status a kept playlist shows. `DownloadManager.sync` applies a diff.
 */
import type { DownloadGroupView, DownloadKind } from './downloads';

/**
 * The kinds of download that follow the server. A smart playlist (F17) joins by adding its kind
 * here and a source for its songs on each platform.
 */
export const KEEP_SYNCED_KINDS: readonly DownloadKind[] = ['playlist'];

export function isKeptSynced(kind: DownloadKind): boolean {
  return KEEP_SYNCED_KINDS.includes(kind);
}

export interface TrackListDiff {
  /** The server's song ids in its order, each once. */
  next: string[];
  /** In `next`, not before; in the server's order. */
  added: string[];
  /** Before, not in `next`; in the old order. */
  removed: string[];
  /** The songs in both lists are in another order. */
  reordered: boolean;
}

/** Song ids in this order, each once (a playlist may hold a song twice; its file is one). */
export function uniqueIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)];
}

/** What changed between the song ids a download holds and the ones the server lists now. */
export function diffTrackIds(before: readonly string[], after: readonly string[]): TrackListDiff {
  const next = uniqueIds(after);
  const nextSet = new Set(next);
  const beforeSet = new Set(before);
  const added = next.filter((id) => !beforeSet.has(id));
  const removed = uniqueIds(before).filter((id) => !nextSet.has(id));
  const stayedBefore = uniqueIds(before).filter((id) => nextSet.has(id));
  const stayedAfter = next.filter((id) => beforeSet.has(id));
  const reordered = stayedBefore.some((id, i) => stayedAfter[i] !== id);
  return { next, added, removed, reordered };
}

/** True when the diff changes nothing. */
export function unchanged(diff: TrackListDiff): boolean {
  return !diff.added.length && !diff.removed.length && !diff.reordered;
}

/** The part of a download group the reference count reads. */
export interface Holder {
  key: string;
  account: string;
  trackIds: readonly string[];
}

/** How many groups hold each song of this account: a song's file goes when its count is 0. */
export function holdCounts(holders: Iterable<Holder>, account: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const holder of holders) {
    if (holder.account !== account) continue;
    for (const id of new Set(holder.trackIds)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/**
 * Of `ids`, the songs no group but `except` holds: once `except` lets them go (a kept playlist lost
 * them on the server, or was removed), their files can be deleted. Another kept playlist, an album,
 * an artist or a song downloaded by hand keeps a song on the device.
 */
export function releasedIds(
  holders: Iterable<Holder>,
  account: string,
  ids: readonly string[],
  except: string,
): string[] {
  const others = holdCounts(
    [...holders].filter((holder) => holder.key !== except),
    account,
  );
  return uniqueIds(ids).filter((id) => !others.has(id));
}

/** What a kept playlist says about itself, on its page and in Settings. */
export type KeepStatus =
  | { kind: 'synced' }
  | { kind: 'toDownload'; count: number }
  | { kind: 'waitingForWifi'; count: number }
  | { kind: 'offline'; count: number }
  | { kind: 'paused'; count: number }
  | { kind: 'full'; count: number }
  | { kind: 'failed'; count: number };

export interface KeepNetwork {
  /** Offline mode, or the server cannot be reached (Q19). */
  offline: boolean;
  /** Wi-Fi only (F35) lets downloads run on this network. */
  wifiAllowed: boolean;
  /** The queue stopped because the device is full (`DownloadsSnapshot.failure`). */
  full?: boolean;
}

/**
 * The status of a kept playlist's download: synced when every song is on the device; otherwise how
 * many songs are left, and why they wait when they do (paused, no room left, failed, offline, Wi-Fi
 * only). `failed` counts the songs that failed; the others count every song not on the device.
 */
export function keepStatus(view: DownloadGroupView, network: KeepNetwork): KeepStatus {
  const count = Math.max(0, view.total - view.done);
  if (count === 0) return { kind: 'synced' };
  if (view.status === 'paused') return { kind: 'paused', count };
  if (network.full) return { kind: 'full', count };
  if (view.status === 'failed') return { kind: 'failed', count: view.failed };
  if (network.offline) return { kind: 'offline', count };
  if (!network.wifiAllowed) return { kind: 'waitingForWifi', count };
  return { kind: 'toDownload', count };
}
