import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { signInFake, tracks } from '../test/fakes';
import { i18n } from './i18n';
import { applyUserDataChanges, libraryStore } from './library';
import { overlayUserData } from './queries';
import { RATING_SETTLE_MS, canRate, currentRating, flushRatings, setRating } from './ratings';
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

  it('a burst that ends where it began writes nothing', async () => {
    const { calls } = signInFake();
    setRating(tracks[1]!, 2, t);
    setRating(tracks[1]!, null, t);
    await vi.advanceTimersByTimeAsync(RATING_SETTLE_MS);
    expect(calls.ratings).toEqual([]);
    expect(find('t2')?.rating).toBeUndefined();
  });

  it('rolls back and says so when the server refuses', async () => {
    signInFake({ fail: { ratings: true } });
    setRating(tracks[0]!, 1.5, t);
    expect(find('t1')?.rating).toBe(1.5);
    await flushRatings(t);
    expect(find('t1')?.rating).toBeUndefined();
    expect(toastStore.get()?.tone).toBe('danger');
  });

  it('knows whether the server keeps ratings, and reads the cache before the row', () => {
    const { adapter } = signInFake();
    expect(canRate()).toBe(true);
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
