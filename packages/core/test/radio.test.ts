import { describe, expect, it } from 'vitest';

import { addToEnd, emptyQueue, next, replace } from '../src/queue';
import {
  RADIO_BATCH,
  RADIO_WEIGHTS,
  artistRadioSource,
  localRadioCandidates,
  newRadio,
  noteRadioQueued,
  parseRadio,
  pickRadio,
  radioAlive,
  radioCaps,
  radioIsLow,
  radioOwnedKeys,
  scoreRadioTrack,
  songRadioSource,
} from '../src/radio';
import type { RadioState } from '../src/radio';
import { track } from './fixtures';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const ctx = { now: NOW, rank: 0, total: 1, jitter: 0 };

/** Twenty songs over five artists, in the order a server mix would list them. */
function mix(): ReturnType<typeof track>[] {
  const artists = ['Ravi', 'Asha', 'Kishore', 'Lata', 'Rafi'];
  return Array.from({ length: 20 }, (_, i) =>
    track(`m${String(i).padStart(2, '0')}`, {
      artistName: artists[i % 5] ?? '',
      genres: ['Filmi'],
    }),
  );
}

const ravi = artistRadioSource({ id: 'ar-ravi', name: 'Ravi', ids: ['ar-ravi', 'ar-ravi-2'] });

