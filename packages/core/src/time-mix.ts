/**
 * The time-of-day mix (F78): one mix for the part of the day it is now (morning, afternoon,
 * evening, late night), built on the device beside the daily mixes (F42) and from the same inputs.
 *
 * - When the user plays things comes from the listening log: each play's local hour.
 * - The songs played most in this part of the day lead; songs liked at other times follow, weighted
 *   by how well their energy and mood match what this part of the day is played with (the hub's
 *   tags, F77). With few plays in this part yet, a default leaning stands in (calm late at night,
 *   livelier in the afternoon).
 * - About a third are less played songs whose tags match, as in a daily mix.
 * - Every draw is seeded by user, day and part, so the mix is the same all morning and changes when
 *   the afternoon starts. Late night after midnight belongs to the day before.
 *
 * Names come from templates; recorded answers for the model's wording (F78) can stand in.
 */
import type { MoodWord, SongTags } from './hub';
import {
  DAILY_MIX_FRESH_SHARE,
  DAILY_MIX_LIMIT,
  DAILY_MIX_MIN,
  DAILY_MIX_SHORT,
  DAILY_MIX_TARGET,
  DAILY_MIX_WINDOW_DAYS,
  affinities,
  energyBand,
  hashSeed,
  seededShuffle,
  weightedSample,
} from './daily-mixes';
import type {
  DailyMix,
  DailyMixWords,
  EnergyBand,
  MixTranslate,
  StoredDailyMix,
} from './daily-mixes';
import type { ListenEvent } from './listening-log';
import { localDay } from './listening-log';
import type { Track } from './models';
import { seededRandom } from './sort';

export const PARTS_OF_DAY = ['morning', 'afternoon', 'evening', 'night'] as const;
export type PartOfDay = (typeof PARTS_OF_DAY)[number];

/** The local hour each part starts at; late night runs past midnight to the morning. */
const PART_START: Record<PartOfDay, number> = { morning: 5, afternoon: 12, evening: 17, night: 22 };

/** The address of the time-of-day mix's page: `/mix/time`. */
export const TIME_MIX_ID = 'time';

export function partOfDay(date: Date): PartOfDay {
  const h = date.getHours();
  if (h >= PART_START.night || h < PART_START.morning) return 'night';
  if (h >= PART_START.evening) return 'evening';
  if (h >= PART_START.afternoon) return 'afternoon';
  return 'morning';
}

export function partOfHour(hour: number): PartOfDay {
  return partOfDay(new Date(2026, 0, 1, hour));
}

/** The day a part belongs to: late night after midnight is still the evening before's night. */
export function partDay(date: Date): string {
  const d = new Date(date);
  if (d.getHours() < PART_START.morning) d.setDate(d.getDate() - 1);
  return localDay(d.toISOString());
}

/** What the mix is kept by: `YYYY-MM-DD|morning`. */
export function partKey(date: Date): string {
  return `${partDay(date)}|${partOfDay(date)}`;
}

/** The instant the next part of the day starts. */
export function nextPartChange(date: Date): Date {
  const starts = PARTS_OF_DAY.map((p) => PART_START[p]).sort((a, b) => a - b);
  const next = new Date(date);
  next.setMinutes(0, 0, 0);
  const hour = starts.find((h) => h > date.getHours());
  if (hour === undefined) {
    next.setDate(next.getDate() + 1);
    next.setHours(starts[0]!);
  } else next.setHours(hour);
  return next;
}

/** Plays (skips left out) by local hour, 0 to 23, over the window. */
export function hourHistogram(
  events: readonly ListenEvent[],
  now: Date,
  windowDays = DAILY_MIX_WINDOW_DAYS,
): number[] {
  const out = Array.from({ length: 24 }, () => 0);
  const from = now.getTime() - windowDays * 86_400_000;
  for (const e of events) {
    const at = Date.parse(e.at);
    if (e.skipped || !(at >= from) || at > now.getTime()) continue;
    out[new Date(at).getHours()]! += 1;
  }
  return out;
}

/** Share of the plays that fall in each part of the day (zeros when there are none). */
export function partShares(histogram: readonly number[]): Record<PartOfDay, number> {
  const out: Record<PartOfDay, number> = { morning: 0, afternoon: 0, evening: 0, night: 0 };
  let total = 0;
  histogram.forEach((count, hour) => {
    out[partOfHour(hour)] += count;
    total += count;
  });
  if (total > 0) for (const p of PARTS_OF_DAY) out[p] /= total;
  return out;
}

