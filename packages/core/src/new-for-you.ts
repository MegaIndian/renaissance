/**
 * "New for you" (F78): one mix a week, new each Monday, of songs the user has not played yet.
 *
 * - From the library: songs never played (by the log or the server) and not favourites, drawn with
 *   a weight for how well they fit what the user likes (language, mood, energy, era, genre,
 *   artist) and a lift for songs added in the last month. At most two per artist.
 * - Not in the library: songs like the user's from the hub's Discover (F88), each with its Deezer
 *   preview and an Add that goes through the usual add and request path. Songs hidden from Discover
 *   are left out, and stay out when hidden during the week.
 *
 * Every draw is seeded by user and week, so the list is the same all week.
 */
import type { DiscoverPick, SongTags } from './hub';
import { DiscoverPick as DiscoverPickSchema, songKey } from './hub';
import {
  DAILY_MIX_WINDOW_DAYS,
  affinities,
  featuresOf,
  hashSeed,
  weightedSample,
} from './daily-mixes';
import type { DailyMixWords, FacetKind, MixTranslate, TrackFeatures } from './daily-mixes';
import type { ListenEvent } from './listening-log';
import { localDay } from './listening-log';
import type { Track } from './models';
import { seededRandom } from './sort';
import type { MixWordAnswers } from './time-mix';

/** The address of the mix's page: `/mix/new`. */
export const NEW_FOR_YOU_ID = 'new';
/** Library songs a week aims for. */
export const NEW_FOR_YOU_LIBRARY = 15;
/** Songs not in the library a week aims for. */
export const NEW_FOR_YOU_CATALOGUE = 10;
/** Discover's best this many are drawn from. */
const CATALOGUE_POOL = 25;
const PER_ARTIST = 2;
const RECENT_DAYS = 30;

const FACETS: readonly FacetKind[] = ['language', 'mood', 'energy', 'decade', 'genre', 'artist'];
const FACET_WEIGHT: Record<FacetKind, number> = {
  language: 1.4,
  mood: 1.2,
  energy: 0.8,
  decade: 0.8,
  genre: 1,
  artist: 1.5,
};

/** The Monday a week starts on, `YYYY-MM-DD` in local time. */
export function weekOf(now: Date): string {
  const d = new Date(now);
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return localDay(d.toISOString());
}

export interface NewForYou {
  /** The Monday the week starts on. */
  week: string;
  library: Track[];
  catalogue: DiscoverPick[];
}

export interface NewForYouInput {
  tracks: readonly Track[];
  events: readonly ListenEvent[];
  tags?: (trackId: string) => SongTags | undefined;
  /** Discover's songs like the user's, best first; empty with no hub. */
  picks: readonly DiscoverPick[];
  /** Discover song ids hidden (Not for me). */
  hidden?: ReadonlySet<string>;
  week: string;
  /** Who it is for (`server:user`). */
  seed: string;
  now?: Date;
}

/** Share of the liked songs' weight per value of each facet. */
function tasteOf(
  liked: ReadonlyArray<readonly [string, number]>,
  features: Map<string, TrackFeatures>,
): Record<FacetKind, Map<string, number>> {
  const out = Object.fromEntries(FACETS.map((f) => [f, new Map<string, number>()])) as Record<
    FacetKind,
    Map<string, number>
  >;
  let total = 0;
  for (const [id, w] of liked) {
    total += w;
    const f = features.get(id) ?? {};
    for (const facet of FACETS) {
      const v = f[facet];
      if (v) out[facet].set(v, (out[facet].get(v) ?? 0) + w);
    }
  }
  if (total > 0)
    for (const facet of FACETS) for (const [k, v] of out[facet]) out[facet].set(k, v / total);
  return out;
}

