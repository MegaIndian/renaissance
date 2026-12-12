import { describe, expect, it } from 'vitest';

import type { SongTags } from '../src/hub';
import { catalogs, createI18n } from '../src/i18n';
import type { ListenEvent } from '../src/listening-log';
import type { Track } from '../src/models';
import {
  TIME_MIX_ID,
  buildTimeOfDayMix,
  hourHistogram,
  nameTimeMix,
  nextPartChange,
  partDay,
  partKey,
  partOfDay,
  partShares,
  restoreTimeMix,
  storeTimeMix,
  timeMixSignature,
  wordsForTimeMix,
} from '../src/time-mix';
import type { TimeMixInfo } from '../src/time-mix';
import { track } from './fixtures';

let n = 0;
function listen(trackId: string, at: Date, extra: Partial<ListenEvent> = {}): ListenEvent {
  n += 1;
  return {
    id: `e${n}`,
    serverId: 's1',
    userId: 'u1',
    trackId,
    artistIds: ['a1'],
    title: trackId,
    artistName: 'Artist',
    trackDuration: 180,
    at: at.toISOString(),
    endedAt: at.toISOString(),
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

const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 15);

/**
 * Calm songs played late at night, loud ones played in the afternoon, and a pool of barely played
 * songs of both kinds.
 */
function library() {
  const tracks: Track[] = [];
  const tags: Record<string, SongTags> = {};
  const events: ListenEvent[] = [];
  for (let i = 0; i < 40; i++) {
    const calm = `c${i}`;
    const loud = `l${i}`;
    tracks.push(track(calm, { artistName: `Calm ${i % 5}`, artistIds: [`ca${i % 5}`] }));
    tracks.push(track(loud, { artistName: `Loud ${i % 5}`, artistIds: [`la${i % 5}`] }));
    tags[calm] = { moods: ['chill'], energy: 0.15 };
    tags[loud] = { moods: ['energetic'], energy: 0.9 };
    if (i < 15)
      for (let d = 1; d <= 4; d++) {
        events.push(listen(calm, at(d, 23)));
        events.push(listen(loud, at(d, 14)));
      }
  }
  return { tracks, tags, events };
}

describe('parts of the day', () => {
  it('splits the day at 5, 12, 17 and 22', () => {
    expect(partOfDay(new Date(2026, 11, 12, 4, 59))).toBe('night');
    expect(partOfDay(new Date(2026, 11, 12, 5))).toBe('morning');
    expect(partOfDay(new Date(2026, 11, 12, 11, 59))).toBe('morning');
    expect(partOfDay(new Date(2026, 11, 12, 12))).toBe('afternoon');
    expect(partOfDay(new Date(2026, 11, 12, 17))).toBe('evening');
    expect(partOfDay(new Date(2026, 11, 12, 22))).toBe('night');
  });

  it('keeps late night after midnight on the day before', () => {
    expect(partDay(new Date(2026, 11, 13, 2))).toBe('2026-12-12');
    expect(partKey(new Date(2026, 11, 12, 23))).toBe(partKey(new Date(2026, 11, 13, 3)));
    expect(partKey(new Date(2026, 11, 13, 6))).toBe('2026-12-13|morning');
  });

  it('knows when the next part starts', () => {
    expect(nextPartChange(new Date(2026, 11, 12, 9, 30))).toEqual(new Date(2026, 11, 12, 12));
    expect(nextPartChange(new Date(2026, 11, 12, 23, 30))).toEqual(new Date(2026, 11, 13, 5));
    expect(nextPartChange(new Date(2026, 11, 13, 1))).toEqual(new Date(2026, 11, 13, 5));
  });

  it('counts plays by local hour, skips left out', () => {
    const now = at(10, 12);
    const events = [
      listen('a', at(9, 8)),
      listen('a', at(9, 8)),
      listen('b', at(9, 23)),
      listen('b', at(9, 23), { skipped: true }),
    ];
    const hist = hourHistogram(events, now);
    expect(hist[8]).toBe(2);
    expect(hist[23]).toBe(1);
    const shares = partShares(hist);
    expect(shares.morning).toBeCloseTo(2 / 3);
    expect(shares.night).toBeCloseTo(1 / 3);
    expect(shares.afternoon).toBe(0);
  });
});

describe('buildTimeOfDayMix', () => {
  const { tracks, tags, events } = library();
  const input = (now: Date) => ({
    tracks,
    events,
    tags: (id: string) => tags[id],
    seed: 's1:u1',
    now,
  });

  it('leans on what is played at that time of day', () => {
    const night = buildTimeOfDayMix(input(at(10, 23)))!;
    const afternoon = buildTimeOfDayMix(input(at(10, 14)))!;
    const calmShare = (ids: string[]) => ids.filter((id) => id.startsWith('c')).length / ids.length;
    expect(night.id).toBe(TIME_MIX_ID);
    expect(night.time.part).toBe('night');
    expect(calmShare(night.tracks.map((t) => t.id))).toBeGreaterThan(0.7);
    expect(calmShare(afternoon.tracks.map((t) => t.id))).toBeLessThan(0.3);
    expect(night.time.energy).toBe('low');
    expect(afternoon.time.energy).toBe('high');
    // The songs played most at that time open the mix.
    expect(night.tracks.slice(0, 3).every((t) => t.id.startsWith('c'))).toBe(true);
    expect(night.time.share).toBeCloseTo(0.5);
  });

  it('adds less played songs whose tags match', () => {
    const night = buildTimeOfDayMix(input(at(10, 23)))!;
    expect(night.fresh).toBeGreaterThan(0);
    for (const id of night.freshIds) expect(id.startsWith('c')).toBe(true);
    expect(new Set(night.tracks.map((t) => t.id)).size).toBe(night.tracks.length);
  });

  it('is the same all through one part and different in the next', () => {
    const a = buildTimeOfDayMix(input(at(10, 23)))!;
    const b = buildTimeOfDayMix(input(new Date(2026, 11, 11, 1, 30)))!;
    expect(b.tracks.map((t) => t.id)).toEqual(a.tracks.map((t) => t.id));
    const nextDay = buildTimeOfDayMix(input(at(11, 23)))!;
    expect(nextDay.tracks.map((t) => t.id)).not.toEqual(a.tracks.map((t) => t.id));
  });

  it('uses a default leaning for a part with no plays yet', () => {
    const morning = buildTimeOfDayMix(input(at(10, 8)))!;
    expect(morning.time.plays).toBe(0);
    expect(morning.time.share).toBe(0);
    expect(morning.tracks.length).toBeGreaterThan(0);
  });

  it('leaves out songs mostly skipped', () => {
    const skips = tracks
      .slice(0, 2)
      .flatMap((t) =>
        Array.from({ length: 10 }, (_, k) => listen(t.id, at(9, 23), { skipped: k > 0 })),
      );
    const mix = buildTimeOfDayMix({ ...input(at(10, 23)), events: [...events, ...skips] })!;
    for (const t of tracks.slice(0, 2)) expect(mix.tracks.some((x) => x.id === t.id)).toBe(false);
  });

  it('works with no tags', () => {
    const mix = buildTimeOfDayMix({ ...input(at(10, 23)), tags: () => undefined })!;
    expect(mix.tracks.length).toBeGreaterThan(8);
    expect(mix.fresh).toBe(0);
  });

  it('gives nothing for an empty library or no plays', () => {
    expect(buildTimeOfDayMix({ ...input(at(10, 23)), tracks: [] })).toBeNull();
    expect(buildTimeOfDayMix({ ...input(at(10, 23)), events: [] })).toBeNull();
  });
});

const GU_NIGHT = 'મોડી રાતનો મિક્સ';

describe('words', () => {
  const i18n = createI18n('en', { catalogs });
  const gu = createI18n('gu', { catalogs });
  const info: TimeMixInfo = {
    part: 'night',
    day: '2026-12-12',
    share: 0.4,
    plays: 30,
    energy: 'low',
  };

  it('names the mix by the part of the day and describes its feel', () => {
    expect(nameTimeMix(info, i18n.t)).toEqual({
      name: 'Late-night mix',
      description: 'Mellow songs you play late at night, with a few you have not played much.',
    });
    expect(
      nameTimeMix({ part: 'night', day: info.day, share: 0, plays: 0 }, i18n.t).description,
    ).toBe('Songs of yours for listening late at night, with a few you have not played much.');
    const words = nameTimeMix(info, gu.t);
    expect(words.name).toBe(GU_NIGHT);
    expect(words.description).not.toContain('{{');
  });

  it('every part has a name in both languages', () => {
    for (const lang of ['en', 'gu'] as const)
      for (const part of ['morning', 'afternoon', 'evening', 'night'] as const) {
        const t = createI18n(lang, { catalogs }).t;
        expect(nameTimeMix({ ...info, part }, t).name).not.toContain('dailyMixes.');
      }
  });

  it('uses a recorded answer when there is one', () => {
    const mix = buildTimeOfDayMix({
      ...(() => {
        const l = library();
        return { tracks: l.tracks, events: l.events, tags: (id: string) => l.tags[id] };
      })(),
      seed: 's1:u1',
      now: at(10, 23),
    })!;
    const answers = {
      en: { [timeMixSignature(mix.time)]: { name: 'Night owl', description: 'd' } },
    };
    expect(wordsForTimeMix(mix, i18n.t, 'en', answers).name).toBe('Night owl');
    expect(wordsForTimeMix(mix, gu.t, 'gu', answers).name).toBe(GU_NIGHT);
  });
});

describe('keeping the mix', () => {
  const { tracks, tags, events } = library();
  const mix = buildTimeOfDayMix({
    tracks,
    events,
    tags: (id) => tags[id],
    seed: 's1:u1',
    now: at(10, 23),
  })!;

  it('reads back for the same part only', () => {
    const raw = JSON.parse(JSON.stringify(storeTimeMix(mix))) as unknown;
    const back = restoreTimeMix(raw, '2026-12-10|night', tracks)!;
    expect(back.tracks.map((t) => t.id)).toEqual(mix.tracks.map((t) => t.id));
    expect([...back.freshIds].sort()).toEqual([...mix.freshIds].sort());
    expect(back.time).toEqual(mix.time);
    expect(restoreTimeMix(raw, '2026-12-11|morning', tracks)).toBeNull();
    expect(restoreTimeMix({ nope: 1 }, '2026-12-10|night', tracks)).toBeNull();
  });

  it('drops songs gone from the library', () => {
    const raw = storeTimeMix(mix);
    const gone = mix.tracks[0]!.id;
    const back = restoreTimeMix(
      raw,
      '2026-12-10|night',
      tracks.filter((t) => t.id !== gone),
    )!;
    expect(back.tracks.some((t) => t.id === gone)).toBe(false);
    expect(restoreTimeMix(raw, '2026-12-10|night', [])).toBeNull();
  });
});
