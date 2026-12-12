/**
 * "+ Add to my collection" on library rows (F86): files a song, album or artist the server already
 * has in this profile's collection at once (nothing is fetched), says so, and offers Undo
 * (DESIGN.md rule 10). Its strings are the `tracks` namespace, loaded by every screen with rows.
 */
import type { CollectionItem } from '@renaissance/core';
import type { TFunction } from 'i18next';

import { collectionStore, hubStore } from './hub';
import { toast } from './toast';

export async function addToMine(id: string, title: string, t: TFunction): Promise<void> {
  const client = hubStore.get().client;
  if (!client) {
    toast(t('collection.hubAway'), { tone: 'danger' });
    return;
  }
  try {
    const entry = await client.addToCollection(id);
    collectionStore.put(entry);
    toast(t('collection.added', { title }), { undo: () => void removeFromMine(entry, t) });
  } catch {
    toast(t('collection.failed', { title }), { tone: 'danger' });
  }
}

/** Takes the row out of this profile's collection; the file stays on the server for everyone. */
export async function removeFromMine(entry: CollectionItem, t: TFunction): Promise<void> {
  const client = hubStore.get().client;
  if (!client) {
    toast(t('collection.hubAway'), { tone: 'danger' });
    return;
  }
  try {
    await client.removeFromCollection(entry.id);
    collectionStore.drop(entry.item);
    toast(t('collection.removed', { title: entry.title }));
  } catch {
    toast(t('catalogue.toastUndoFailed'), { tone: 'danger' });
  }
}
