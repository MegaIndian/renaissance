/**
 * Bulk actions on picked songs (F16). Each says what it did in one toast with one Undo for the
 * whole batch (DESIGN.md rule 10). Play next, Add to queue and Add to playlist reuse the single-song
 * actions, which already take a list; this module holds what they do not cover.
 */
import {
  favoriteChanges,
  reinsertionTargets,
  removalOrder,
  settleInPool,
  undoOnce,
} from '@renaissance/core/selection';
import type { CacheItem, Track } from '@renaissance/core';
import type { IconName } from '@renaissance/design';
import type { TFunction } from 'i18next';

import { playNow } from './actions';
import { broadcastLibraryChange, patchItems } from './library';
import { getPlayer } from './player';
import { sessionStore } from './session';
import { toast } from './toast';

/**
 * Play the picked songs in list order. Undo puts the queue back as it was: empty stops the music,
 * otherwise the old song comes back where it was, playing if it was playing.
 */
export function playSelection(tracks: Track[], t: TFunction): void {
  if (!tracks.length) return;
  const player = getPlayer();
  const { queue: before, position, status } = player.snapshot;
  const wasPlaying = status === 'playing' || status === 'loading';
  playNow(tracks, 0);
  toast(t('queue.startedPlayingCount', { count: tracks.length }), {
    undo: undoOnce([
      () => {
        if (before.index < 0) {
          player.clear();
          return;
        }
        player.restore(before, position);
        if (wasPlaying) void player.play();
      },
    ]),
  });
}

/** Server calls a bulk favourite keeps in flight at once, so Select all on a big library is gentle. */
const FAVOURITE_CALLS_AT_ONCE = 6;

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
  const results = await settleInPool(changing, FAVOURITE_CALLS_AT_ONCE, (track) => {
    if (!adapter || !session) return Promise.reject(new Error('signed out'));
    return adapter.favorites.set(session, track.id, favorite);
  });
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
      ? t('selection.favouritePartial', { count: failed.length })
      : t(favorite ? 'selection.favourited' : 'selection.unfavourited', { count: done.length }),
    { undo: undoOnce([() => void setFavorites(flipped, !favorite, t, { quiet: true })]) },
  );
}

/**
 * Take songs out of the queue by position. Returns the Undo: it puts them back at their old places
 * in the queue as it is by then, so the song playing keeps playing.
 */
export function removeQueueItems(indices: readonly number[]): () => void {
  const player = getPlayer();
  const order = removalOrder(indices);
  const items = player.snapshot.queue.items;
  const removed = [...order]
    .reverse()
    .flatMap((index) => (items[index] ? [{ index, track: items[index] }] : []));
  for (const index of order) player.removeAt(index);
  return undoOnce([
    () => {
      const targets = reinsertionTargets(
        removed.map((r) => r.index),
        player.snapshot.queue.index,
      );
      removed.forEach(({ track }, i) => {
        player.addToEnd([track]);
        const end = player.snapshot.queue.items.length - 1;
        player.move(end, Math.min(targets[i] ?? end, end));
      });
    },
  ]);
}

/** Bulk Remove from queue, with one Undo for all of them. */
export function removeFromQueue(indices: number[], t: TFunction): void {
  const count = removalOrder(indices).length;
  if (!count) return;
  const undo = removeQueueItems(indices);
  toast(t('selection.removedFromQueue', { count }), { undo });
}

/**
 * EXTENSION POINT: Download (F34 offline downloads, parked PR #68). Downloads are not on main. A
 * bulk action registered in `bulkExtensions` shows in the selection bar after the built-in actions
 * and gets the picked songs in list order; like the actions above, it toasts with one Undo.
 */
export interface BulkExtension {
  key: string;
  icon: IconName;
  label: (t: TFunction) => string;
  run: (tracks: Track[], t: TFunction) => void;
}

export const bulkExtensions: BulkExtension[] = [];
