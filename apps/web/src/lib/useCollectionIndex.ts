import { withArtistIds } from '@renaissance/core';
import type { CollectionIndex } from '@renaissance/core';
import { useMemo } from 'react';

import { collectionStore } from './hub';
import { libraryStore } from './library';
import { useStoreSlice } from './useStore';

/**
 * This profile's collection as the screens test rows against it (F86): the hub's ids plus every
 * other id of an artist it holds, since a song may credit the artist under another id than the
 * one it was filed under. `null` while the collection is not known.
 */
export function useCollectionIndex(): CollectionIndex | null {
  const index = useStoreSlice(collectionStore, (s) => s.index);
  const artists = useStoreSlice(libraryStore, (s) => s.snapshot.artists);
  return useMemo(() => index && withArtistIds(index, artists), [index, artists]);
}
