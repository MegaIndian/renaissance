import { describe, expect, it } from 'vitest';

import {
  DAILY_MIX_LIMIT,
  DAILY_MIX_MAX,
  affinities,
  buildDailyMixes,
  dailyMixSignature,
  decadeLabel,
  energyBand,
  featuresOf,
  hashSeed,
  languageOf,
  nameDailyMix,
  recordedMixNamer,
  restoreDailyMixes,
  seededShuffle,
  storeDailyMixes,
  weightedSample,
  wordsForDailyMix,
} from '../src/daily-mixes';
import type { DailyMix, DailyMixLabel } from '../src/daily-mixes';
import type { SongTags } from '../src/hub';
import { catalogs, createI18n } from '../src/i18n';
import type { ListenEvent } from '../src/listening-log';
import type { Track } from '../src/models';
import { decadeOf } from '../src/mood';
import { seededRandom } from '../src/sort';
import { track } from './fixtures';

const DAY = '2026-12-12';
const NOW = new Date(`${DAY}T12:00:00`);

let n = 0;
function listen(trackId: string, extra: Partial<ListenEvent> = {}): ListenEvent {
  n += 1;
  const at = extra.at ?? new Date(NOW.getTime() - n * 60_000).toISOString();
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
    ...extra,
  };
}

/**
 * A library of two neighbourhoods: 60 Hindi songs from the 90s, calm, and 60 English rock songs
 * from the 2010s, loud. Each has 15 songs the user plays and 45 they barely know.
 */
function library(): { tracks: Track[]; tags: Record<string, SongTags>; events: ListenEvent[] } {
  const tracks: Track[] = [];
  const tags: Record<string, SongTags> = {};
  const events: ListenEvent[] = [];
  for (let i = 0; i < 60; i++) {
    const id = `h${i}`;
    tracks.push(
      track(id, {
        artistIds: [`ha${i % 4}`],
        artistName: `Hindi Artist ${i % 4}`,
        genres: ['Bollywood'],
        year: 1992 + (i % 7),
      }),
    );
    tags[id] = { moods: ['romantic'], energy: 0.2 };
    if (i < 15) for (let k = 0; k < 3; k++) events.push(listen(id));
  }
  for (let i = 0; i < 60; i++) {
    const id = `r${i}`;
    tracks.push(
      track(id, {
        artistIds: [`ra${i % 4}`],
        artistName: `Rock Artist ${i % 4}`,
        genres: ['Rock'],
        year: 2011 + (i % 8),
      }),
    );
    tags[id] = { moods: ['energetic'], energy: 0.9 };
    if (i < 15) for (let k = 0; k < 2; k++) events.push(listen(id));
  }
  return { tracks, tags, events };
}

function build(extra: Partial<Parameters<typeof buildDailyMixes>[0]> = {}): DailyMix[] {
  const { tracks, tags, events } = library();
  return buildDailyMixes({
    tracks,
    events,
    tags: (id) => tags[id],
    day: DAY,
    seed: 's1:u1',
    now: NOW,
    ...extra,
  });
}

describe('features', () => {
  it('reads the language from genres, then the script of the title, never a guess', () => {
    expect(languageOf({ genres: ['Bollywood'], title: 'x' })).toBe('hi');
    expect(languageOf({ genres: ['Indian Pop / Punjabi'], title: 'x' })).toBe('pa');
    expect(languageOf({ genres: [], title: 'પંખીડા' })).toBe('gu');
    expect(languageOf({ genres: [], title: 'तुम ही हो' })).toBe('hi');
    expect(languageOf({ genres: [], title: '강남스타일' })).toBe('ko');
    expect(languageOf({ genres: ['Rock'], title: 'Yellow' })).toBeUndefined();
    // Han and Arabic script are shared by several languages: not read alone.
    expect(languageOf({ genres: [], title: '月光' })).toBeUndefined();
    expect(languageOf({ genres: [], title: 'دل' })).toBeUndefined();
  });

  it('bands energy and rounds years to decades', () => {
    expect(energyBand(0.1)).toBe('low');
    expect(energyBand(0.5)).toBe('mid');
    expect(energyBand(0.8)).toBe('high');
    expect(energyBand(null)).toBeUndefined();
    expect(decadeOf(1994)).toBe(1990);
    expect(decadeOf(undefined)).toBeUndefined();
    expect(decadeLabel(1990)).toBe('90s');
    expect(decadeLabel(2000)).toBe('2000s');
    expect(decadeLabel(1900)).toBe('00s');
  });

  it('collects every feature of a song, the genre left out when it only names the language', () => {
    expect(
      featuresOf(track('x', { genres: ['Bollywood', 'Pop'], year: 1995 }), {
        moods: ['sad', 'chill'],
        energy: 0.3,
      }),
    ).toEqual({
      language: 'hi',
      mood: 'sad',
      energy: 'low',
      decade: '1990',
      genre: 'pop',
      artist: 'a1',
    });
    expect(featuresOf(track('y', { artistIds: [], artistName: 'Solo ' }), undefined)).toEqual({
      artist: 'solo',
    });
  });
});