/**
 * How a part of the day leans when the log has little to say about it yet: the energy band and
 * moods its songs are weighted towards.
 */
const PART_LEANING: Record<PartOfDay, { energy: EnergyBand; moods: MoodWord[] }> = {
  morning: { energy: 'mid', moods: ['happy', 'chill'] },
  afternoon: { energy: 'high', moods: ['energetic', 'happy'] },
  evening: { energy: 'mid', moods: ['romantic', 'nostalgic', 'chill'] },
  night: { energy: 'low', moods: ['chill', 'sad', 'romantic'] },
};
/** Plays in a part at which its own leaning fully replaces the default one. */
const OWN_LEANING_PLAYS = 20;
/** A part's energy or mood holding this share of its weight names the mix. */
const DOMINANT = 0.45;
/** A less played song needs at least this tag match to be added. */
const FRESH_MIN_FIT = 0.6;
/** A liked song with tags needs at least this match to come in from another part of the day. */
const MIN_FIT = 0.3;
/** Plays in this part count this much more than plays at other times. */
const IN_PART_WEIGHT = 3;

export interface TimeMixInfo {
  part: PartOfDay;
  /** `YYYY-MM-DD` the part belongs to (late night after midnight: the day before). */
  day: string;
  /** Share of all plays in the window that fall in this part, 0 to 1. */
  share: number;
  /** Plays in this part in the window: few means the default leaning shaped the mix. */
  plays: number;
  energy?: EnergyBand;
  mood?: MoodWord;
}

/** A daily mix with the part of the day it is for; the mix page and its actions take it as one. */
export interface TimeMix extends DailyMix {
  time: TimeMixInfo;
}

export interface TimeMixInput {
  tracks: readonly Track[];
  events: readonly ListenEvent[];
  tags?: (trackId: string) => SongTags | undefined;
  /** Who the mix is for (`server:user`). */
  seed: string;
  /** The instant it is built for: picks the part, and plays are read up to it. */
  now: Date;
}

type Leaning = { energy: Map<EnergyBand, number>; mood: Map<MoodWord, number> };

function normalise<K>(map: Map<K, number>): Map<K, number> {
  let total = 0;
  for (const v of map.values()) total += v;
  if (total > 0) for (const [k, v] of map) map.set(k, v / total);
  return map;
}

function top<K extends string>(map: Map<K, number>): K | undefined {
  let best: [K, number] | undefined;
  for (const e of map)
    if (!best || e[1] > best[1] || (e[1] === best[1] && e[0] < best[0])) best = e;
  return best && best[1] >= DOMINANT ? best[0] : undefined;
}

/**
 * The time-of-day mix for `now`, or null when the library and log cannot fill one. Pure and
 * seeded: the same input gives the same mix, and the next part of the day gives a fresh one.
 */
