/**
 * The little of downloads (F34, F38) the shell holds: whether this browser can keep files, which
 * songs of the signed-in server are on the device, and their object URLs for the player. The
 * manager itself (`downloads.ts`) is its own chunk and fills these in.
 */
import { createStore } from '@renaissance/core';
import { useSyncExternalStore } from 'react';

import { useOffline } from './offline';

/** Song ids of the signed-in server with a finished download. */
export const downloadedStore = createStore<ReadonlySet<string>>(new Set());

/** Song id → object URL of its file, for the player (`localUrl`). */
export const localUrls = new Map<string, string>();

/** Set while this browser holds downloads, so the manager's chunk loads at start only then. */
export const DOWNLOADS_HINT = 'renaissance.downloads';

/**
 * The Origin Private File System with writable streams (Chrome, Edge, Firefox, Safari 26). Older
 * Safari has the folder but no way to write to it from a page, so it counts as no.
 */
export function downloadsSupported(): boolean {
  try {
    return (
      typeof navigator !== 'undefined' &&
      typeof navigator.storage?.getDirectory === 'function' &&
      typeof FileSystemFileHandle !== 'undefined' &&
      'createWritable' in FileSystemFileHandle.prototype
    );
  } catch {
    return false;
  }
}

let loaded = false;

/** Called by the manager's chunk when it loads in this tab. */
export function noteDownloadsLoaded(): void {
  loaded = true;
}

/**
 * True when this browser holds downloads, or this tab has the manager loaded: a sign-out in another
 * tab clears the hint before this one follows it, and this tab must still stop and wipe its own.
 */
export function hasDownloads(): boolean {
  if (loaded) return true;
  try {
    return localStorage.getItem(DOWNLOADS_HINT) === '1';
  } catch {
    return false;
  }
}

/** True when this song is downloaded; re-renders when that changes. */
export function useDownloaded(trackId: string): boolean {
  return useSyncExternalStore(downloadedStore.subscribe, () => downloadedStore.get().has(trackId));
}

/** Offline (Q19) only a downloaded song plays: true for one that cannot now. */
export function useUnplayable(trackId: string): boolean {
  const downloaded = useDownloaded(trackId);
  return useOffline() && !downloaded;
}

/** Every downloaded song id, for filters. */
export function useDownloadedIds(): ReadonlySet<string> {
  return useSyncExternalStore(downloadedStore.subscribe, downloadedStore.get);
}
