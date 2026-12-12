/**
 * Server reads through TanStack Query, keyed per user so two household members never share a cache
 * entry (F86). Anything the local library snapshot already answers (lists, sorts, filters, search)
 * does not come through here; these are the per-item reads that need the server: album and playlist
 * tracks, an artist's biography, similar artists, and the home rows the server ranks.
 */
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { ServerError, creditsArtist, findArtist, sortAlbumTracks } from '@renaissance/core';
import type { Album, Artist, PlaylistEntry, Track } from '@renaissance/core';
import { kidSafe } from '@renaissance/core/profiles';

import { kidSafeStore } from './kid-safe';
import { libraryStore } from './library';
import { sessionStore } from './session';
import { useStoreSlice, useStoreValue } from './useStore';

export function useSession() {
  return useStoreValue(sessionStore);
}

export function useLibrary() {
  return useStoreValue(libraryStore);
}

export function useSnapshot() {
  return useStoreSlice(libraryStore, (s) => s.snapshot);
}

function userKey(): string {
  const s = sessionStore.get().session;
  return s ? `${s.server.id}:${s.userId}` : 'anonymous';
}

export const queryKeys = {
  albumTracks: (albumId: string) => ['albumTracks', userKey(), albumId] as const,
  album: (albumId: string) => ['album', userKey(), albumId] as const,
  artist: (artistId: string) => ['artist', userKey(), artistId] as const,
  similarArtists: (artistId: string) => ['similarArtists', userKey(), artistId] as const,
  playlistTracks: (playlistId: string) => ['playlistTracks', userKey(), playlistId] as const,
  recentlyPlayed: () => ['recentlyPlayed', userKey()] as const,
};

function library() {
  const { adapter, session } = sessionStore.get();
  if (!adapter || !session) throw new Error('signed out');
  return adapter.library(session);
}

/**
 * An album's tracks: the server's list (it knows tracks the cache has not synced yet), with the
 * cache's user data laid over it by id. The cache is what a heart patches at once, so the heart on
 * the album page fills the moment it is tapped instead of on the next refetch.
 */
export function useAlbumTracks(albumId: string | undefined) {
  const all = useStoreSlice(libraryStore, (s) => s.snapshot.tracks);
  const cached = useMemo(
    () => (albumId ? sortAlbumTracks(all.filter((t) => t.albumId === albumId)) : []),
    [all, albumId],
  );
  const query = useQuery<Track[]>({
    queryKey: queryKeys.albumTracks(albumId ?? ''),
    queryFn: () => library().albumTracks(albumId ?? ''),
    enabled: !!albumId && sessionStore.get().status === 'signedIn',
  });
  const hide = useStoreValue(kidSafeStore);
  const tracks = useMemo(() => {
    if (!query.data) return cached;
    const byId = new Map(cached.map((t) => [t.id, t]));
    const rows = query.data.map((t) => {
      const local = byId.get(t.id);
      return local ? overlayUserData(t, local) : t;
    });
    return kidSafe(rows, hide) as Track[];
  }, [query.data, cached, hide]);
  return { ...query, tracks, fromCache: !query.data };
}

/** The server row with the cache's favourite, the higher play count and the later last play. */
export function overlayUserData(server: Track, local: Track): Track {
  const playCount = Math.max(server.playCount, local.playCount);
  // A side without a last play counts as never played (0), so the other side's date wins.
  const when = (iso: string | undefined): number => (iso ? Date.parse(iso) || 0 : 0);
  const lastPlayed =
    when(local.lastPlayed) > when(server.lastPlayed) ? local.lastPlayed : server.lastPlayed;
  return {
    ...server,
    isFavorite: local.isFavorite,
    playCount,
    ...(lastPlayed !== undefined ? { lastPlayed } : {}),
  };
}

/** A 404 is the answer and is not asked again; anything else (a timeout, a reset) gets two more tries (design AE, prod AM). */
export function retryUnlessNotFound(count: number, error: unknown): boolean {
  return count < 2 && !isNotFound(error);
}

export function isNotFound(error: unknown): boolean {
  return error instanceof ServerError && error.status === 404;
}