export function buildTimeOfDayMix(input: TimeMixInput): TimeMix | null {
  const { now } = input;
  const part = partOfDay(now);
  const day = partDay(now);
  const random = seededRandom(hashSeed(`${input.seed}|${day}|${part}|time`));
  const byId = new Map(input.tracks.map((t) => [t.id, t]));
  const affinity = affinities(input.tracks, input.events, now);
  const from = now.getTime() - DAILY_MIX_WINDOW_DAYS * 86_400_000;

  // Plays of each song in this part of the day.
  const inPart = new Map<string, number>();
  let partPlays = 0;
  for (const e of input.events) {
    const at = Date.parse(e.at);
    if (e.skipped || !(at >= from) || at > now.getTime() || !byId.has(e.trackId)) continue;
    if (partOfDay(new Date(at)) !== part) continue;
    partPlays += 1;
    inPart.set(e.trackId, (inPart.get(e.trackId) ?? 0) + (e.completed ? 1 : 0.6));
  }
  // The share of plays in this part, from the same plays (songs still in the library).
  const share = partShares(
    hourHistogram(
      input.events.filter((e) => byId.has(e.trackId)),
      now,
    ),
  )[part];

  // This part's leaning: the tags of what is played in it, blended with the default leaning
  // until the part has enough plays of its own.
  const tagsOf = (id: string): SongTags | undefined => input.tags?.(id);
  const own: Leaning = { energy: new Map(), mood: new Map() };
  for (const [id, w] of inPart) {
    const tags = tagsOf(id);
    const band = energyBand(tags?.energy);
    if (band) own.energy.set(band, (own.energy.get(band) ?? 0) + w);
    const mood = tags?.moods[0];
    if (mood) own.mood.set(mood, (own.mood.get(mood) ?? 0) + w);
  }
  normalise(own.energy);
  normalise(own.mood);
  const trust = Math.min(1, partPlays / OWN_LEANING_PLAYS);
  const fallback = PART_LEANING[part];
  const leaning: Leaning = { energy: new Map(), mood: new Map() };
  const blend = <K>(target: Map<K, number>, ownMap: Map<K, number>, defaults: Map<K, number>) => {
    const ownWeight = ownMap.size ? trust : 0;
    for (const [k, v] of ownMap) target.set(k, (target.get(k) ?? 0) + v * ownWeight);
    for (const [k, v] of defaults) target.set(k, (target.get(k) ?? 0) + v * (1 - ownWeight));
  };
  blend(leaning.energy, own.energy, new Map([[fallback.energy, 1]]));
  blend(
    leaning.mood,
    own.mood,
    new Map(fallback.moods.map((m) => [m, 1 / fallback.moods.length] as const)),
  );

  /** 0 to 2: how well a song's energy and mood match this part. */
  const tagFit = (id: string): number => {
    const tags = tagsOf(id);
    const band = energyBand(tags?.energy);
    const mood = tags?.moods[0];
    return (
      (band ? (leaning.energy.get(band) ?? 0) : 0) + (mood ? (leaning.mood.get(mood) ?? 0) : 0)
    );
  };

  /** How much the user plays a song, with this part's plays counting most; -1 when mostly skipped. */
  const familiarity = (track: Track): number => {
    const a = affinity.get(track.id);
    if (a && a.score <= 0) return -1;
    const base =
      (a?.score ?? 0) +
      (track.playCount >= 3 && !a ? Math.log2(track.playCount) / 4 : 0) +
      (track.isFavorite && !a ? 1 : 0);
    return base + IN_PART_WEIGHT * (inPart.get(track.id) ?? 0);
  };

  // A liked song whose tags say it does not suit this time, and that is not played now, waits for
  // its own part of the day; a song with no tags can still come, with little weight.
  const suits = (t: Track): boolean =>
    (inPart.get(t.id) ?? 0) > 0 || !tagsOf(t.id) || tagFit(t.id) >= MIN_FIT;
  const familiarPool = input.tracks.filter((t) => familiarity(t) > 0 && suits(t));
  const freshPool = input.tracks.filter(
    (t) => familiarity(t) === 0 && t.playCount <= 2 && tagFit(t.id) >= FRESH_MIN_FIT,
  );
  const freshTarget = Math.min(
    freshPool.length,
    Math.round(DAILY_MIX_TARGET * DAILY_MIX_FRESH_SHARE),
  );
  const familiarPicks = weightedSample(
    familiarPool,
    (t) => familiarity(t) * (0.25 + tagFit(t.id)),
    DAILY_MIX_TARGET - freshTarget,
    random,
  );
  const freshCount = Math.min(
    freshPool.length,
    DAILY_MIX_LIMIT - familiarPicks.length,
    Math.max(
      Math.round((familiarPicks.length * DAILY_MIX_FRESH_SHARE) / (1 - DAILY_MIX_FRESH_SHARE)),
      Math.min(familiarPicks.length, DAILY_MIX_SHORT - familiarPicks.length),
    ),
  );
  const freshPicks = weightedSample(freshPool, (t) => tagFit(t.id), freshCount, random);
  if (!familiarPicks.length || familiarPicks.length + freshPicks.length < DAILY_MIX_MIN)
    return null;

  // The songs played most at this time open the mix; the rest are spread through it.
  const ordered = [...familiarPicks].sort(
    (a, b) => (inPart.get(b.id) ?? 0) - (inPart.get(a.id) ?? 0),
  );
  const opening = seededShuffle(ordered.slice(0, Math.min(3, ordered.length)), random);
  const rest = seededShuffle([...ordered.slice(opening.length), ...freshPicks], random);
  const tracks = [...opening, ...rest];

  const artistWeight = new Map<string, number>();
  for (const t of familiarPicks)
    if (t.artistName)
      artistWeight.set(t.artistName, (artistWeight.get(t.artistName) ?? 0) + familiarity(t));
  const artists = [...artistWeight]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 3)
    .map(([name]) => name);

  const energy = top(leaning.energy);
  const mood = top(leaning.mood);
  const time: TimeMixInfo = { part, day, share, plays: partPlays };
  if (energy) time.energy = energy;
  if (mood) time.mood = mood;
  return {
    id: TIME_MIX_ID,
    label: {
      facet: energy ? 'energy' : 'mood',
      ...(energy ? { energy } : {}),
      ...(mood ? { mood } : {}),
      artists,
    },
    tracks,
    familiar: familiarPicks.length,
    fresh: freshPicks.length,
    freshIds: freshPicks.map((t) => t.id),
    time,
  };
}