describe('radio scoring', () => {
  it('counts the server order, favourites, plays and recent plays up, the last hour well down', () => {
    const plain = track('a');
    expect(scoreRadioTrack(plain, ctx)).toBe(RADIO_WEIGHTS.closeness);
    expect(scoreRadioTrack(plain, { ...ctx, rank: 5, total: 10 })).toBe(
      RADIO_WEIGHTS.closeness / 2,
    );
    expect(scoreRadioTrack(track('b', { isFavorite: true }), ctx)).toBeGreaterThan(
      scoreRadioTrack(plain, ctx),
    );
    expect(scoreRadioTrack(track('c', { playCount: 15 }), ctx)).toBeCloseTo(
      RADIO_WEIGHTS.closeness + RADIO_WEIGHTS.plays,
    );
    expect(
      scoreRadioTrack(track('d', { playCount: 3, lastPlayed: ago(3 * DAY) }), ctx),
    ).toBeGreaterThan(scoreRadioTrack(track('e', { playCount: 3 }), ctx));
    // Heard twenty minutes ago: below a plain song at the same place, even as a favourite.
    expect(
      scoreRadioTrack(
        track('f', { isFavorite: true, playCount: 30, lastPlayed: ago(20 * MIN) }),
        ctx,
      ),
    ).toBeLessThan(scoreRadioTrack(plain, ctx));
    // Played long ago: no recent boost, no penalty.
    expect(scoreRadioTrack(track('g', { lastPlayed: ago(90 * DAY) }), ctx)).toBe(
      RADIO_WEIGHTS.closeness,
    );
    expect(scoreRadioTrack(plain, { ...ctx, jitter: 0.5 })).toBe(
      RADIO_WEIGHTS.closeness + RADIO_WEIGHTS.jitter / 2,
    );
  });

  it('is deterministic for one seed and round, and differs between seeds', () => {
    const state = newRadio(ravi, 42);
    const a = pickRadio(mix(), state, { now: NOW }).map((t) => t.id);
    const b = pickRadio(mix(), state, { now: NOW }).map((t) => t.id);
    expect(a).toEqual(b);
    expect(a).toEqual(['m00', 'm02', 'm01', 'm03', 'm05', 'm08', 'm07', 'm04', 'm06', 'm09']);
    const other = pickRadio(mix(), newRadio(ravi, 7), { now: NOW }).map((t) => t.id);
    expect(other).toHaveLength(RADIO_BATCH);
    expect(other).not.toEqual(a);
  });

  it('caps one artist per batch: the seed artist at 4 of 10, any other at 2', () => {
    expect(radioCaps(10)).toEqual({ source: 4, other: 2 });
    const onlyFew = [
      ...Array.from({ length: 8 }, (_, i) => track(`r${i}`, { artistName: 'Ravi' })),
      ...Array.from({ length: 8 }, (_, i) => track(`k${i}`, { artistName: 'Kishore' })),
      track('l0', { artistName: 'Lata' }),
    ];
    const picks = pickRadio(onlyFew, newRadio(ravi, 1), { now: NOW });
    const count = (name: string) => picks.filter((t) => t.artistName === name).length;
    expect(count('Ravi')).toBe(4);
    expect(count('Kishore')).toBe(2);
    expect(count('Lata')).toBe(1);
    expect(picks).toHaveLength(7);
  });

  it('never plays one artist twice in a row when another can go between, the seam included', () => {
    const list = [
      track('r1', { artistName: 'Ravi' }),
      track('r2', { artistName: 'Ravi' }),
      track('r3', { artistName: 'Ravi' }),
      track('k1', { artistName: 'Kishore' }),
      track('l1', { artistName: 'Lata' }),
    ];
    const picks = pickRadio(list, newRadio(ravi, 3), { now: NOW, after: 'ravi' });
    const artists = picks.map((t) => t.artistName);
    expect(artists[0]).not.toBe('Ravi');
    for (let i = 1; i < artists.length - 1; i++) expect(artists[i]).not.toBe(artists[i - 1]);
  });

  it('spreads a crowded artist so nobody plays twice in a row when an order avoids it', () => {
    // Scored A A A A B B C C D D: greedy alone would end on D D.
    const list = ['A', 'A', 'A', 'A', 'B', 'B', 'C', 'C', 'D', 'D'].map((name, i) =>
      track(`s${i}`, { artistName: name }),
    );
    const source = artistRadioSource({ id: 'ar-a', name: 'A' });
    const caps = { ...newRadio(source, 1), seed: 1 };
    const picks = pickRadio(list, caps, { now: NOW, count: 10 });
    expect(picks).toHaveLength(10);
    const artists = picks.map((t) => t.artistName);
    for (let i = 1; i < artists.length; i++) expect(artists[i]).not.toBe(artists[i - 1]);
  });

  it("counts a song radio's own song toward its artist's share", () => {
    const seed = track('r0', { artistName: 'Ravi' });
    const list = [
      ...Array.from({ length: 8 }, (_, i) => track(`r${i + 1}`, { artistName: 'Ravi' })),
      ...['Asha', 'Kishore', 'Lata', 'Rafi', 'Mukesh'].flatMap((name) => [
        track(`${name}1`, { artistName: name }),
        track(`${name}2`, { artistName: name }),
      ]),
    ];
    const picks = pickRadio(list, newRadio(songRadioSource(seed), 4), {
      now: NOW,
      count: RADIO_BATCH - 1,
      alongside: [seed],
    });
    expect(picks).toHaveLength(RADIO_BATCH - 1);
    expect([seed, ...picks].filter((t) => t.artistName === 'Ravi')).toHaveLength(4);
  });

  it('puts favourites ahead and a song from the last hour at the back', () => {
    const list = mix().map((t) =>
      t.id === 'm19'
        ? { ...t, isFavorite: true, playCount: 20 }
        : t.id === 'm00'
          ? { ...t, lastPlayed: ago(10 * MIN) }
          : t,
    );
    const picks = pickRadio(list, newRadio(ravi, 42), { now: NOW, count: 20 }).map((t) => t.id);
    expect(picks.indexOf('m19')).toBeLessThan(picks.indexOf('m01'));
    expect(picks.indexOf('m00')).toBeGreaterThanOrEqual(picks.length - 2);
  });
});

