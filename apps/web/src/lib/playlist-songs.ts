/**
 * Which songs each playlist holds, by id, kept on this device while it holds downloads (Q19, F36).
 * Offline the server cannot list a playlist, so its page lists these: the downloaded ones play, the
 * rest are dimmed. Kept in IndexedDB (a big library's lists would not fit localStorage), one row per
 * account and playlist under the account's downloads key, and removed with that account's downloads.
 */
import type { Playlist } from '@renaissance/core';
import { openDB } from 'idb';
import type { DBSchema, IDBPDatabase } from 'idb';

export interface KeptSongs {
  /** The playlist's count and length when kept: a change means its songs did. */
  sig: string;
  ids: string[];
  /** When kept (ms): a reorder changes neither count nor length, so a day-old list is listed again. */
  at: number;
}

interface Schema extends DBSchema {
  lists: { key: string; value: KeptSongs };
}

export const PLAYLIST_SONGS_DB = 'renaissance-playlist-songs';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

let db: Promise<IDBPDatabase<Schema>> | null = null;

function open(): Promise<IDBPDatabase<Schema>> {
  db ??= openDB<Schema>(PLAYLIST_SONGS_DB, 1, {
    upgrade(database) {
      database.createObjectStore('lists');
    },
  });
  return db;
}

const keyOf = (account: string, playlistId: string): string => `${account}|${playlistId}`;
const rangeOf = (account: string): IDBKeyRange => IDBKeyRange.bound(`${account}|`, `${account}|￿`);

function signature(playlist: Playlist): string {
  return `${playlist.trackCount}:${playlist.duration ?? ''}`;
}

/** The kept song ids of a playlist, in its order; `undefined` when none are kept. */
export async function playlistSongIds(
  account: string,
  playlistId: string,
): Promise<string[] | undefined> {
  try {
    return (await (await open()).get('lists', keyOf(account, playlistId)))?.ids;
  } catch {
    return undefined;
  }
}

/** Keep the songs the server just listed for this playlist. */
export async function rememberPlaylistSongs(
  account: string,
  playlist: Playlist,
  ids: readonly string[],
): Promise<void> {
  try {
    const row: KeptSongs = { sig: signature(playlist), ids: [...ids], at: Date.now() };
    await (await open()).put('lists', row, keyOf(account, playlist.id));
  } catch {
    /* storage blocked or full: this playlist is not kept */
  }
}

/** Forget every playlist of this account (a sign-out that removes its downloads). */
export async function forgetPlaylistSongs(account: string): Promise<void> {
  try {
    await (await open()).delete('lists', rangeOf(account));
  } catch {
    /* nothing kept */
  }
}

/**
 * Bring the kept lists up to date with the library's playlists: list again, one playlist at a time,
 * those whose count or length changed or whose list is a day old (all of them the first time), and
 * drop the playlists that are gone. A playlist whose listing fails is passed over until the next
 * pass; the pass stops when it is no longer wanted (offline, another account).
 */
export async function refreshPlaylistSongs(
  account: string,
  playlists: readonly Playlist[],
  songIds: (playlistId: string) => Promise<string[]>,
  stillWanted: () => boolean = () => true,
  now: () => number = Date.now,
): Promise<void> {
  let database: IDBPDatabase<Schema>;
  try {
    database = await open();
  } catch {
    return;
  }
  const keys = await database.getAllKeys('lists', rangeOf(account));
  const wanted = new Set(playlists.map((playlist) => keyOf(account, playlist.id)));
  for (const key of keys) if (!wanted.has(key)) await database.delete('lists', key);
  for (const playlist of playlists) {
    if (!stillWanted()) return;
    const key = keyOf(account, playlist.id);
    const sig = signature(playlist);
    const before = await database.get('lists', key);
    if (before?.sig === sig && now() - before.at < MAX_AGE_MS) continue;
    const asked = now();
    let ids: string[];
    try {
      ids = await songIds(playlist.id);
    } catch {
      continue;
    }
    // The page may have kept a newer list while this one was asked for: that one stays.
    const latest = await database.get('lists', key);
    if (latest && latest.at >= asked) continue;
    if (stillWanted()) await database.put('lists', { sig, ids, at: now() }, key);
  }
}

/** For tests: close the database so it can be deleted. */
export async function closePlaylistSongs(): Promise<void> {
  const current = db;
  db = null;
  if (current) (await current.catch(() => null))?.close();
}