export function useAlbum(albumId: string | undefined) {
  const cached = useStoreSlice(libraryStore, (s) =>
    s.snapshot.albums.find((a) => a.id === albumId),
  );
  const query = useQuery<Album>({
    queryKey: queryKeys.album(albumId ?? ''),
    queryFn: () => library().album(albumId ?? ''),
    enabled: !!albumId && !cached && sessionStore.get().status === 'signedIn',
    retry: retryUnlessNotFound,
  });
  return { ...query, album: cached ?? query.data };
}

/**
 * The artist behind a route id (F10). The snapshot's artists are merged by name, so the id may be
 * the server's `/Artists` id or the one tracks carry; both resolve. A route id the cache does not
 * know (a link from elsewhere) is fetched from the server and matched by name, so the page still
 * shows the cached songs; the server's record adds the biography.
 */
export function useArtist(artistId: string | undefined) {
  const artists = useStoreSlice(libraryStore, (s) => s.snapshot.artists);
  const byId = useMemo(() => findArtist(artists, artistId), [artists, artistId]);
  const query = useQuery<Artist>({
    queryKey: queryKeys.artist(artistId ?? ''),
    queryFn: () => library().artist(artistId ?? ''),
    enabled: !!artistId && sessionStore.get().status === 'signedIn',
    retry: retryUnlessNotFound,
  });
  const cached = byId ?? (query.data ? findArtist(artists, undefined, query.data.name) : undefined);
  const artist =
    cached && query.data
      ? { ...cached, ...query.data, id: cached.id, ids: cached.ids, isFavorite: cached.isFavorite }
      : (cached ?? query.data);
  return { ...query, artist };
}

/** The cached albums and songs credited to an artist under any of its ids or by name. */
export function useArtistItems(artist: Artist | undefined) {
  const tracks = useStoreSlice(libraryStore, (s) => s.snapshot.tracks);
  const albums = useStoreSlice(libraryStore, (s) => s.snapshot.albums);
  return useMemo(
    () => ({
      tracks: artist ? tracks.filter((t) => creditsArtist(t, artist)) : [],
      albums: artist ? albums.filter((a) => creditsArtist(a, artist)) : [],
    }),
    [artist, tracks, albums],
  );
}

export function useSimilarArtists(artistId: string | undefined) {
  return useQuery<Artist[]>({
    queryKey: queryKeys.similarArtists(artistId ?? ''),
    queryFn: () => library().similarArtists(artistId ?? '', 12),
    enabled: !!artistId && sessionStore.get().status === 'signedIn',
    staleTime: 10 * 60_000,
  });
}

export function usePlaylistTracks(playlistId: string | undefined) {
  const hide = useStoreValue(kidSafeStore);
  const query = useQuery<PlaylistEntry[]>({
    queryKey: queryKeys.playlistTracks(playlistId ?? ''),
    queryFn: () => library().playlistTracks(playlistId ?? ''),
    enabled: !!playlistId && sessionStore.get().status === 'signedIn',
  });
  const data = useMemo(
    () => (query.data ? (kidSafe(query.data, hide) as PlaylistEntry[]) : query.data),
    [query.data, hide],
  );
  // `all`: every entry as the server has it, for what addresses the server's list (positions,
  // the delete's Undo), so a kid-safe view never rewrites a playlist without its hidden songs.
  return { ...query, data, all: query.data };
}

/** The server's own "recently played" ranking, which knows about plays from other clients. */
export function useRecentlyPlayed(limit = 12) {
  const all = useStoreSlice(libraryStore, (s) => s.snapshot.tracks);
  const fromCache = useMemo(
    () =>
      all
        .filter((t) => t.lastPlayed)
        .sort((a, b) => Date.parse(b.lastPlayed ?? '') - Date.parse(a.lastPlayed ?? ''))
        .slice(0, limit),
    [all, limit],
  );
  const query = useQuery<Track[]>({
    queryKey: queryKeys.recentlyPlayed(),
    queryFn: () => library().recentlyPlayed(limit),
    enabled: sessionStore.get().status === 'signedIn',
    staleTime: 60_000,
  });
  const hide = useStoreValue(kidSafeStore);
  const server = useMemo(
    () => (query.data ? (kidSafe(query.data, hide) as Track[]) : undefined),
    [query.data, hide],
  );
  return server && server.length >= fromCache.length ? server : fromCache;
}
