/**
 * The collection index every "+" tests against (F86), worked out once per change rather than once
 * per row: the hub's ids plus every other id of an artist the profile holds (a song may credit the
 * artist under another id than the one it was filed under), and what makes a library item the
 * profile's without being filed itself (a song's album and artists, an album's artists).
 */
import { withArtistIds } from '@renaissance/core';
import type { Album, Artist, CollectionIndex, Track } from '@renaissance/core';

import { libraryStore } from './library';

let lastIndex: CollectionIndex | null = null;
let lastArtists: readonly Artist[] | null = null;
let lastOut: CollectionIndex | null = null;

/** `withArtistIds`, remembered for the last index and artist list it was asked about. */
export function expandedIndex(
  index: CollectionIndex | null,
  artists: readonly Artist[] = libraryStore.get().snapshot.artists,
): CollectionIndex | null {
  if (!index) return null;
  if (index !== lastIndex || artists !== lastArtists) {
    lastIndex = index;
    lastArtists = artists;
    lastOut = withArtistIds(index, artists);
  }
  return lastOut;
}

let lastTracks: readonly Track[] | null = null;
let lastAlbums: readonly Album[] | null = null;
let through = new Map<string, readonly (string | undefined)[]>();

/** The ids through which a library song or album can be the profile's; none for anything else. */
export function libraryThrough(id: string | undefined): readonly (string | undefined)[] {
  if (!id) return [];
  const { tracks, albums } = libraryStore.get().snapshot;
  if (tracks !== lastTracks || albums !== lastAlbums) {
    lastTracks = tracks;
    lastAlbums = albums;
    through = new Map();
    for (const a of albums) through.set(a.id, a.artistIds);
    for (const t of tracks) through.set(t.id, [t.albumId, ...t.artistIds]);
  }
  return through.get(id) ?? [];
}
