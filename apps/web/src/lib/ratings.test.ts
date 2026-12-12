import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { signInFake, tracks } from '../test/fakes';
import { i18n } from './i18n';
import { applyUserDataChanges, libraryStore } from './library';
import { overlayUserData } from './queries';
import {
  RATING_SETTLE_MS,
  canRate,
  currentRating,
  flushRatings,
  ratingOverlay,
  setRating,
} from './ratings';
import { sessionStore } from './session';
import { toastStore } from './toast';

const t = i18n.t.bind(i18n);
const find = (id: string) => libraryStore.get().snapshot.tracks.find((x) => x.id === id);

describe('star ratings (F18)', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await i18n.changeLanguage('en');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('changes the cache at once, writes once when the stars rest, and the Undo puts the old rating back', async () => {
    const { calls } = signInFake();
    const song = tracks[0]!;
    setRating(song, 3, t);
    setRating(song, 3.5, t);
    setRating(song, 4, t);
    expect(find('t1')?.rating).toBe(4);
    expect(calls.ratings).toEqual([]);
    await vi.advanceTimersByTimeAsync(RATING_SETTLE_MS);
    expect(calls.ratings).toEqual([{ id: 't1', stars: 4 }]);
    const toast = toastStore.get();
    expect(toast?.message).toBe('Rated Sneaky Snitch 4 stars');
    toast?.undo?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(find('t1')?.rating).toBeUndefined();
    expect(calls.ratings).toEqual([
      { id: 't1', stars: 4 },
      { id: 't1', stars: null },
    ]);
    expect(toastStore.get()?.message).toBe('Cleared the rating of Sneaky Snitch');
    toastStore.get()?.undo?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(find('t1')?.rating).toBe(4);
  });

  it('a rating still waiting when the page goes away is written then', async () => {
    const { calls } = signInFake();
    setRating(tracks[2]!, 5, t);
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.ratings).toEqual([{ id: 't3', stars: 5 }]);
  });

  it('a burst that ends where it began writes nothing', async () => {
    const { calls } = signInFake();
    setRating(tracks[1]!, 2, t);
    setRating(tracks[1]!, null, t);
    await vi.advanceTimersByTimeAsync(RATING_SETTLE_MS);
    expect(calls.ratings).toEqual([]);
    expect(find('t2')?.rating).toBeUndefined();
  });

  it('rolls back and says so when the server refuses', async () => {
    const { calls } = signInFake({ fail: { ratings: true } });
    setRating(tracks[0]!, 1.5, t);
    expect(find('t1')?.rating).toBe(1.5);
    await flushRatings(t);
    expect(find('t1')?.rating).toBeUndefined();
    expect(currentRating(tracks[0]!)).toBeUndefined();
    expect(calls.ratings).toEqual([{ id: 't1', stars: 1.5 }]);
    expect(toastStore.get()?.tone).toBe('danger');
  });

  it('a song the cache does not hold shows and steps from the rating set here', async () => {
    const { calls } = signInFake();
    const stranger = { ...tracks[0]!, id: 'new-1' };
    setRating(stranger, 2, t);
    expect(currentRating(stranger)).toBe(2);
    setRating(stranger, 2.5, t);
    await flushRatings(t);
    expect(calls.ratings).toEqual([{ id: 'new-1', stars: 2.5 }]);
    // Written, and still shown: the cache has no row to show it.
    expect(currentRating(stranger)).toBe(2.5);
    expect(ratingOverlay.get()['new-1']).toBe(2.5);
    ratingOverlay.set({});
  });

  it('a push about a song with a rating on its way does not put the old one back', async () => {
    signInFake();
    setRating(tracks[0]!, 3.5, t);
    await applyUserDataChanges([{ itemId: 't1', rating: 3, playCount: 7 }]);
    expect(find('t1')?.rating).toBe(3.5);
    expect(find('t1')?.playCount).toBe(7);
    await flushRatings(t);
    expect(find('t1')?.rating).toBe(3.5);
    // Nothing on its way: the push wins again.
    await applyUserDataChanges([{ itemId: 't1', rating: 1 }]);
    expect(find('t1')?.rating).toBe(1);
  });

  it("one song's writes go out one after another, and a failed first one leaves the Undo pointing at the server's rating", async () => {
    let release: (() => void) | undefined;
    const { calls } = signInFake({
      ratingsGate: (stars) =>
        stars === 4 ? new Promise<void>((r) => (release = r)) : Promise.resolve(),
    });
    setRating(tracks[0]!, 4, t);
    const first = flushRatings(t);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.ratings).toEqual([{ id: 't1', stars: 4 }]);
    setRating(tracks[0]!, null, t);
    const second = flushRatings(t);
    await vi.advanceTimersByTimeAsync(0);
    // The clear waits for the 4 to land.
    expect(calls.ratings).toHaveLength(1);
    release?.();
    await Promise.all([first, second]);
    expect(calls.ratings).toEqual([
      { id: 't1', stars: 4 },
      { id: 't1', stars: null },
    ]);
    expect(find('t1')?.rating).toBeUndefined();

    signInFake({ fail: { ratings: true } });
    setRating(tracks[0]!, 2, t);
    const failing = flushRatings(t);
    setRating(tracks[0]!, 3, t);
    await failing;
    expect(find('t1')?.rating).toBe(3);
    await flushRatings(t);
    // Both refused: the song is back to unrated, the server's rating all along.
    expect(find('t1')?.rating).toBeUndefined();
  });

  it('knows whether the server keeps ratings and the cache has read them, and reads the cache before the row', () => {
    const { adapter } = signInFake();
    expect(canRate()).toBe(true);
    libraryStore.set((s) => ({ ...s, snapshot: { ...s.snapshot, ratingsSynced: false } }));
    expect(canRate()).toBe(false);
    libraryStore.set((s) => ({ ...s, snapshot: { ...s.snapshot, ratingsSynced: true } }));
    expect(currentRating({ ...tracks[0]!, rating: 2 })).toBeUndefined();
    expect(currentRating({ ...tracks[0]!, id: 'not-cached', rating: 2 })).toBe(2);
    sessionStore.set({
      ...sessionStore.get(),
      adapter: { ...adapter, ratings: undefined } as never,
    });
    expect(canRate()).toBe(false);
  });

  it("another device's rating arrives through the push, and a cleared one clears", async () => {
    signInFake();
    await applyUserDataChanges([{ itemId: 't1', rating: 4.5 }]);
    expect(find('t1')?.rating).toBe(4.5);
    // An album named in the same push takes no rating.
    await applyUserDataChanges([{ itemId: 'al1', rating: 3 }]);
    expect(libraryStore.get().snapshot.albums.find((a) => a.id === 'al1')).not.toHaveProperty(
      'rating',
    );
    await applyUserDataChanges([{ itemId: 't1', rating: null }]);
    expect(find('t1')).not.toHaveProperty('rating');
    // A push that does not mention the rating leaves it.
    await applyUserDataChanges([{ itemId: 't1', rating: 2 }]);
    await applyUserDataChanges([{ itemId: 't1', playCount: 9 }]);
    expect(find('t1')?.rating).toBe(2);
  });

  it("the album page's server rows take the cache's rating", () => {
    const server = { ...tracks[0]!, rating: 1 };
    expect(overlayUserData(server, { ...tracks[0]!, rating: 4 }).rating).toBe(4);
    expect(overlayUserData(server, tracks[0]!)).not.toHaveProperty('rating');
  });
});
