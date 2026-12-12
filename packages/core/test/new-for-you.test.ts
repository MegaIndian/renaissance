import { describe, expect, it } from 'vitest';

import type { DiscoverPick } from '../src/hub';
import { catalogs, createI18n } from '../src/i18n';
import type { ListenEvent } from '../src/listening-log';
import type { Track } from '../src/models';
import {
  NEW_FOR_YOU_CATALOGUE,
  NEW_FOR_YOU_LIBRARY,
  buildNewForYou,
  nameNewForYou,
  newForYouSignature,
  restoreNewForYou,
  storeNewForYou,
  weekOf,
  wordsForNewForYou,
} from '../src/new-for-you';
import { track } from './fixtures';

const NOW = new Date(2026, 11, 12, 12);

let n = 0;
function listen(trackId: string): ListenEvent {
  n += 1;
  const at = new Date(NOW.getTime() - n * 60_000).toISOString();
  return {
    id: `e${n}`,
    serverId: 's1',
    userId: 'u1',
    trackId,
    artistIds: ['a1'],
    title: trackId,
    artistName: 'Artist',
    trackDuration: 180,
    at,
    endedAt: at,
    listened: 180,
    position: 180,
    completed: true,
    skipped: false,
    endReason: 'ended',
    source: { kind: 'library' },
    device: 'Test',
  };
}

function pick(i: number, preview = true): DiscoverPick {
  return {
    song: {
      id: `dz:track:${i}`,
      title: `Song ${i}`,
      artist: `Someone ${i}`,
      ...(preview ? { preview: `https://cdn.example/${i}.mp3` } : {}),
    },
    because: ['Played 1'],
  };
}

/** Hindi songs the user plays, Hindi and rock songs never played, a played favourite. */
function library() {
  const tracks: Track[] = [];
  const events: ListenEvent[] = [];
  for (let i = 0; i < 10; i++) {
    tracks.push(
      track(`p${i}`, { genres: ['Bollywood'], artistIds: [`h${i % 3}`], artistName: `H${i % 3}` }),
    );
    events.push(listen(`p${i}`), listen(`p${i}`));
  }
  for (let i = 0; i < 40; i++)
    tracks.push(
      track(`hn${i}`, { genres: ['Bollywood'], artistIds: [`hx${i}`], artistName: `HX${i}` }),
    );
  for (let i = 0; i < 40; i++)
    tracks.push(track(`rn${i}`, { genres: ['Rock'], artistIds: [`rx${i}`], artistName: `RX${i}` }));
  tracks.push(track('server-played', { playCount: 4 }));
  tracks.push(track('fav', { isFavorite: true }));
  tracks.push(...Array.from({ length: 5 }, (_, i) => track(`same${i}`, { artistIds: ['one'] })));
  return { tracks, events };
}

const picks = Array.from({ length: 30 }, (_, i) => pick(i, i % 4 !== 0));

describe('weekOf', () => {
  it('is the Monday the week starts on', () => {
    expect(weekOf(new Date(2026, 11, 12, 12))).toBe('2026-12-07'); // Saturday
    expect(weekOf(new Date(2026, 11, 13, 23))).toBe('2026-12-07'); // Sunday
    expect(weekOf(new Date(2026, 11, 14, 0, 5))).toBe('2026-12-14'); // Monday
  });
});

