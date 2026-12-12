/**
 * Star ratings (F18, ADR 0031): the action behind every star control. The screen changes at once,
 * so lists sorted by rating move with it; the server hears of it once the stars stop moving (arrow
 * keys step half a star a press, and each step is not a write of its own); then one toast says what
 * was kept and its Undo puts back the rating from before the first step. Writes for one song go out
 * one after another, so the server ends on the last one. The disk cache keeps a rating only once the
 * server has it, so a reload in between shows the server's rating, not one it never got. A failed
 * write puts the earlier rating back and says so. Loaded with the screens that show stars.
 */
import { createStore } from '@renaissance/core';
import type { CacheItem, Track } from '@renaissance/core';
import type { TFunction } from 'i18next';

import {
  broadcastLibraryChange,
  holdRatings,
  libraryStore,
  patchItems,
  persistItems,
} from './library';
import { titleOf } from './names';
import { sessionStore } from './session';
import { toast } from './toast';
import { useStoreSlice } from './useStore';

/** How long the stars must rest before the server is told. */
export const RATING_SETTLE_MS = 600;

interface Pending {
  /** The rating the server holds as far as this tab knows, for the undo and the rollback. */
  from: number | undefined;
  to: number | undefined;
  track: Track;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, Pending>();
/** The translator the last rating came with, for a write the page's hiding sends. */
let lastT: TFunction | null = null;
/** The write in flight per song; the next one waits for it. */
const inflight = new Map<string, Promise<void>>();

/**
 * Ratings this tab set that the cache cannot show: a song the cache does not hold (an album the
 * delta has not brought yet), or any song while its write is waiting. `null` is a cleared rating.
 */
export const ratingOverlay = createStore<Readonly<Record<string, number | null>>>({});

function setOverlay(id: string, stars: number | null | undefined): void {
  const next = { ...ratingOverlay.get() };
  if (stars === undefined) delete next[id];
  else next[id] = stars;
  ratingOverlay.set(next);
}

const isCached = (id: string): boolean =>
  libraryStore.get().snapshot.tracks.some((x) => x.id === id);

// A push about a song whose rating is still on its way keeps this tab's rating (library.ts).
holdRatings((id) => pending.has(id) || inflight.has(id));

/** Stars are shown when the server keeps ratings and the cache has read them (ADR 0031). */
export function canRate(): boolean {
  return !!sessionStore.get().adapter?.ratings && libraryStore.get().snapshot.ratingsSynced;
}

/** `canRate` as a hook: the stars appear once the first sync with ratings finishes. */
export function useCanRate(): boolean {
  const server = useStoreSlice(sessionStore, (s) => !!s.adapter?.ratings);
  const synced = useStoreSlice(libraryStore, (s) => s.snapshot.ratingsSynced);
  return server && synced;
}

/** The song's rating as this tab shows it: what it set, else the cache's, else the row's own. */
export function currentRating(track: Track): number | undefined {
  const overlay = ratingOverlay.get();
  if (track.id in overlay) return overlay[track.id] ?? undefined;
  const cached = libraryStore.get().snapshot.tracks.find((x) => x.id === track.id);
  return cached ? cached.rating : track.rating;
}

/** `currentRating` as a hook, for the star control. */
export function useRating(track: Track): number | undefined {
  const overlay = useStoreSlice(ratingOverlay, (o) => o[track.id]);
  const cached = useStoreSlice(libraryStore, (s) =>
    s.snapshot.tracks.find((x) => x.id === track.id),
  );
  if (overlay !== undefined) return overlay ?? undefined;
  return cached ? cached.rating : track.rating;
}

function setLocal(id: string, stars: number | undefined, persist: boolean): void {
  patchItems(
    'track',
    (item: CacheItem) => {
      if (item.id !== id || (item as Track).rating === stars) return item;
      const { rating: _old, ...rest } = item as Track;
      return (stars === undefined ? rest : { ...rest, rating: stars }) as CacheItem;
    },
    { broadcast: false, persist },
  );
}

/** Rate a song, or clear its rating with `null`. */
export function setRating(track: Track, stars: number | null, t: TFunction): void {
  lastT = t;
  const open = pending.get(track.id);
  const from = open ? open.from : currentRating(track);
  if (open) clearTimeout(open.timer);
  setLocal(track.id, stars ?? undefined, false);
  setOverlay(track.id, stars);
  const timer = setTimeout(() => void commit(track.id, t), RATING_SETTLE_MS);
  pending.set(track.id, { from, to: stars ?? undefined, track, timer });
}

/** Write every waiting rating now (a dialog closing, the page going away, a test). */
export async function flushRatings(t: TFunction): Promise<void> {
  const ids = [...pending.keys()];
  for (const id of ids) clearTimeout(pending.get(id)?.timer);
  await Promise.all(ids.map((id) => commit(id, t)));
}

/** Once a song's write is done and nothing newer waits, the cache alone shows it. */
function settle(id: string, stars: number | undefined): void {
  if (pending.has(id)) return;
  setOverlay(id, isCached(id) ? undefined : (stars ?? null));
}

async function commit(id: string, t: TFunction): Promise<void> {
  const burst = pending.get(id);
  if (!burst) return;
  pending.delete(id);
  const { from, to, track } = burst;
  if (from === to) {
    settle(id, to);
    return;
  }
  const title = titleOf(track, t);
  const before = inflight.get(id) ?? Promise.resolve();
  const write = before
    .catch(() => undefined)
    .then(async () => {
      const { adapter, session } = sessionStore.get();
      if (!adapter?.ratings || !session) throw new Error('no ratings');
      await adapter.ratings.set(session, id, to ?? null);
    });
  inflight.set(id, write);
  try {
    await write;
    if (!pending.has(id)) {
      setLocal(id, to, true);
      persistItems('track', [id]);
    }
    if (inflight.get(id) === write) inflight.delete(id);
    settle(id, to);
    broadcastLibraryChange();
    const message =
      to === undefined
        ? t('rating.cleared', { title })
        : t('rating.rated', { title, stars: t('rating.stars', { count: to }) });
    toast(message, {
      undo: () => {
        setRating(track, from ?? null, t);
        void flushRatings(t);
      },
    });
  } catch {
    if (inflight.get(id) === write) inflight.delete(id);
    const newer = pending.get(id);
    // The server still holds `from`: a newer burst undoes to it, and an idle song goes back to it.
    if (newer) newer.from = from;
    else {
      setLocal(id, from, false);
      settle(id, from);
    }
    toast(t('error.failed'), { tone: 'danger' });
  }
}

// A rating still waiting when the tab is hidden or closed is written then (best effort; the disk
// cache never holds it unwritten, so a lost write shows the server's rating after a reload).
if (typeof window !== 'undefined') {
  const flush = (): void => {
    if (lastT) void flushRatings(lastT);
  };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
}