describe('seeded randomness', () => {
  it('gives the same numbers for the same seed and others for another', () => {
    const a = seededRandom(hashSeed('x'));
    const b = seededRandom(hashSeed('x'));
    const c = seededRandom(hashSeed('y'));
    const first = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(first);
    expect([c(), c(), c()]).not.toEqual(first);
    for (const v of first) expect(v).toBeGreaterThanOrEqual(0);
    for (const v of first) expect(v).toBeLessThan(1);
  });

  it('shuffles a copy and samples by weight without repeats', () => {
    const items = Array.from({ length: 20 }, (_, i) => i);
    const shuffled = seededShuffle(items, seededRandom(1));
    expect([...shuffled].sort((x, y) => x - y)).toEqual(items);
    expect(shuffled).not.toEqual(items);
    const sample = weightedSample(items, (i) => (i < 10 ? 0 : 1), 5, seededRandom(2));
    expect(new Set(sample).size).toBe(5);
    for (const i of sample) expect(i).toBeGreaterThanOrEqual(10);
    expect(weightedSample(items, () => 1, -1, seededRandom(3))).toEqual([]);
  });
});

describe('affinities', () => {
  it('counts plays with newer ones more, favourites add and skips take away', () => {
    const tracks = [track('a'), track('b', { isFavorite: true }), track('c'), track('d')];
    const old = new Date(NOW.getTime() - 42 * 86_400_000).toISOString();
    const a = affinities(
      tracks,
      [
        listen('a'),
        listen('a', { completed: false }),
        listen('c', { skipped: true, completed: false }),
        listen('c', { skipped: true, completed: false }),
        listen('d', { at: old }),
        listen('d', { at: new Date(NOW.getTime() - 200 * 86_400_000).toISOString() }),
        listen('d', { at: new Date(NOW.getTime() + 86_400_000).toISOString() }),
      ],
      NOW,
    );
    expect(a.get('a')!.plays).toBe(2);
    expect(a.get('a')!.score).toBeCloseTo(1.6, 1);
    expect(a.get('b')!.score).toBe(3);
    expect(a.get('c')!.score).toBeLessThan(0);
    expect(a.get('c')!.skips).toBe(2);
    // Six weeks is two half-lives; plays outside the window or in the future are not read.
    expect(a.get('d')!.score).toBeCloseTo(0.25, 2);
    expect(a.get('d')!.plays).toBe(1);
  });
});