describe('buildNewForYou', () => {
  const { tracks, events } = library();
  const input = {
    tracks,
    events,
    picks,
    week: '2026-12-07',
    seed: 's1:u1',
    now: NOW,
  };

  it('holds library songs not played yet and songs to add', () => {
    const mix = buildNewForYou(input);
    expect(mix.library).toHaveLength(NEW_FOR_YOU_LIBRARY);
    expect(mix.catalogue).toHaveLength(NEW_FOR_YOU_CATALOGUE);
    for (const t of mix.library) {
      expect(t.id.startsWith('p')).toBe(false);
      expect(['server-played', 'fav']).not.toContain(t.id);
    }
  });

  it('leans towards what the user likes', () => {
    const counts = { hindi: 0, rock: 0 };
    for (let w = 0; w < 10; w++) {
      const mix = buildNewForYou({ ...input, week: `2026-0${(w % 9) + 1}-0${(w % 7) + 1}` });
      for (const t of mix.library) {
        if (t.id.startsWith('hn')) counts.hindi += 1;
        if (t.id.startsWith('rn')) counts.rock += 1;
      }
    }
    expect(counts.hindi).toBeGreaterThan(counts.rock * 2);
  });

  it('keeps at most two songs per artist', () => {
    const only = buildNewForYou({
      ...input,
      tracks: tracks.filter((t) => t.id.startsWith('same')),
    });
    expect(only.library).toHaveLength(2);
  });

  it('is the same all week and new the next', () => {
    const a = buildNewForYou(input);
    const b = buildNewForYou({ ...input, now: new Date(2026, 11, 13) });
    expect(b.library.map((t) => t.id)).toEqual(a.library.map((t) => t.id));
    expect(b.catalogue.map((p) => p.song.id)).toEqual(a.catalogue.map((p) => p.song.id));
    const next = buildNewForYou({ ...input, week: '2026-12-14' });
    expect(next.library.map((t) => t.id)).not.toEqual(a.library.map((t) => t.id));
  });

  it('keeps Discover’s order, prefers songs with a preview, and leaves hidden songs out', () => {
    const mix = buildNewForYou({ ...input, hidden: new Set(['dz:track:1', 'dz:track:2']) });
    const ranks = mix.catalogue.map((p) => Number(p.song.id.split(':')[2]));
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
    expect(ranks).not.toContain(1);
    expect(ranks).not.toContain(2);
    expect(mix.catalogue.filter((p) => p.song.preview).length).toBeGreaterThanOrEqual(7);
  });

  it('has no library part for someone who has played nothing yet', () => {
    const mix = buildNewForYou({ ...input, events: [] });
    expect(mix.library).toEqual([]);
    expect(mix.catalogue).toHaveLength(NEW_FOR_YOU_CATALOGUE);
  });

  it('holds only library songs with no hub', () => {
    const mix = buildNewForYou({ ...input, picks: [] });
    expect(mix.catalogue).toEqual([]);
    expect(mix.library.length).toBe(NEW_FOR_YOU_LIBRARY);
  });
});

describe('words', () => {
  const en = createI18n('en', { catalogs });
  const gu = createI18n('gu', { catalogs });
  const base = { week: '2026-12-07', library: [track('x')], catalogue: [pick(1)] };

  it('names it and says what it holds', () => {
    expect(nameNewForYou(base, en.t)).toEqual({
      name: 'New for you',
      description: 'Songs in your library you have not played yet, and songs like yours to add.',
    });
    expect(nameNewForYou({ ...base, catalogue: [] }, en.t).description).toBe(
      'Songs in your library you have not played yet.',
    );
    expect(nameNewForYou({ ...base, library: [] }, gu.t).name).not.toContain('dailyMixes.');
  });

  it('uses a recorded answer when there is one', () => {
    const answers = {
      en: { [newForYouSignature(base)]: { name: 'Fresh picks', description: 'd' } },
    };
    expect(wordsForNewForYou(base, en.t, 'en', answers).name).toBe('Fresh picks');
    expect(wordsForNewForYou(base, en.t, 'en').name).toBe('New for you');
  });
});

describe('keeping the week', () => {
  const { tracks, events } = library();
  const mix = buildNewForYou({
    tracks,
    events,
    picks,
    week: '2026-12-07',
    seed: 's1:u1',
    now: NOW,
  });

  it('reads back the same week, leaving out hidden and removed songs', () => {
    const raw = JSON.parse(JSON.stringify(storeNewForYou(mix))) as unknown;
    const back = restoreNewForYou(raw, '2026-12-07', tracks)!;
    expect(back.library.map((t) => t.id)).toEqual(mix.library.map((t) => t.id));
    expect(back.catalogue).toEqual(mix.catalogue);
    const hiddenId = mix.catalogue[0]!.song.id;
    const gone = mix.library[0]!.id;
    const less = restoreNewForYou(
      raw,
      '2026-12-07',
      tracks.filter((t) => t.id !== gone),
      new Set([hiddenId]),
    )!;
    expect(less.library.some((t) => t.id === gone)).toBe(false);
    expect(less.catalogue.some((p) => p.song.id === hiddenId)).toBe(false);
  });

  it('moves a song added since into the library part', () => {
    const raw = storeNewForYou(mix);
    const added = mix.catalogue[0]!.song;
    const now = [...tracks, track('new1', { title: added.title, artistName: added.artist })];
    const back = restoreNewForYou(raw, '2026-12-07', now)!;
    expect(back.catalogue.some((p) => p.song.id === added.id)).toBe(false);
    expect(back.library.at(-1)!.id).toBe('new1');
    expect(back.catalogue).toHaveLength(mix.catalogue.length - 1);
  });

  it('is null for another week or a value not ours', () => {
    const raw = storeNewForYou(mix);
    expect(restoreNewForYou(raw, '2026-12-14', tracks)).toBeNull();
    expect(restoreNewForYou('x', '2026-12-07', tracks)).toBeNull();
    expect(
      restoreNewForYou({ ...raw, catalogue: [{ song: { id: '' } }] }, '2026-12-07', tracks),
    ).toBeNull();
  });
});
