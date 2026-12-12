/**
 * Bulk actions on picked songs (F16). Each says what it did in one toast with one Undo for the
 * whole batch (DESIGN.md rule 10). Play next, Add to queue and Add to playlist reuse the single-song
 * actions, which already take a list; this module holds what they do not cover.
 */
import { favoriteChanges, removalOrder, undoOnce } from '@renaissance/core/selection';
import type { CacheItem, Track } from '@renaissance/core';
import type { IconName } from '@renaissance/design';
import type { TFunction } from 'i18next';

import { playNow } from './actions';
import { broadcastLibraryChange, patchItems } from './library';
import { getPlayer } from './player';
import { sessionStore } from './session';
import { toast } from './toast';

/** Play the picked songs in list order; Undo puts the queue back as it was. */
export function playSelection(tracks: Track[], t: TFunction): void {
  if (!tracks.length) return;
  const player = getPlayer();
  const before = player.snapshot.queue;
  const position = player.snapshot.position;
  playNow(tracks, 0);
  toast(t('queue.startedPlayingCount', { count: tracks.length }), {
    undo: () => player.restore(before, position),
  });
}

function setLocal(ids: ReadonlySet<string>, favorite: boolean, broadcast: boolean): void {
  patchItems(
    'track',
    (item: CacheItem) =>
      ids.has(item.id) && item.isFavorite !== favorite ? { ...item, isFavorite: favorite } : item,
    { broadcast },
  );
}

/**
 * Favourite or unfavourite every picked song. Only the songs not already in that state change, and
 * Undo changes those back, so an undo never unhearts a song that was a favourite before. A song the
 * server refused goes back on screen; the toast counts the ones that changed.
 */
export async function setFavorites(
  tracks: Track[],
  favorite: boolean,
  t: TFunction,
  options: { quiet?: boolean } = {},
): Promise<void> {
  const changing = favoriteChanges(tracks, favorite);
  if (!changing.length) {
    if (!options.quiet) {
      toast(t(favorite ? 'selection.favourited' : 'selection.unfavourited', { count: 0 }));
    }
    return;
  }
  setLocal(new Set(changing.map((x) => x.id)), favorite, false);
  const { adapter, session } = sessionStore.get();
  const results = await Promise.allSettled(
    changing.map((track) => {
      if (!adapter || !session) return Promise.reject(new Error('signed out'));
      return adapter.favorites.set(session, track.id, favorite);
    }),
  );
  const done = changing.filter((_, i) => results[i]?.status === 'fulfilled');
  const failed = changing.filter((_, i) => results[i]?.status !== 'fulfilled');
  if (failed.length) setLocal(new Set(failed.map((x) => x.id)), !favorite, false);
  broadcastLibraryChange();
  if (done.length) {
    void import('./mood').then((m) => {
      for (const track of done) m.noteMoodFavorite(track, favorite);
    });
  }
  if (options.quiet) return;
  if (!done.length) {
    toast(t('error.failed'), { tone: 'danger' });
    return;
  }
  const flipped = done.map((x) => ({ ...x, isFavorite: favorite }));
  toast(
    failed.length
      ? t('selection.favouritePartial', { count: done.length, failed: failed.length })
      : t(favorite ? 'selection.favourited' : 'selection.unfavourited', { count: done.length }),
    { undo: undoOnce([() => void setFavorites(flipped, !favorite, t, { quiet: true })]) },
  );
}

/** Take picked songs out of the queue by position; Undo puts the queue back as it was. */
export function removeFromQueue(indices: number[], t: TFunction): void {
  const order = removalOrder(indices);
  if (!order.length) return;
  const player = getPlayer();
  const before = player.snapshot.queue;
  for (const index of order) player.removeAt(index);
  toast(t('selection.removedFromQueue', { count: order.length }), {
    undo: undoOnce([() => player.restore(before, player.snapshot.position)]),
  });
}

/**
 * EXTENSION POINT: Download (F34 offline downloads, parked PR #68).
 *
 * Downloads are not on main yet. When #68 lands, it registers its bulk action here, for example
 * `bulkExtensions.push({ key: 'download', icon: 'arrowDown', label: (t) => t('downloads.download'),
 * run: (tracks, t) => downloadTracks(tracks, t) })`, and the selection bar shows it after the
 * built-in actions with no other change. `run` must toast with one Undo like the actions above.
 */
export interface BulkExtension {
  key: string;
  icon: IconName;
  label: (t: TFunction) => string;
  run: (tracks: Track[], t: TFunction) => void;
}

export const bulkExtensions: BulkExtension[] = [];
