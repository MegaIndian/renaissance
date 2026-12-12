/**
 * Which songs each playlist holds, by id, kept on this device while it holds downloads (Q19, F36).
 * Offline the server cannot list a playlist, so its page lists these: the downloaded ones play, the
 * rest are dimmed. Kept in localStorage per account (its downloads' key) and removed with them.
 */
import type { Playlist } from '@renaissance/core';

type Kept = Record<string, { sig: string; ids: string[] }>;

const PREFIX = 'renaissance.playlist-songs.';

/** Changes when the playlist's songs may have: a song added or removed changes the count or the length. */
function signature(playlist: Playlist): string {
  return `${playlist.trackCount}:${playlist.duration ?? ''}`;
}

function read(account: string): Kept {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PREFIX + account) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Kept) : {};
  } catch {
    return {};
  }
}

function write(account: string, kept: Kept): void {
  try {
    localStorage.setItem(PREFIX + account, JSON.stringify(kept));
  } catch {
    /* storage full or blocked: this playlist is not kept */
  }
}

/** The kept song ids of a playlist, in its order; `undefined` when none are kept. */
export function playlistSongIds(account: string, playlistId: string): string[] | undefined {
  const ids = read(account)[playlistId]?.ids;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : undefined;
}

/** Keep the songs the server just listed for this playlist. */
export function rememberPlaylistSongs(
  account: string,
  playlist: Playlist,
  ids: readonly string[],
): void {
  const kept = read(account);
  const sig = signature(playlist);
  const before = kept[playlist.id];
  if (before?.sig === sig && before.ids.join() === ids.join()) return;
  kept[playlist.id] = { sig, ids: [...ids] };
  write(account, kept);
}

/** Forget every playlist of this account (a sign-out that removes its downloads). */
export function forgetPlaylistSongs(account: string): void {
  try {
    localStorage.removeItem(PREFIX + account);
  } catch {
    /* nothing kept */
  }
}

/**
 * Bring the kept lists up to date with the library's playlists: fetch, one playlist at a time, those
 * whose count or length changed since they were kept (all of them the first time), and drop the
 * playlists that are gone. A fetch that fails stops the pass; the next one carries on.
 */
export async function refreshPlaylistSongs(
  account: string,
  playlists: readonly Playlist[],
  songIds: (playlistId: string) => Promise<string[]>,
  stillWanted: () => boolean = () => true,
): Promise<void> {
  const kept = read(account);
  const next: Kept = {};
  for (const playlist of playlists) {
    const before = kept[playlist.id];
    if (before) next[playlist.id] = before;
  }
  for (const playlist of playlists) {
    const sig = signature(playlist);
    if (next[playlist.id]?.sig === sig) continue;
    if (!stillWanted()) break;
    try {
      next[playlist.id] = { sig, ids: await songIds(playlist.id) };
    } catch {
      break;
    }
  }
  if (stillWanted()) write(account, next);
}
