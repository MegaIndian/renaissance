/**
 * Smart playlists (F17): a set of rules, a sort and a limit, evaluated against the library the
 * device already holds (F14), so a smart playlist answers at once, works offline and follows every
 * sync. Framework-free; the screens on web and mobile only edit a definition and show the result.
 *
 * Definitions live on the device, per server and user. Jellyfin has no smart playlists to store them
 * in, and the rules run against this device's copy of the library, not on the server. "Save as a
 * normal playlist" writes the current result to Jellyfin as an ordinary playlist.
 */
import { z } from 'zod';

import type { Track } from './models';
import { seededRandom } from './sort';

const DAY_MS = 86_400_000;
/** A calendar day as the user picks it in a date field: `2026-01-31`. */
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

// A plain union: `lastPlayed` has three shapes, which a discriminated union cannot key on.
export const SmartRule = z.union([
  z.object({ field: z.literal('genre'), op: z.enum(['is', 'isNot']), value: z.string() }),
  z.object({
    field: z.literal('year'),
    op: z.literal('between'),
    from: z.number().int().optional(),
    to: z.number().int().optional(),
  }),
  z.object({
    field: z.literal('playCount'),
    op: z.enum(['atLeast', 'atMost']),
    value: z.number().int().nonnegative(),
  }),
  z.object({
    field: z.literal('lastPlayed'),
    op: z.enum(['before', 'after']),
    date: Day,
  }),
  z.object({
    field: z.literal('lastPlayed'),
    op: z.enum(['inLastDays', 'notInLastDays']),
    days: z.number().int().positive(),
  }),
  z.object({ field: z.literal('lastPlayed'), op: z.enum(['never', 'thisYear']) }),
  z.object({ field: z.literal('favorite'), value: z.boolean() }),
  z.object({
    field: z.literal('rating'),
    op: z.literal('atLeast'),
    value: z.number().nonnegative(),
  }),
  z.object({
    field: z.enum(['artist', 'album', 'title']),
    op: z.enum(['contains', 'notContains']),
    value: z.string(),
  }),
  z.object({
    field: z.literal('added'),
    op: z.literal('inLastDays'),
    days: z.number().int().positive(),
  }),
]);
export type SmartRule = z.infer<typeof SmartRule>;
export type SmartField = SmartRule['field'];

export const smartFields: readonly SmartField[] = [
  'genre',
  'year',
  'playCount',
  'lastPlayed',
  'favorite',
  'rating',
  'artist',
  'album',
  'title',
  'added',
];

export const smartSorts = [
  'random',
  'mostPlayed',
  'leastPlayed',
  'recentlyAdded',
  'recentlyPlayed',
  'leastRecentlyPlayed',
  'newest',
  'oldest',
  'title',
  'artist',
] as const;
export type SmartSort = (typeof smartSorts)[number];

export const SmartLimit = z.object({
  by: z.enum(['songs', 'minutes']),
  value: z.number().int().positive(),
});
export type SmartLimit = z.infer<typeof SmartLimit>;

