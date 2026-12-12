/**
 * What a tap does, in one place: favourites (F12) and the queue (F22); playlists (F13) live in
 * `playlist-actions.ts`, which only the screens that edit playlists load. Each action changes the
 * screen at once, talks to the server, says what it did in a toast and offers an undo (DESIGN.md
 * rule 10); a failed server call rolls the screen back and says so.
 */
import { creditsArtist, findArtist } from '@renaissance/core';
import type { Album, Artist, CacheItem, Playlist, Track } from '@renaissance/core';
import type { TFunction } from 'i18next';

import { libraryStore, patchItems } from './library';
import { artistNameOf, playlistNameOf, titleOf } from './names';
import { getPlayer } from './player';
import { sessionStore } from './session';
import { toast } from './toast';

function current() {
  const { adapter, session } = sessionStore.get();
  if (!adapter || !session) throw new Error('signed out');
  return { adapter, session };
}

type Kind = 'track' | 'album' | 'artist' | 'playlist';

function setLocalFavorite(kind: Kind, id: string, favorite: boolean, broadcast: boolean): void {
  patchItems(
    kind,
    (item: CacheItem) =>
      item.id === id && item.isFavorite !== favorite ? { ...item, isFavorite: favorite } : item,
    { broadcast },
  );
}

export async function toggleFavorite(
  kind: Kind,
  item: Track | Album | Artist | Playlist,
  t: TFunction,
): Promise<void> {
  const next = !item.isFavorite;
  const title =
    'title' in item
      ? titleOf(item, t)
      : kind === 'artist'
        ? artistNameOf(item, t)
        : playlistNameOf(item, t);
  if (await setFavorite(kind, item.id, next)) {
    toast(t(next ? 'favorites.added' : 'favorites.removed', { title }), {
      undo: () => void toggleFavorite(kind, { ...item, isFavorite: next }, t),
    });
  } else {
    toast(t('error.failed'), { tone: 'danger' });
  }
}

/**
 * The heart without a toast: the screen changes at once, the server is told, and a failure rolls the
 * screen back. Resolves whether the server agreed. The watch remote (F54) uses it directly.
 */
export async function setFavorite(kind: Kind, id: string, favorite: boolean): Promise<boolean> {
  // A rollback puts back what the cache had, which is not always the opposite: the watch sends the
  // heart it wants, and that can be the heart the song already has.
  const before = cachedFavorite(kind, id) ?? !favorite;
  // This tab changes at once; the other tabs hear of it once the server agrees (or on the rollback).
  setLocalFavorite(kind, id, favorite, false);
  try {
    const { adapter, session } = current();
    await adapter.favorites.set(session, id, favorite);
    return true;
  } catch {
    setLocalFavorite(kind, id, before, true);
    return false;
  }
}

function cachedFavorite(kind: Kind, id: string): boolean | undefined {
  const { snapshot } = libraryStore.get();
  const items: readonly CacheItem[] =
    kind === 'track'
      ? snapshot.tracks
      : kind === 'album'
        ? snapshot.albums
        : kind === 'artist'
          ? snapshot.artists
          : snapshot.playlists;
  return items.find((item) => item.id === id)?.isFavorite;
}

export function playNow(tracks: Track[], startAt = 0): void {
  getPlayer().playTracks(tracks, startAt);
}

/** Added to an empty queue, the songs start playing, and the toast says that, not "added" (design AD). */
function startedMessage(tracks: Track[], t: TFunction): string {
  return tracks.length === 1 && tracks[0]
    ? t('queue.startedPlaying', { title: titleOf(tracks[0], t) })
    : t('queue.startedPlayingCount', { count: tracks.length });
}

export function playNext(tracks: Track[], t: TFunction): void {
  if (!tracks.length) return;
  const player = getPlayer();
  const before = player.snapshot.queue;
  player.playNext(tracks);
  const message =
    before.index < 0
      ? startedMessage(tracks, t)
      : tracks.length === 1 && tracks[0]
        ? t('queue.addedNext', { title: titleOf(tracks[0], t) })
        : t('queue.addedCountNext', { count: tracks.length });
  toast(message, {
    undo: () => undoQueueAdd(before.items.length, tracks.length, before.index + 1),
  });
}

export function addToQueue(tracks: Track[], t: TFunction): void {
  if (!tracks.length) return;
  const player = getPlayer();
  const before = player.snapshot.queue;
  player.addToEnd(tracks);
  const message =
    before.index < 0
      ? startedMessage(tracks, t)
      : tracks.length === 1 && tracks[0]
        ? t('queue.addedToEnd', { title: titleOf(tracks[0], t) })
        : t('queue.addedCountEnd', { count: tracks.length });
  toast(message, {
    undo: () => undoQueueAdd(before.items.length, tracks.length, before.items.length),
  });
}

function undoQueueAdd(lengthBefore: number, added: number, insertedAt: number): void {
  const player = getPlayer();
  if (player.snapshot.queue.items.length !== lengthBefore + added) return;
  for (let i = 0; i < added; i++) player.removeAt(Math.max(0, insertedAt));
}

/** Every track of an album from the cache, in disc and track order; the album page uses the server list. */
export function cachedAlbumTracks(albumId: string): Track[] {
  return libraryStore
    .get()
    .snapshot.tracks.filter((x) => x.albumId === albumId)
    .sort(
      (a, b) =>
        (a.discNumber ?? 1) - (b.discNumber ?? 1) || (a.trackNumber ?? 0) - (b.trackNumber ?? 0),
    );
}

/** Every cached track credited to the artist behind this id, under any of its ids or by name. */
export function cachedArtistTracks(artistId: string): Track[] {
  const { artists, tracks } = libraryStore.get().snapshot;
  const artist = findArtist(artists, artistId);
  if (!artist) return tracks.filter((x) => x.artistIds.includes(artistId));
  return tracks.filter((x) => creditsArtist(x, artist));
}
