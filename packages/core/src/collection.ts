/**
 * Per-profile collections on the client (F86): the hub's list of what this profile holds, as a
 * set of Jellyfin ids the screens test rows against, and the one decision every "+" makes. Jellyfin
 * stays the source of truth for the items themselves; this holds only membership.
 */
import type { CollectionItem } from './hub';
import type { Album, Artist, Track } from './models';
import { createStore } from './store';
import type { Store } from './store';

/** The Jellyfin ids this profile holds (songs, albums and artists share one id space). */
export type CollectionIndex = ReadonlySet<string>;

/**
 * What a "+" on a row does:
 * - `request`: the server does not have it; ask the hub to fetch it (F61).
 * - `add`: the server has it and this profile does not; filing it is instant, nothing is fetched.
 * - `mine`: already in this profile's collection (itself, or through its album or artist).
 * - `unknown`: on the server, but the collection is not known (no hub, not loaded yet): no "+".
 */
export type PlusAction = 'request' | 'add' | 'mine' | 'unknown';

/**
 * The one decision for every "+", in the search box, a catalogue list or a library row. `through`
 * are the ids that make a song someone's without it being filed itself: its album and artists.
 */
export function plusAction(
  libraryId: string | undefined,
  index: CollectionIndex | null,
  through: readonly (string | undefined)[] = [],
): PlusAction {
  if (!libraryId) return 'request';
  if (!index) return 'unknown';
  return index.has(libraryId) || through.some((id) => !!id && index.has(id)) ? 'mine' : 'add';
}

/** Whether a song is this profile's: filed itself, or through its album or one of its artists. */
export function ownsTrack(
  index: CollectionIndex,
  track: Pick<Track, 'id' | 'albumId' | 'artistIds'>,
): boolean {
  return plusAction(track.id, index, [track.albumId, ...track.artistIds]) === 'mine';
}

/** Whether an album is this profile's: filed itself, or through one of its artists. */
export function ownsAlbum(index: CollectionIndex, album: Pick<Album, 'id' | 'artistIds'>): boolean {
  return plusAction(album.id, index, album.artistIds) === 'mine';
}

/**
 * The index with every id of each artist it holds under any one of them. Jellyfin gives one artist
 * an id as album artist and others as a song's artist; the snapshot merges them by name into one
 * `Artist` with `ids`, so an artist filed under one id holds the songs credited under the others.
 */
export function withArtistIds(
  index: CollectionIndex,
  artists: readonly Pick<Artist, 'id' | 'ids'>[],
): CollectionIndex {
  let out: Set<string> | null = null;
  for (const a of artists) {
    const ids = a.ids ? [a.id, ...a.ids] : [a.id];
    if (!ids.some((id) => index.has(id))) continue;
    out ??= new Set(index);
    for (const id of ids) out.add(id);
  }
  return out ?? index;
}

/**
 * The Library's "Mine" (F86): the songs this profile holds, the albums it holds or holds a song
 * from, and the artists of either, each list in the order it was given.
 */
export function mineOf<T extends Track, A extends Album, R extends Artist>(
  index: CollectionIndex,
  library: { tracks: readonly T[]; albums: readonly A[]; artists: readonly R[] },
): { tracks: T[]; albums: A[]; artists: R[] } {
  const held = withArtistIds(index, library.artists);
  const tracks = library.tracks.filter((t) => ownsTrack(held, t));
  const albumIds = new Set<string>();
  const artistIds = new Set<string>();
  for (const t of tracks) {
    if (t.albumId) albumIds.add(t.albumId);
    for (const id of t.artistIds) artistIds.add(id);
  }
  const albums = library.albums.filter((a) => albumIds.has(a.id) || ownsAlbum(held, a));
  for (const a of albums) for (const id of a.artistIds) artistIds.add(id);
  // A merged artist is listed under one id; its songs and albums may credit any of the others.
  const artists = library.artists.filter((a) =>
    [a.id, ...(a.ids ?? [])].some((id) => artistIds.has(id) || held.has(id)),
  );
  return { tracks, albums, artists };
}

export interface CollectionState {
  /** The profile's collection, newest first; `null` until the hub has answered. */
  items: readonly CollectionItem[] | null;
  index: CollectionIndex | null;
}

/**
 * The collection cache: the hub's list, kept current by the adds and removals this device makes
 * (so a "+" turns into a tick at once) and replaced whenever the list is read again.
 */
export function createCollectionCache(): Store<CollectionState> & {
  load(items: readonly CollectionItem[]): void;
  put(item: CollectionItem): void;
  drop(item: string): void;
  clear(): void;
} {
  const store = createStore<CollectionState>({ items: null, index: null });
  const load = (items: readonly CollectionItem[]) =>
    store.set({ items, index: new Set(items.map((i) => i.item)) });
  return {
    ...store,
    load,
    put: (item) => load([item, ...(store.get().items ?? []).filter((i) => i.item !== item.item)]),
    drop: (item) => {
      const items = store.get().items;
      if (items) load(items.filter((i) => i.item !== item));
    },
    clear: () => store.set({ items: null, index: null }),
  };
}
