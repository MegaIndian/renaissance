import { describe, expect, it } from 'vitest';

import {
  DECK_SKIPS_MAX,
  addDeckSkip,
  deckSongs,
  listenWeight,
  listeningSeedScores,
  pruneDeckSkips,
} from '../src/discover-deck';
import type { DeckSkip } from '../src/discover-deck';
import { songKey } from '../src/hub';
import type { ListenEvent } from '../src/listening-log';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const DAY = 24 * 60 * 60_000;

let n = 0;
function listen(over: Partial<ListenEvent> & { daysAgo?: number } = {}): ListenEvent {
  const { daysAgo = 0, ...rest } = over;
  const at = new Date(NOW - daysAgo * DAY).toISOString();
  n += 1;
  return {
    id: `e${n}`,
    serverId: 's',
    userId: 'u',
    trackId: 't1',
    artistIds: ['a1'],
    title: 'Calling My Phone',
    artistName: 'Lil Tjay feat. 6LACK',
    trackDuration: 200,
    at,
    endedAt: at,
    listened: 200,
    position: 200,
    completed: true,
    skipped: false,
    endReason: 'ended',
    source: { kind: 'library' },
    device: 'Chrome',
    ...rest,
  } as ListenEvent;
}

describe('listeningSeedScores (F88 seeds from the log)', () => {
  it('weighs recent full plays most, a part play less, and a skip against', () => {
    expect(listenWeight(listen(), NOW)).toBe(4);
    expect(listenWeight(listen({ daysAgo: 30 }), NOW)).toBeCloseTo(2);
    expect(listenWeight(listen({ completed: false }), NOW)).toBe(1);
    expect(listenWeight(listen({ skipped: true, completed: false }), NOW)).toBe(-3);
  });

  it('sums songs and primary artists, leaving out plays older than 180 days', () => {
    const { songs, artists } = listeningSeedScores(
      [
        listen(),
        listen({ daysAgo: 30 }),
        listen({ trackId: 't2', title: 'Drowning', artistName: 'A Boogie Wit da Hoodie' }),
        listen({
          trackId: 't2',
          title: 'Drowning',
          artistName: 'A Boogie Wit da Hoodie',
          skipped: true,
          completed: false,
        }),
        listen({ trackId: 't3', title: 'Old', artistName: 'Lil Tjay', daysAgo: 200 }),
      ],
      NOW,
    );
    expect(songs.get(songKey('Calling My Phone', 'Lil Tjay'))).toMatchObject({
      title: 'Calling My Phone',
      artist: 'Lil Tjay feat. 6LACK',
    });
    expect(songs.get(songKey('Calling My Phone', 'Lil Tjay'))!.score).toBeCloseTo(6);
    expect(songs.get(songKey('Drowning', 'A Boogie Wit da Hoodie'))!.score).toBe(1);
    expect(songs.has(songKey('Old', 'Lil Tjay'))).toBe(false);
    expect(artists.get('lil tjay')).toBeCloseTo(6);
    expect(artists.get('a boogie wit da hoodie')).toBe(1);
  });

  it('is empty for an empty log', () => {
    const { songs, artists } = listeningSeedScores([], NOW);
    expect(songs.size).toBe(0);
    expect(artists.size).toBe(0);
  });
});

describe('the swipe deck (F88)', () => {
  const song = (id: string, artist: string, preview = true) => ({
    id,
    title: id,
    artist,
    ...(preview ? { preview: `https://cdn.test/${id}.mp3` } : {}),
  });

  it('keeps the page order, samples only, each song once', () => {
    const cards = deckSongs(
      [song('1', 'A'), song('2', 'B', false), song('1', 'A'), song('3', 'C')],
      [],
      NOW,
    );
    expect(cards.map((c) => c.id)).toEqual(['1', '3']);
  });

  it('leaves out songs skipped this month and sends an artist skipped twice to the back', () => {
    const skips: DeckSkip[] = [
      { id: '1', artist: 'A', at: NOW - DAY },
      { id: 'x', artist: 'B feat. Z', at: NOW - 2 * DAY },
      { id: 'y', artist: 'B', at: NOW - 3 * DAY },
      { id: '4', artist: 'D', at: NOW - 40 * DAY },
    ];
    const cards = deckSongs(
      [song('1', 'A'), song('2', 'B'), song('3', 'C'), song('4', 'D'), song('5', 'B & Q')],
      skips,
      NOW,
    );
    expect(cards.map((c) => c.id)).toEqual(['3', '4', '2', '5']);
  });

  it('adds a skip once, drops the month-old, and keeps the newest few hundred', () => {
    let skips = addDeckSkip([{ id: 'old', artist: 'A', at: NOW - 31 * DAY }], song('1', 'A'), NOW);
    skips = addDeckSkip(skips, song('1', 'A'), NOW + 1);
    expect(skips).toEqual([{ id: '1', artist: 'A', at: NOW + 1 }]);
    const many = Array.from({ length: DECK_SKIPS_MAX + 10 }, (_, i) => ({
      id: `s${i}`,
      artist: 'A',
      at: NOW - i,
    }));
    const kept = pruneDeckSkips(many, NOW);
    expect(kept).toHaveLength(DECK_SKIPS_MAX);
    expect(kept.at(-1)!.id).toBe('s0');
  });
});