export const SmartPlaylist = z.object({
  id: z.string().min(1),
  name: z.string(),
  /** `all`: a song must match every rule; `any`: one is enough. No rules: every song. */
  match: z.enum(['all', 'any']).default('all'),
  rules: z.array(SmartRule).default([]),
  sort: z.enum(smartSorts).default('random'),
  limit: SmartLimit.optional(),
  /** Picks the random order, and with a limit which songs make it in; "Pick other songs" bumps it. */
  seed: z.number().int().default(1),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type SmartPlaylist = z.infer<typeof SmartPlaylist>;
/** What the editor holds: everything but the bookkeeping. */
export type SmartDefinition = Omit<SmartPlaylist, 'id' | 'createdAt' | 'updatedAt'>;

export interface SmartContext {
  /** The moment "in the last 30 days" and "this year" count from. */
  now: Date;
  /**
   * A song's rating on a 0 to 10 scale, when the server keeps one. The library cache carries none
   * yet, so without this the `rating` rule matches nothing and the editors do not offer it.
   */
  ratingOf?: (track: Track) => number | undefined;
}

function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase();
}

function contains(haystacks: readonly (string | undefined)[], needle: string): boolean {
  const n = fold(needle.trim());
  if (!n) return true;
  return haystacks.some((h) => h !== undefined && fold(h).includes(n));
}

function time(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Midnight at the start of a picked day, or `after` days later, in the device's time zone. Built
 * from the calendar, not by adding hours, so a day when the clocks change is still one day.
 */
function startOfDay(day: string, after = 0): number {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d + after).getTime();
}

/** Whether one song passes one rule. */
export function matchesRule(track: Track, rule: SmartRule, context: SmartContext): boolean {
  const now = context.now.getTime();
  switch (rule.field) {
    case 'genre': {
      const wanted = fold(rule.value.trim());
      const has = wanted ? track.genres.some((g) => fold(g) === wanted) : false;
      return rule.op === 'is' ? has : !has;
    }
    case 'year': {
      if (track.year === undefined) return false;
      return (
        (rule.from === undefined || track.year >= rule.from) &&
        (rule.to === undefined || track.year <= rule.to)
      );
    }
    case 'playCount':
      return rule.op === 'atLeast' ? track.playCount >= rule.value : track.playCount <= rule.value;
    case 'lastPlayed': {
      const last = time(track.lastPlayed);
      const never = last === null || track.playCount === 0;
      switch (rule.op) {
        case 'never':
          return never;
        case 'thisYear':
          return !never && last >= new Date(context.now.getFullYear(), 0, 1).getTime();
        case 'before':
          // A song never played was not played after the day either; "before" keeps it out, so
          // "not played since" lists only songs with a last play to compare.
          return !never && last < startOfDay(rule.date);
        case 'after':
          return !never && last >= startOfDay(rule.date, 1);
        case 'inLastDays':
          return !never && last >= now - rule.days * DAY_MS;
        case 'notInLastDays':
          return never || last < now - rule.days * DAY_MS;
      }
      return false;
    }
    case 'favorite':
      return track.isFavorite === rule.value;
    case 'rating': {
      const rating = context.ratingOf?.(track);
      return rating !== undefined && rating >= rule.value;
    }
    case 'artist': {
      const names = [
        track.artistName,
        track.albumArtistName,
        ...(track.artistCredits ?? []).map((c) => c.name),
      ];
      const has = contains(names, rule.value);
      return rule.op === 'contains' ? has : !has;
    }
    case 'album': {
      const has = contains([track.albumTitle], rule.value);
      return rule.op === 'contains' ? has : !has;
    }
    case 'title': {
      const has = contains([track.title], rule.value);
      return rule.op === 'contains' ? has : !has;
    }
    case 'added': {
      const added = time(track.dateAdded);
      return added !== null && added >= now - rule.days * DAY_MS;
    }
  }
}

/** Whether a song belongs in the playlist before the sort and the limit. */
export function matchesSmart(
  track: Track,
  definition: Pick<SmartDefinition, 'match' | 'rules'>,
  context: SmartContext,
): boolean {
  if (!definition.rules.length) return true;
  return definition.match === 'all'
    ? definition.rules.every((r) => matchesRule(track, r, context))
    : definition.rules.some((r) => matchesRule(track, r, context));
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** Sort songs for a smart playlist; ties fall back to artist, then title, so the order is stable. */
export function sortSmart(tracks: readonly Track[], sort: SmartSort, seed = 1): Track[] {
  const out = [...tracks];
  if (sort === 'random') {
    // Shuffle from a fixed starting order, so the same seed gives the same list whatever order the
    // library arrived in.
    out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const random = seededRandom(seed);
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j] as Track, out[i] as Track];
    }
    return out;
  }
  const t = (v: string | undefined) => time(v) ?? 0;
  const byArtist = (a: Track, b: Track) => collator.compare(a.artistName, b.artistName);
  const byTitle = (a: Track, b: Track) => collator.compare(a.title, b.title);
  const primary: Record<Exclude<SmartSort, 'random'>, (a: Track, b: Track) => number> = {
    mostPlayed: (a, b) => b.playCount - a.playCount || t(b.lastPlayed) - t(a.lastPlayed),
    leastPlayed: (a, b) => a.playCount - b.playCount,
    recentlyAdded: (a, b) => t(b.dateAdded) - t(a.dateAdded),
    recentlyPlayed: (a, b) => t(b.lastPlayed) - t(a.lastPlayed),
    // Never played first: the songs longest without a play.
    leastRecentlyPlayed: (a, b) => t(a.lastPlayed) - t(b.lastPlayed),
    // Songs without a year go last either way.
    newest: (a, b) => (b.year ?? -Infinity) - (a.year ?? -Infinity) || 0,
    oldest: (a, b) => (a.year ?? Infinity) - (b.year ?? Infinity) || 0,
    title: byTitle,
    artist: (a, b) =>
      byArtist(a, b) ||
      collator.compare(a.albumTitle ?? '', b.albumTitle ?? '') ||
      (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
      (a.trackNumber ?? 0) - (b.trackNumber ?? 0),
  };
  const compare = primary[sort];
  out.sort(
    (a, b) =>
      compare(a, b) ||
      0 ||
      byArtist(a, b) ||
      byTitle(a, b) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return out;
}

/**
 * Cut a sorted list to the limit. By minutes it keeps songs in order while they fit, and skips one
 * that would run over, so a long song near the end does not stop shorter ones after it.
 */
export function applySmartLimit(tracks: readonly Track[], limit: SmartLimit | undefined): Track[] {
  if (!limit) return [...tracks];
  if (limit.by === 'songs') return tracks.slice(0, limit.value);
  const budget = limit.value * 60;
  const out: Track[] = [];
  let total = 0;
  for (const track of tracks) {
    if (total + track.duration > budget) continue;
    total += track.duration;
    out.push(track);
  }
  return out;
}

/** The playlist's songs: filter, sort, limit. */
export function evaluateSmartPlaylist(
  definition: SmartDefinition,
  tracks: readonly Track[],
  context: SmartContext,
): Track[] {
  const matched = tracks.filter((track) => matchesSmart(track, definition, context));
  return applySmartLimit(sortSmart(matched, definition.sort, definition.seed), definition.limit);
}

/** A rule the editor can add for a field: sensible values the user then changes. */
export function defaultRule(
  field: SmartField,
  now: Date,
  genres: readonly string[] = [],
): SmartRule {
  const year = now.getFullYear();
  switch (field) {
    case 'genre':
      return { field, op: 'is', value: genres[0] ?? '' };
    case 'year':
      return { field, op: 'between', from: year - 10, to: year };
    case 'playCount':
      return { field, op: 'atLeast', value: 1 };
    case 'lastPlayed':
      return { field, op: 'notInLastDays', days: 90 };
    case 'favorite':
      return { field, value: true };
    case 'rating':
      return { field, op: 'atLeast', value: 8 };
    case 'artist':
    case 'album':
    case 'title':
      return { field, op: 'contains', value: '' };
    case 'added':
      return { field, op: 'inLastDays', days: 30 };
  }
}

export const smartPresetKeys = ['mostPlayedThisYear', 'neverPlayed', 'recentFavorites'] as const;
export type SmartPresetKey = (typeof smartPresetKeys)[number];

/**
 * The ready-made playlists simple mode offers; the name is the screen's to translate. Jellyfin keeps
 * one play count per song for all time, so "Most played this year" is the songs played this year,
 * ranked by that count.
 */
export function smartPreset(key: SmartPresetKey): Omit<SmartDefinition, 'name'> {
  switch (key) {
    case 'mostPlayedThisYear':
      return {
        match: 'all',
        rules: [
          { field: 'lastPlayed', op: 'thisYear' },
          { field: 'playCount', op: 'atLeast', value: 1 },
        ],
        sort: 'mostPlayed',
        limit: { by: 'songs', value: 50 },
        seed: 1,
      };
    case 'neverPlayed':
      return {
        match: 'all',
        rules: [{ field: 'lastPlayed', op: 'never' }],
        sort: 'random',
        limit: { by: 'songs', value: 100 },
        seed: 1,
      };
    case 'recentFavorites':
      return {
        match: 'all',
        rules: [
          { field: 'favorite', value: true },
          { field: 'added', op: 'inLastDays', days: 90 },
        ],
        sort: 'recentlyAdded',
        seed: 1,
      };
  }
}

/** A blank definition for "New smart playlist". */
export function emptySmartDefinition(name = ''): SmartDefinition {
  return {
    name,
    match: 'all',
    rules: [{ field: 'favorite', value: true }],
    sort: 'random',
    seed: 1,
  };
}

/**
 * The saved list, read from storage. One broken entry (an older version, a hand edit) is dropped,
 * not the whole list.
 */
export function parseSmartPlaylists(raw: unknown): SmartPlaylist[] {
  if (!Array.isArray(raw)) return [];
  const out: SmartPlaylist[] = [];
  for (const item of raw) {
    const parsed = SmartPlaylist.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

/** A copy under a new id and name, with fresh times. */
export function duplicateSmartPlaylist(
  playlist: SmartPlaylist,
  id: string,
  name: string,
  now: Date,
): SmartPlaylist {
  const at = now.toISOString();
  return { ...structuredClone(playlist), id, name, createdAt: at, updatedAt: at };
}

/** Whether the editor's draft can be saved: a name, and every rule filled in. */
export function isCompleteRule(rule: SmartRule): boolean {
  switch (rule.field) {
    case 'genre':
    case 'artist':
    case 'album':
    case 'title':
      return rule.value.trim().length > 0;
    case 'year':
      return (
        (rule.from !== undefined || rule.to !== undefined) &&
        (rule.from === undefined || rule.to === undefined || rule.from <= rule.to)
      );
    default:
      return true;
  }
}