describe('radio refill and no repeats', () => {
  it('never queues a song the radio already queued, nor the seed song, nor what is excluded', () => {
    const seed = track('m05', { artistName: 'Ravi' });
    let state: RadioState = newRadio(songRadioSource(seed), 9);
    const first = pickRadio(mix(), state, { now: NOW, count: 5, exclude: ['m01'] });
    expect(first.map((t) => t.id)).not.toContain('m05');
    expect(first.map((t) => t.id)).not.toContain('m01');
    state = noteRadioQueued(
      state,
      first.map((t, i) => ({ key: i, id: t.id })),
    );
    expect(state.round).toBe(1);
    const second = pickRadio(mix(), state, { now: NOW, count: 5 });
    expect(second.length).toBeGreaterThan(0);
    for (const t of second) expect(first.map((x) => x.id)).not.toContain(t.id);
    // The same candidates until nothing is left: an empty batch, never a repeat.
    state = noteRadioQueued(
      state,
      second.map((t, i) => ({ key: 50 + i, id: t.id })),
    );
    const seen = new Set([...first, ...second].map((t) => t.id));
    for (let round = 0; round < 10; round++) {
      state = noteRadioQueued(
        state,
        pickRadio(mix(), state, { now: NOW, count: 5 }).map((t, i) => {
          expect(seen.has(t.id)).toBe(false);
          seen.add(t.id);
          return { key: 100 + round * 10 + i, id: t.id };
        }),
      );
    }
    expect(pickRadio(mix(), state, { now: NOW })).toEqual([]);
  });

  it('tops up when three songs or fewer are left after the one playing', () => {
    const songs = Array.from({ length: 6 }, (_, i) => track(`q${i}`));
    let queue = replace(emptyQueue, songs, 0);
    expect(radioIsLow(queue)).toBe(false);
    queue = next(queue);
    expect(radioIsLow(queue)).toBe(false);
    queue = next(queue);
    expect(radioIsLow(queue)).toBe(true);
    expect(radioIsLow(emptyQueue)).toBe(false);
  });

  it('knows its own positions and ends when the queue is replaced', () => {
    const songs = Array.from({ length: 4 }, (_, i) => track(`q${i}`));
    const queue = replace(emptyQueue, songs, 0);
    const state = noteRadioQueued(
      newRadio(ravi, 1),
      queue.keys.map((key, i) => ({ key, id: songs[i]!.id })),
    );
    expect(radioOwnedKeys(state, queue).size).toBe(4);
    expect(radioAlive(state, queue)).toBe(true);
    // The user's own song added after still leaves the radio alive.
    expect(radioAlive(state, addToEnd(queue, [track('mine')]))).toBe(true);
    // An album played instead: new keys, the radio is over.
    expect(radioAlive(state, replace(queue, [track('x'), track('y')], 0))).toBe(false);
    // A cleared queue restarts keys from 0: same keys, other songs, not the radio's.
    const reused = replace(emptyQueue, [track('z0'), track('z1')], 0);
    expect(radioOwnedKeys(state, reused).size).toBe(0);
    expect(radioAlive(state, emptyQueue)).toBe(false);
  });
});

describe('radio sources and storage', () => {
  it('builds artist and song sources with every id and the artist key', () => {
    expect(ravi).toEqual({
      kind: 'artist',
      id: 'ar-ravi',
      name: 'Ravi',
      ids: ['ar-ravi', 'ar-ravi-2'],
      artist: 'ravi',
    });
    expect(songRadioSource(track('s1', { title: 'Song', artistName: 'Asha & Kishore' }))).toEqual({
      kind: 'song',
      id: 's1',
      name: 'Song',
      ids: ['s1'],
      artist: 'asha',
    });
  });

  it('falls back to the library: the seed artist first, then songs sharing genres, in a fixed order', () => {
    const library = [
      track('z9', { artistName: 'Other', genres: ['Rock'] }),
      track('b2', { artistName: 'Kishore', genres: ['Filmi', 'Classic'] }),
      track('b1', { artistName: 'Asha', genres: ['Filmi'] }),
      track('a2', { artistName: 'Ravi', genres: ['Filmi', 'Classic'], artistIds: ['ar-ravi-2'] }),
      track('a1', { artistName: 'Ravi', genres: ['Filmi'] }),
    ];
    expect(localRadioCandidates(ravi, library).map((t) => t.id)).toEqual(['a1', 'a2', 'b2', 'b1']);
    const song = songRadioSource(library[2]!);
    expect(localRadioCandidates(song, library).map((t) => t.id)).toEqual(['b1', 'a1', 'a2', 'b2']);
  });

  it('reads back what it stored and refuses anything malformed', () => {
    const state = noteRadioQueued(newRadio(ravi, 5), [{ key: 1, id: 'm1' }]);
    expect(parseRadio(JSON.parse(JSON.stringify(state)))).toEqual(state);
    expect(parseRadio({ ...state, source: { kind: 'genre' } })).toBeNull();
    expect(parseRadio(null)).toBeNull();
    // A store bigger than any radio writes is refused, not trusted.
    expect(
      parseRadio({ ...state, used: Array.from({ length: 2001 }, (_, i) => `u${i}`) }),
    ).toBeNull();
    expect(
      parseRadio({ ...state, source: { ...state.source, name: 'x'.repeat(1001) } }),
    ).toBeNull();
  });
});
