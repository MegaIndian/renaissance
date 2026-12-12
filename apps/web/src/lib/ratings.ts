/**
 * Star ratings (F18, ADR 0031): the action behind every star control. The cached song changes at
 * once, so lists sorted by rating move with it; the server hears of it once the stars stop moving
 * (arrow keys step half a star a press, and each step is not a write of its own); then one toast
 * says what was kept and its Undo puts back the rating from before the first step. A failed write
 * puts that rating back and says so. Loaded with the screens that show stars, not with the shell.
 */
import type { CacheItem, Track } from '@renaissance/core';
import type { TFunction } from 'i18next';

import { broadcastLibraryChange, libraryStore, patchItems } from './library';
import { titleOf } from './names';
import { sessionStore } from './session';
import { toast } from './toast';

/** How long the stars must rest before the server is told. */
export const RATING_SETTLE_MS = 600;

interface Pending {
  /** The rating before the first step of this burst, for the undo and the rollback. */
  from: number | undefined;
  to: number | undefined;
  track: Track;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, Pending>();

/** Can this server keep a rating? No stars are shown when it cannot. */
export function canRate(): boolean {
  return !!sessionStore.get().adapter?.ratings;
}

/** The song's rating as the cache holds it now, else as the row was given. */
export function currentRating(track: Track): number | undefined {
  const cached = libraryStore.get().snapshot.tracks.find((x) => x.id === track.id);
  return cached ? cached.rating : track.rating;
}

function setLocal(id: string, stars: number | undefined, broadcast: boolean): void {
  patchItems(
    'track',
    (item: CacheItem) => {
      if (item.id !== id || (item as Track).rating === stars) return item;
      const { rating: _old, ...rest } = item as Track;
      return (stars === undefined ? rest : { ...rest, rating: stars }) as CacheItem;
    },
    { broadcast },
  );
}

/** Rate a song, or clear its rating with `null`. */
export function setRating(track: Track, stars: number | null, t: TFunction): void {
  const next = stars ?? undefined;
  const open = pending.get(track.id);
  const from = open ? open.from : currentRating(track);
  if (open) clearTimeout(open.timer);
  setLocal(track.id, next, false);
  const timer = setTimeout(() => void commit(track.id, t), RATING_SETTLE_MS);
  pending.set(track.id, { from, to: next, track, timer });
}

/** Write a burst at once (a dialog closing, a test). */
export async function flushRatings(t: TFunction): Promise<void> {
  const ids = [...pending.keys()];
  for (const id of ids) clearTimeout(pending.get(id)?.timer);
  await Promise.all(ids.map((id) => commit(id, t)));
}

async function commit(id: string, t: TFunction): Promise<void> {
  const burst = pending.get(id);
  if (!burst) return;
  pending.delete(id);
  const { from, to, track } = burst;
  if (from === to) return;
  const title = titleOf(track, t);
  try {
    const { adapter, session } = sessionStore.get();
    if (!adapter?.ratings || !session) throw new Error('no ratings');
    await adapter.ratings.set(session, id, to ?? null);
    broadcastLibraryChange();
    const message =
      to === undefined
        ? t('rating.cleared', { title })
        : t('rating.rated', { title, stars: t('rating.stars', { count: to }) });
    toast(message, {
      undo: () => {
        setRating({ ...track, ...(to === undefined ? {} : { rating: to }) }, from ?? null, t);
        void flushRatings(t);
      },
    });
  } catch {
    // A newer burst for this song owns the screen now; only an idle song is rolled back.
    if (!pending.has(id)) setLocal(id, from, true);
    toast(t('error.failed'), { tone: 'danger' });
  }
}
