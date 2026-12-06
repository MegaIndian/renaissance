import type { Track } from '@renaissance/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { signInFake, track } from '../test/fakes';
import { libraryStore } from './library';
import {
  MOOD_AHEAD,
  moodFromSong,
  moodStore,
  moodTagsStore,
  moodSummary,
  noteMoodFavorite,
  playMood,
  resetMood,
  resetMoodForTests,
  setKeepGoing,
  setMoodChipsNow,
  startMood,
} from './mood';

const rap = Array.from({ length: 8 }, (_, i) =>
  track(`rap${i}`, { artistName: `Rapper ${i % 4}`, genres: ['Hip-Hop'], year: 2016 }),
);
const pop = Array.from({ length: 8 }, (_, i) =>
  track(`pop${i}`, { artistName: `Singer ${i % 4}`, genres: ['Pop'], year: 2011 }),
);
const library: Track[] = [...rap, ...pop];

let clock = 1_000_000_000_000;

function setup() {
  const fake = signInFake();
  libraryStore.set((s) => ({ ...s, snapshot: { ...s.snapshot, tracks: library } }));
  resetMoodForTests(() => clock);
  localStorage.clear();
  startMood();
  return fake;
}

const upcoming = (player: ReturnType<typeof setup>['player']) => {
  const { queue } = player.snapshot;
  return queue.items.slice(queue.index + 1).map((t) => t.id);
};