/** The week's list. Pure and seeded: the same week, user and inputs give the same list. */
export function buildNewForYou(input: NewForYouInput): NewForYou {
  const now = input.now ?? new Date();
  const random = seededRandom(hashSeed(`${input.seed}|${input.week}|new`));
  const features = new Map(input.tracks.map((t) => [t.id, featuresOf(t, input.tags?.(t.id))]));
  const affinity = affinities(input.tracks, input.events, now, DAILY_MIX_WINDOW_DAYS);
  const played = new Set(input.events.map((e) => e.trackId));
  const liked = [...affinity]
    .filter(([, a]) => a.score > 0)
    .map(([id, a]) => [id, a.score] as const);
  const taste = tasteOf(liked, features);
  const fit = (id: string): number => {
    const f = features.get(id) ?? {};
    let score = 0;
    for (const facet of FACETS) {
      const v = f[facet];
      if (v) score += (taste[facet].get(v) ?? 0) * FACET_WEIGHT[facet];
    }
    return score;
  };
  const recent = now.getTime() - RECENT_DAYS * 86_400_000;
  // Built from history: with nothing played yet every song is unplayed and none is "for you", so
  // there is no library part.
  const unplayed = input.events.some((e) => !e.skipped)
    ? input.tracks.filter((t) => !t.isFavorite && t.playCount === 0 && !played.has(t.id))
    : [];
  // Drawn in order of the seeded draw, then kept to two per artist.
  const drawn = weightedSample(
    unplayed,
    (t) => {
      const added = t.dateAdded ? Date.parse(t.dateAdded) : NaN;
      return 0.2 + fit(t.id) + (added >= recent ? 0.5 : 0);
    },
    unplayed.length,
    random,
  );
  const perArtist = new Map<string, number>();
  const library: Track[] = [];
  for (const t of drawn) {
    if (library.length >= NEW_FOR_YOU_LIBRARY) break;
    const who = features.get(t.id)?.artist ?? '';
    const count = perArtist.get(who) ?? 0;
    if (who && count >= PER_ARTIST) continue;
    perArtist.set(who, count + 1);
    library.push(t);
  }

  const hidden = input.hidden ?? new Set<string>();
  const pool = input.picks.filter((p) => !hidden.has(p.song.id)).slice(0, CATALOGUE_POOL);
  const rank = new Map(pool.map((p, i) => [p.song.id, i]));
  // Better ranked songs and ones with a preview are likelier; shown in Discover's order.
  const catalogue = weightedSample(
    pool,
    (p) => (CATALOGUE_POOL - (rank.get(p.song.id) ?? 0)) * (p.song.preview ? 2 : 1),
    NEW_FOR_YOU_CATALOGUE,
    random,
  ).sort((a, b) => (rank.get(a.song.id) ?? 0) - (rank.get(b.song.id) ?? 0));
  return { week: input.week, library, catalogue };
}

// ---------------------------------------------------------------------------------------------
// Words.
// ---------------------------------------------------------------------------------------------

export function newForYouSignature(mix: NewForYou): string {
  return ['new', mix.library.length ? 'library' : '', mix.catalogue.length ? 'catalogue' : ''].join(
    '|',
  );
}

export function nameNewForYou(mix: NewForYou, t: MixTranslate): DailyMixWords {
  const kind = mix.library.length
    ? mix.catalogue.length
      ? 'both'
      : 'library'
    : mix.catalogue.length
      ? 'catalogue'
      : 'library';
  return {
    name: t('dailyMixes.newForYou.name'),
    description: t(`dailyMixes.newForYou.description.${kind}`),
  };
}

export function wordsForNewForYou(
  mix: NewForYou,
  t: MixTranslate,
  language: string,
  answers?: MixWordAnswers,
): DailyMixWords {
  return answers?.[language]?.[newForYouSignature(mix)] ?? nameNewForYou(mix, t);
}

// ---------------------------------------------------------------------------------------------
// Keeping a week: library songs as ids, the others whole (they are not in the library to look up).
// ---------------------------------------------------------------------------------------------

export interface StoredNewForYou {
  week: string;
  libraryIds: string[];
  catalogue: DiscoverPick[];
}

export function storeNewForYou(mix: NewForYou): StoredNewForYou {
  return { week: mix.week, libraryIds: mix.library.map((t) => t.id), catalogue: mix.catalogue };
}

/**
 * A kept week read back: library songs gone from the library are left out, and so are songs hidden
 * since it was built. A song added since moves from the songs to add to the library part. Songs played during the week stay: the list is the same all week. Null when
 * it is another week or not ours.
 */
export function restoreNewForYou(
  raw: unknown,
  week: string,
  tracks: readonly Track[],
  hidden: ReadonlySet<string> = new Set(),
): NewForYou | null {
  if (!raw || typeof raw !== 'object') return null;
  const stored = raw as Partial<StoredNewForYou>;
  if (stored.week !== week || !Array.isArray(stored.libraryIds) || !Array.isArray(stored.catalogue))
    return null;
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const library = stored.libraryIds.map((id) => byId.get(id)).filter((t): t is Track => !!t);
  const inLibrary = new Set(library.map((t) => t.id));
  const byKey = new Map<string, Track>();
  for (const t of tracks) {
    const artist = t.artistName || t.albumArtistName;
    if (artist) byKey.set(songKey(t.title, artist), t);
  }
  const catalogue: DiscoverPick[] = [];
  for (const p of stored.catalogue) {
    const parsed = DiscoverPickSchema.safeParse(p);
    if (!parsed.success) return null;
    const { song } = parsed.data;
    if (hidden.has(song.id)) continue;
    // Added since (or there all along): it moves to the library part, still a song not played yet.
    const here =
      (song.libraryId ? byId.get(song.libraryId) : undefined) ??
      byKey.get(songKey(song.title, song.artist));
    if (here) {
      if (!inLibrary.has(here.id)) library.push(here);
      inLibrary.add(here.id);
    } else catalogue.push(parsed.data);
  }
  return { week, library, catalogue };
}
