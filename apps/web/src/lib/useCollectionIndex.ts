import type { CollectionIndex } from '@renaissance/core';

import { expandedIndex } from './collection-index';
import { collectionStore } from './hub';
import { libraryStore } from './library';
import { useStoreSlice } from './useStore';

/**
 * This profile's collection as the screens test rows against it (F86): the hub's ids plus every
 * other id of an artist it holds (see `expandedIndex`). `null` while the collection is not known.
 */
export function useCollectionIndex(): CollectionIndex | null {
  const index = useStoreSlice(collectionStore, (s) => s.index);
  const artists = useStoreSlice(libraryStore, (s) => s.snapshot.artists);
  return expandedIndex(index, artists);
}