describe('session mood', () => {
  beforeEach(() => {
    clock = 1_000_000_000_000;
  });
  afterEach(() => resetMoodForTests());

  it('More like this turns the mood on and queues library songs like it next', () => {
    const { player } = setup();
    player.playTracks([pop[0]!, pop[1]!], 0);
    moodFromSong(rap[0]!);
    expect(moodStore.get().keepGoing).toBe(true);
    const next = upcoming(player);
    // five mood songs first, the user's own pop song after them
    expect(next.slice(0, MOOD_AHEAD).every((id) => id.startsWith('rap'))).toBe(true);
    expect(next.at(-1)).toBe('pop1');
    expect(moodSummary().genres).toEqual(['Hip-Hop']);
  });

  it('an early skip counts against the song and swaps the waiting mood songs', async () => {
    const { player, audio } = setup();
    player.playTracks([pop[0]!], 0);
    await player.play();
    noteMoodFavorite(rap[0]!, true);
    noteMoodFavorite(pop[2]!, true);
    setKeepGoing(true);
    expect(upcoming(player)).toHaveLength(MOOD_AHEAD);
    // played five seconds of pop, then Next
    audio.emit({ type: 'time', position: 5, duration: 200 });
    player.next();
    const s = moodStore.get().session;
    expect(s.signals.at(-1)).toMatchObject({ trackId: 'pop0', kind: 'skip' });
    // pop was pushed away: the songs queued after the skip lean to rap
    const after = upcoming(player);
    expect(after.filter((id) => id.startsWith('rap')).length).toBeGreaterThan(
      after.filter((id) => id.startsWith('pop')).length,
    );
    expect(moodSummary().avoiding).toContain('Singer 0');
  });

  it('a song played through counts for the mood', async () => {
    const { player, audio } = setup();
    player.playTracks([rap[0]!, rap[1]!], 0);
    await player.play();
    audio.emit({ type: 'time', position: 195, duration: 200 });
    player.next();
    expect(moodStore.get().session.signals.map((x) => x.kind)).toEqual(['complete']);
  });

  it('hearts count only while music is on, and leave the user’s queue alone when the mood is off', () => {
    const { player } = setup();
    noteMoodFavorite(rap[0]!, true);
    expect(moodStore.get().session.signals).toEqual([]);
    player.playTracks([pop[0]!, pop[1]!], 0);
    noteMoodFavorite(rap[0]!, true);
    expect(moodStore.get().session.signals.map((x) => x.kind)).toEqual(['like']);
    expect(upcoming(player)).toEqual(['pop1']);
  });

  it('turning it off takes out only the mood songs; Start over forgets everything', () => {
    const { player } = setup();
    player.playTracks([pop[0]!, pop[1]!], 0);
    moodFromSong(rap[0]!);
    setKeepGoing(false);
    expect(upcoming(player)).toEqual(['pop1']);
    resetMood();
    expect(moodStore.get().session.signals).toEqual([]);
    expect(moodStore.get().keepGoing).toBe(false);
  });

  it('Play this mood starts from the library when nothing is queued', () => {
    const { player } = setup();
    expect(playMood()).toBe(false);
    setMoodChipsNow({ genres: ['Pop'], decades: [] });
    expect(playMood()).toBe(true);
    expect(player.snapshot.queue.items.every((t) => t.id.startsWith('pop'))).toBe(true);
    expect(moodStore.get().autoKeys).toHaveLength(player.snapshot.queue.items.length - 1);
  });

  it('a session idle for 45 minutes starts over on the next event', () => {
    const { player } = setup();
    player.playTracks([pop[0]!], 0);
    noteMoodFavorite(rap[0]!, true);
    clock += 46 * 60_000;
    noteMoodFavorite(rap[1]!, true);
    expect(moodStore.get().session.signals.map((x) => x.trackId)).toEqual(['rap1']);
  });

  it('with the hub’s tags, a mood chip plays the songs tagged with it', () => {
    const { player } = setup();
    moodTagsStore.set({
      tags: {
        pop1: { moods: ['sad'], energy: 0.2 },
        rap5: { moods: ['sad'], energy: 0.3 },
        pop2: { moods: ['happy'], energy: 0.8 },
      },
      done: 3,
      total: 3,
    });
    setMoodChipsNow({ genres: [], decades: [], moods: ['sad'] });
    expect(playMood()).toBe(true);
    expect(player.snapshot.queue.items.map((t) => t.id).sort()).toEqual(['pop1', 'rap5']);
    moodTagsStore.set({ tags: {}, done: 0, total: 0 });
  });

  it('a skip with your own songs queued after the mood songs keeps your songs', async () => {
    const { player, audio } = setup();
    player.playTracks([pop[0]!, pop[5]!, pop[6]!], 0);
    await player.play();
    noteMoodFavorite(rap[0]!, true);
    setKeepGoing(true);
    expect(
      upcoming(player)
        .slice(0, MOOD_AHEAD)
        .every((id) => id.startsWith('rap')),
    ).toBe(true);
    audio.emit({ type: 'time', position: 3, duration: 200 });
    player.next(); // skips pop0; the first mood song plays, the rest are swapped
    const after = upcoming(player);
    expect(after).toContain('pop5');
    expect(after).toContain('pop6');
    expect(after.filter((id) => !id.startsWith('pop'))).toHaveLength(MOOD_AHEAD);
    // every mood song still known as the mood's own, none counted twice
    const { queue } = player.snapshot;
    const auto = new Set(moodStore.get().autoKeys);
    expect(queue.keys.slice(queue.index + 1).filter((k) => auto.has(k))).toHaveLength(MOOD_AHEAD);
  });

  it('Play this mood with the switch already on queues one batch, not two', () => {
    const { player } = setup();
    setMoodChipsNow({ genres: ['Hip-Hop'], decades: [] });
    setKeepGoing(true);
    expect(playMood()).toBe(true);
    expect(player.snapshot.queue.items).toHaveLength(MOOD_AHEAD + 1);
  });

  it('mood chips alone give Discover seeds from the library', async () => {
    setup();
    const { moodDiscoverSeeds } = await import('./mood');
    expect(moodDiscoverSeeds()).toEqual([]);
    setMoodChipsNow({ genres: ['Pop'], decades: [] });
    const seeds = moodDiscoverSeeds();
    expect(seeds.length).toBeGreaterThanOrEqual(3);
    expect(seeds.every((t) => t.genres.includes('Pop'))).toBe(true);
    expect(new Set(seeds.map((t) => t.artistName)).size).toBe(seeds.length);
  });

  it('a reload with the switch on keeps the mood songs as its own and adds no second batch', () => {
    const { player } = setup();
    player.playTracks([pop[0]!, pop[5]!], 0);
    moodFromSong(rap[0]!);
    const queue = player.snapshot.queue;
    const before = upcoming(player);
    expect(before).toHaveLength(MOOD_AHEAD + 1);
    // the page reloads: a new player restores the saved queue, the mood reads its saved state
    const fresh = signInFake().player;
    libraryStore.set((st) => ({ ...st, snapshot: { ...st.snapshot, tracks: library } }));
    resetMoodForTests(() => clock); // keeps localStorage, like a reload
    startMood();
    fresh.restore(queue, 0);
    expect(upcoming(fresh)).toEqual(before);
    expect(moodStore.get().keepGoing).toBe(true);
    // and the user's own song is still left alone when the mood is switched off
    setKeepGoing(false);
    expect(upcoming(fresh)).toEqual(['pop5']);
  });
});