// ---------------------------------------------------------------------------------------------
// Words.
// ---------------------------------------------------------------------------------------------

/**
 * True when the part has enough plays of its own to speak of what the user plays then; under that
 * the mix leans on the time of day.
 */
export function playedInPart(info: TimeMixInfo): boolean {
  return info.plays >= OWN_LEANING_PLAYS / 2;
}

/** Recorded answers for the model's wording: language, then signature, then the words. */
export type MixWordAnswers = Readonly<Record<string, Readonly<Record<string, DailyMixWords>>>>;

/** What a recorded answer for the time-of-day mix is keyed by. */
export function timeMixSignature(info: TimeMixInfo): string {
  return ['time', info.part, info.energy ?? '', info.mood ?? ''].join('|');
}

/** "Morning mix"; "Mellow songs you play late at night, with a few you have not played much." */
export function nameTimeMix(info: TimeMixInfo, t: MixTranslate): DailyMixWords {
  const name = t(`dailyMixes.time.name.${info.part}`);
  const feel = info.energy
    ? t(`dailyMixes.energy.${info.energy}`)
    : info.mood
      ? t(`dailyMixes.mood.${info.mood}`)
      : '';
  const when = t(`dailyMixes.time.when.${info.part}`);
  const own = playedInPart(info);
  const description = t(
    `dailyMixes.time.description.${own ? 'played' : 'suited'}${feel ? 'Feel' : ''}`,
    { feel, when },
  );
  return { name, description: description.charAt(0).toUpperCase() + description.slice(1) };
}

/** The words for the time-of-day mix: a recorded answer when there is one, the templates otherwise. */
export function wordsForTimeMix(
  mix: TimeMix,
  t: MixTranslate,
  language: string,
  answers?: MixWordAnswers,
): DailyMixWords {
  return answers?.[language]?.[timeMixSignature(mix.time)] ?? nameTimeMix(mix.time, t);
}

// ---------------------------------------------------------------------------------------------
// Keeping it for the part of the day.
// ---------------------------------------------------------------------------------------------

export interface StoredTimeMix {
  key: string;
  mix: StoredDailyMix;
  time: TimeMixInfo;
}

export function storeTimeMix(mix: TimeMix): StoredTimeMix {
  return {
    key: `${mix.time.day}|${mix.time.part}`,
    mix: {
      id: mix.id,
      label: mix.label,
      trackIds: mix.tracks.map((t) => t.id),
      freshIds: mix.freshIds,
    },
    time: mix.time,
  };
}

/** A kept mix read back for `key`; null when it is for another part of the day or not ours. */
export function restoreTimeMix(
  raw: unknown,
  key: string,
  tracks: readonly Track[],
): TimeMix | null {
  if (!raw || typeof raw !== 'object') return null;
  const stored = raw as Partial<StoredTimeMix>;
  const m = stored.mix;
  if (
    stored.key !== key ||
    !m ||
    !Array.isArray(m.trackIds) ||
    !m.label ||
    !stored.time ||
    !PARTS_OF_DAY.includes(stored.time.part)
  )
    return null;
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const list = m.trackIds.map((id) => byId.get(id)).filter((t): t is Track => !!t);
  if (!list.length) return null;
  const fresh = new Set(Array.isArray(m.freshIds) ? m.freshIds : []);
  const freshIds = list.filter((t) => fresh.has(t.id)).map((t) => t.id);
  return {
    id: TIME_MIX_ID,
    label: { ...m.label, artists: Array.isArray(m.label.artists) ? m.label.artists : [] },
    tracks: list,
    familiar: list.length - freshIds.length,
    fresh: freshIds.length,
    freshIds,
    time: stored.time,
  };
}