describe('buildDailyMixes', () => {
  it('builds nothing without plays or favourites', () => {
    const { tracks } = library();
    expect(buildDailyMixes({ tracks, events: [], day: DAY, seed: 's1:u1' })).toEqual([]);
  });

  it('groups the neighbourhoods into named mixes of familiar and less played songs', () => {
    const mixes = build();
    expect(mixes.length).toBeGreaterThanOrEqual(2);
    expect(mixes.length).toBeLessThanOrEqual(DAILY_MIX_MAX);
    const hindi = mixes.find((m) => m.label.language === 'hi');
    const rock = mixes.find((m) => m.label.genre === 'rock');
    expect(hindi).toBeDefined();
    expect(rock).toBeDefined();
    expect(hindi!.label).toMatchObject({ mood: 'romantic', energy: 'low', decade: 1990 });
    expect(rock!.label).toMatchObject({ mood: 'energetic', energy: 'high', decade: 2010 });
    for (const mix of [hindi!, rock!]) {
      expect(mix.tracks.length).toBeGreaterThanOrEqual(25);
      expect(mix.tracks.length).toBeLessThanOrEqual(DAILY_MIX_LIMIT);
      expect(mix.familiar).toBeGreaterThanOrEqual(mix.fresh);
      expect(mix.fresh).toBeGreaterThan(0);
      expect(mix.familiar + mix.fresh).toBe(mix.tracks.length);
      expect(mix.freshIds).toHaveLength(mix.fresh);
      expect(mix.label.artists.length).toBeGreaterThan(0);
    }
    // Every song of the Hindi mix is Hindi; the opening songs are ones the user knows.
    for (const t of hindi!.tracks) expect(t.id.startsWith('h')).toBe(true);
    expect(hindi!.freshIds).not.toContain(hindi!.tracks[0]!.id);
    expect(mixes.map((m) => m.id)).toEqual(mixes.map((_, i) => String(i + 1)));
  });

  it('never puts a song in two mixes on the same day', () => {
    const ids = build().flatMap((m) => m.tracks.map((t) => t.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('is the same all day and different the next', () => {
    const ids = (mixes: DailyMix[]) => mixes.map((m) => m.tracks.map((t) => t.id));
    expect(ids(build())).toEqual(ids(build()));
    expect(ids(build({ day: '2026-12-13', now: new Date('2026-12-13T12:00:00') }))).not.toEqual(
      ids(build()),
    );
    expect(ids(build({ seed: 's1:u2' }))).not.toEqual(ids(build()));
  });

  it('without a now, reads every play of the day, the evening’s included', () => {
    const tracks = Array.from({ length: 12 }, (_, i) => track(`e${i}`, { genres: ['Pop'] }));
    const evening = new Date(`${DAY}T21:00:00`).toISOString();
    const events = Array.from({ length: 6 }, (_, i) => listen(`e${i}`, { at: evening }));
    expect(buildDailyMixes({ tracks, events, day: DAY, seed: 'x' })).toHaveLength(1);
  });

  it('never offers a played and skipped song as new', () => {
    const tracks = Array.from({ length: 20 }, (_, i) =>
      track(`k${i}`, { genres: ['Pop'], playCount: i === 19 ? 1 : 0 }),
    );
    const events = [
      ...Array.from({ length: 8 }, (_, i) => listen(`k${i}`)),
      listen('k19', { completed: false }),
      listen('k19', { skipped: true, completed: false }),
    ];
    const mixes = buildDailyMixes({ tracks, events, day: DAY, seed: 'x', now: NOW });
    expect(mixes.flatMap((m) => m.tracks.map((t) => t.id))).not.toContain('k19');
  });

  it('leaves out songs the user mostly skips', () => {
    const { tracks, tags, events } = library();
    const skipped = ['h0', 'h1', 'h2'];
    const skips = skipped.flatMap((id) =>
      Array.from({ length: 8 }, () => listen(id, { skipped: true, completed: false })),
    );
    const mixes = buildDailyMixes({
      tracks,
      events: [...events, ...skips],
      tags: (id) => tags[id],
      day: DAY,
      seed: 's1:u1',
      now: NOW,
    });
    const ids = mixes.flatMap((m) => m.tracks.map((t) => t.id));
    for (const id of skipped) expect(ids).not.toContain(id);
  });

  it('works from favourites alone and without the hub’s tags', () => {
    const tracks = Array.from({ length: 30 }, (_, i) =>
      track(`f${i}`, { genres: ['Jazz'], year: 1965, isFavorite: i < 10 }),
    );
    const mixes = buildDailyMixes({ tracks, events: [], day: DAY, seed: 'x' });
    expect(mixes.length).toBeGreaterThanOrEqual(1);
    expect(mixes[0]!.label.genre).toBe('jazz');
    expect(mixes[0]!.label.mood).toBeUndefined();
    expect(mixes[0]!.fresh).toBeGreaterThan(0);
  });

  it('skips a group too small to be a mix and an artist group grows into its neighbourhood', () => {
    const tracks = [
      ...Array.from({ length: 3 }, (_, i) => track(`s${i}`, { genres: ['Folk'] })),
      ...Array.from({ length: 20 }, (_, i) =>
        track(`n${i}`, {
          artistIds: [i < 10 ? 'solo' : 'peer'],
          artistName: i < 10 ? 'Solo' : 'Peer',
          year: 1984,
        }),
      ),
    ];
    const events = [
      listen('s0'),
      listen('s1'),
      ...Array.from({ length: 6 }, (_, i) => listen(`n${i}`)),
    ];
    const mixes = buildDailyMixes({ tracks, events, day: DAY, seed: 'x', now: NOW });
    expect(mixes.some((m) => m.label.genre === 'folk')).toBe(false);
    expect(mixes.length).toBeGreaterThanOrEqual(1);
    const ids = mixes[0]!.tracks.map((t) => t.id);
    expect(ids.some((id) => Number(id.slice(1)) >= 10)).toBe(true);
  });

  it('builds an artist’s mix when the artist is all the user plays', () => {
    const tracks = Array.from({ length: 12 }, (_, i) =>
      track(`a${i}`, { artistIds: ['one'], artistName: 'One' }),
    );
    const events = Array.from({ length: 6 }, (_, i) => listen(`a${i}`));
    const mixes = buildDailyMixes({ tracks, events, day: DAY, seed: 'x', now: NOW });
    expect(mixes).toHaveLength(1);
    expect(mixes[0]!.label).toMatchObject({ facet: 'artist', artist: 'One', artists: ['One'] });
  });
});

describe('names and descriptions', () => {
  const en = createI18n('en', { catalogs });
  const gu = createI18n('gu', { catalogs });
  const label = (extra: Partial<DailyMixLabel>): DailyMixLabel => ({
    facet: 'language',
    artists: [],
    ...extra,
  });

  it('names a mix from its dominant features, in English and Gujarati', () => {
    const mellow = label({ language: 'hi', energy: 'low', decade: 1990 });
    expect(nameDailyMix(mellow, en.t).name).toBe('Mellow 90s Hindi');
    expect(nameDailyMix(mellow, gu.t).name).toBe('શાંત 90s હિન્દી');
    expect(
      nameDailyMix(label({ facet: 'mood', mood: 'energetic', energy: 'high' }), en.t).name,
    ).toBe('High-energy workout');
    expect(
      nameDailyMix(label({ facet: 'genre', genre: 'indie rock', decade: 2010 }), en.t).name,
    ).toBe('2010s Indie Rock');
    expect(nameDailyMix(label({ facet: 'mood', mood: 'sad', genre: 'pop' }), en.t).name).toBe(
      'Melancholy Pop',
    );
    expect(nameDailyMix(label({ facet: 'decade', decade: 1980 }), en.t).name).toBe('80s mix');
    expect(nameDailyMix(label({ facet: 'energy', energy: 'mid' }), en.t).name).toBe('Easy mix');
    expect(nameDailyMix(label({ facet: 'mood', mood: 'chill' }), en.t).name).toBe('Wind-down mix');
    expect(nameDailyMix(label({ facet: 'artist', artist: 'A. R. Rahman' }), en.t).name).toBe(
      'A. R. Rahman and similar',
    );
    expect(nameDailyMix(label({ facet: 'genre' }), en.t).name).toBe('Daily mix');
    expect(nameDailyMix(label({ facet: 'energy', energy: 'high', decade: 2000 }), gu.t).name).toBe(
      'જોશીલા 2000s',
    );
  });

  it('describes a mix by the artists it leans on', () => {
    expect(nameDailyMix(label({ artists: ['Lata', 'Kishore'] }), en.t).description).toBe(
      'Lata, Kishore and songs like them: mostly ones you know, with a few you have not played much.',
    );
    expect(nameDailyMix(label({}), en.t).description).toMatch(/^Songs you play/);
  });

  it('takes recorded answers for the model’s wording and falls back to the templates', () => {
    const mix: DailyMix = {
      id: '1',
      label: label({ language: 'hi', energy: 'low' }),
      tracks: [],
      familiar: 0,
      fresh: 0,
      freshIds: [],
    };
    const namer = recordedMixNamer({
      en: { [dailyMixSignature(mix.label)]: { name: 'Rainy evening', description: 'Soft.' } },
    });
    expect(wordsForDailyMix(mix, en.t, 'en', namer)).toEqual({
      name: 'Rainy evening',
      description: 'Soft.',
    });
    expect(wordsForDailyMix(mix, en.t, 'gu', namer).name).toBe('Mellow Hindi');
    expect(wordsForDailyMix(mix, en.t, 'en').name).toBe('Mellow Hindi');
    expect(dailyMixSignature(label({ facet: 'artist', artist: 'X', decade: 1990 }))).toBe(
      'artist||||1990||X',
    );
  });
});

describe('storing a day', () => {
  it('round-trips through ids, drops songs that left the library, and refuses another day', () => {
    const { tracks } = library();
    const mixes = build();
    const stored = JSON.parse(JSON.stringify(storeDailyMixes(DAY, mixes))) as unknown;
    const back = restoreDailyMixes(stored, DAY, tracks)!;
    expect(back.map((m) => m.tracks.map((t) => t.id))).toEqual(
      mixes.map((m) => m.tracks.map((t) => t.id)),
    );
    expect(back[0]!.fresh).toBe(mixes[0]!.fresh);
    const gone = new Set(mixes[0]!.tracks.slice(0, 5).map((t) => t.id));
    const fewer = restoreDailyMixes(
      stored,
      DAY,
      tracks.filter((t) => !gone.has(t.id)),
    )!;
    expect(fewer[0]!.tracks.length).toBe(mixes[0]!.tracks.length - 5);
    expect(restoreDailyMixes(stored, '2026-12-13', tracks)).toBeNull();
    expect(restoreDailyMixes(null, DAY, tracks)).toBeNull();
    expect(restoreDailyMixes({ day: DAY, mixes: [{ id: 1 }] }, DAY, tracks)).toBeNull();
    expect(
      restoreDailyMixes(
        { day: DAY, mixes: [{ id: '1', label: { facet: 'genre' }, trackIds: ['nope'] }] },
        DAY,
        tracks,
      ),
    ).toEqual([]);
    expect(
      restoreDailyMixes(
        { day: DAY, mixes: [{ id: '1', label: { facet: 'genre' }, trackIds: ['h0'] }] },
        DAY,
        tracks,
      )![0]!.label.artists,
    ).toEqual([]);
  });
});
