/**
 * Daily mixes (F42): up to six mixes a day, built on the device from the listening log (F47) and
 * favourites plus the hub's mood and energy tags (F77), each named and described in words.
 *
 * - Every library song gets features: artist, decade, language (from its genres or the script of
 *   its title), genre, the hub's strongest mood word and an energy band.
 * - Recent plays and favourites give each song an affinity: plays count, newer plays count more,
 *   favourites add, and skips take away (a song skipped more than it is played drops out).
 * - The songs the user likes are grouped by the facet values they share most (a language, a mood,
 *   an energy band, a decade, a genre or an artist's neighbourhood), each group distinct from the
 *   ones chosen before it; up to six groups.
 * - Each group fills to about 40 songs from the library: mostly familiar ones, about a third less
 *   played ones whose features match the group. A song is in one mix a day at most.
 * - Every pick is drawn with a seeded random number generator, so the same day, user and inputs
 *   give the same mixes, and tomorrow gives a fresh draw.
 *
 * Names and descriptions come from templates over the group's dominant features (`nameDailyMix`):
 * "Mellow 90s Hindi", "High-energy workout". A `DailyMixNamer` (the model's wording, F78, or its
 * recorded answers) can stand in for them; when it has no answer the templates are used.
 */
import type { TFunction } from 'i18next';

import type { MoodWord, SongTags } from './hub';
import type { ListenEvent } from './listening-log';
import type { Track } from './models';
import { decadeOf } from './mood';
import { seededRandom } from './sort';

export const DAILY_MIX_MAX = 6;
/** Songs a mix aims for; fewer when the library cannot give that many matching songs. */
export const DAILY_MIX_TARGET = 40;
export const DAILY_MIX_LIMIT = 50;
/** A mix shorter than this takes more less played songs, up to as many as its familiar ones. */
export const DAILY_MIX_SHORT = 25;
/** Under this many songs a mix is not offered: the tiny libraries still get one or two. */
export const DAILY_MIX_MIN = 8;
/** Share of a mix given to less played songs with matching features. */
export const DAILY_MIX_FRESH_SHARE = 0.3;
/** Plays older than this are not read. */
export const DAILY_MIX_WINDOW_DAYS = 90;
/** A play this old counts half as much as one today. */
const HALF_LIFE_DAYS = 21;
const FAVORITE_WEIGHT = 3;
/** A skip takes away this much of a play. */
const SKIP_WEIGHT = 0.75;
/** A group needs this many liked songs behind it. */
const MIN_SEEDS = 2;
/** Two groups sharing more than this share of their songs are the same mix. */
const MAX_OVERLAP = 0.6;
/** A facet holding at least this share of a group's weight is part of its name. */
const DOMINANT = 0.5;
/** A library song must score at least this against a group to be one of its less played picks. */
const FRESH_MIN_SCORE = 1;

export type EnergyBand = 'low' | 'mid' | 'high';
export type FacetKind = 'language' | 'mood' | 'energy' | 'decade' | 'genre' | 'artist';
/** Facets in the order a tie is settled: what the name leads with. */
const FACET_ORDER: readonly FacetKind[] = [
  'language',
  'mood',
  'energy',
  'decade',
  'genre',
  'artist',
];
/** How much sharing each facet makes two songs alike. */
const FACET_WEIGHT: Record<FacetKind, number> = {
  language: 1.4,
  mood: 1.2,
  energy: 0.8,
  decade: 0.8,
  genre: 1,
  artist: 1.5,
};

/** Languages the templates name. */
export const MIX_LANGUAGES = [
  'hi',
  'gu',
  'pa',
  'ta',
  'te',
  'mr',
  'bn',
  'ur',
  'ml',
  'kn',
  'es',
  'pt',
  'fr',
  'de',
  'it',
  'ko',
  'ja',
  'zh',
  'ar',
  'en',
] as const;
export type MixLanguage = (typeof MIX_LANGUAGES)[number];

/** A genre word that names the language (Jellyfin genres as the tagger left them, lower case). */
const LANGUAGE_GENRES: Record<string, MixLanguage> = {
  hindi: 'hi',
  bollywood: 'hi',
  filmi: 'hi',
  ghazal: 'ur',
  qawwali: 'ur',
  urdu: 'ur',
  gujarati: 'gu',
  garba: 'gu',
  punjabi: 'pa',
  bhangra: 'pa',
  tamil: 'ta',
  kollywood: 'ta',
  telugu: 'te',
  tollywood: 'te',
  marathi: 'mr',
  bengali: 'bn',
  malayalam: 'ml',
  kannada: 'kn',
  spanish: 'es',
  latin: 'es',
  reggaeton: 'es',
  'latin pop': 'es',
  portuguese: 'pt',
  mpb: 'pt',
  'bossa nova': 'pt',
  french: 'fr',
  chanson: 'fr',
  german: 'de',
  italian: 'it',
  'k-pop': 'ko',
  kpop: 'ko',
  korean: 'ko',
  'j-pop': 'ja',
  jpop: 'ja',
  japanese: 'ja',
  anime: 'ja',
  'c-pop': 'zh',
  mandopop: 'zh',
  cantopop: 'zh',
  chinese: 'zh',
  arabic: 'ar',
};

/**
 * Unicode blocks that name the language of a title (first match wins). Only scripts one language
 * mostly uses: Han (Chinese or Japanese) and Arabic (Arabic, Urdu or Persian) say nothing alone.
 * Devanagari is read as Hindi, which is what most Devanagari song titles in a library are.
 */
const SCRIPTS: ReadonlyArray<readonly [RegExp, MixLanguage]> = [
  [/[઀-૿]/, 'gu'],
  [/[ऀ-ॿ]/, 'hi'],
  [/[਀-੿]/, 'pa'],
  [/[஀-௿]/, 'ta'],
  [/[ఀ-౿]/, 'te'],
  [/[ঀ-৿]/, 'bn'],
  [/[ഀ-ൿ]/, 'ml'],
  [/[ಀ-೿]/, 'kn'],
  [/[가-힯]/, 'ko'],
  [/[぀-ヿ]/, 'ja'],
];

/** The language of a song when its genres or the script of its title say; never guessed. */
export function languageOf(track: Pick<Track, 'genres' | 'title'>): MixLanguage | undefined {
  for (const genre of track.genres) {
    const lower = genre.trim().toLowerCase();
    const direct = LANGUAGE_GENRES[lower];
    if (direct) return direct;
    for (const word of lower.split(/[\s/,&-]+/)) {
      const hit = LANGUAGE_GENRES[word];
      if (hit) return hit;
    }
  }
  for (const [pattern, language] of SCRIPTS) if (pattern.test(track.title)) return language;
  return undefined;
}

export function energyBand(energy: number | null | undefined): EnergyBand | undefined {
  if (energy === null || energy === undefined) return undefined;
  return energy < 0.4 ? 'low' : energy < 0.7 ? 'mid' : 'high';
}

/** A song's features, each a string so they can be counted alike. */
export type TrackFeatures = Partial<Record<FacetKind, string>>;

/** Lower case, trimmed: the key two spellings of a genre or an artist share. */
const fold = (value: string): string => value.trim().toLowerCase();

export function featuresOf(track: Track, tags: SongTags | undefined): TrackFeatures {
  const out: TrackFeatures = {};
  const language = languageOf(track);
  if (language) out.language = language;
  const mood = tags?.moods[0];
  if (mood) out.mood = mood;
  const energy = energyBand(tags?.energy);
  if (energy) out.energy = energy;
  const decade = decadeOf(track.year);
  if (decade) out.decade = String(decade);
  // A genre that only names the language says nothing more.
  const genre = track.genres.map(fold).find((g) => g && !LANGUAGE_GENRES[g]);
  if (genre) out.genre = genre;
  const artist = track.artistIds[0] ?? (track.artistName ? fold(track.artistName) : '');
  if (artist) out.artist = artist;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Seeded randomness: the same seed gives the same mixes.
// ---------------------------------------------------------------------------------------------

/** FNV-1a: a string to a 32-bit seed. */
export function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A copy in a seeded random order (Fisher-Yates). */
export function seededShuffle<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * `count` items drawn without replacement, an item's chance growing with its weight
 * (Efraimidis-Spirakis: the largest `u^(1/w)` win). Weights at or under zero are never drawn.
 */
export function weightedSample<T>(
  items: readonly T[],
  weightOf: (item: T) => number,
  count: number,
  random: () => number,
): T[] {
  return items
    .map((item) => ({ item, w: weightOf(item), u: random() }))
    .filter((x) => x.w > 0)
    .map((x) => ({ item: x.item, key: Math.log(Math.max(x.u, 1e-12)) / x.w }))
    .sort((a, b) => b.key - a.key)
    .slice(0, Math.max(0, count))
    .map((x) => x.item);
}

// ---------------------------------------------------------------------------------------------
// Affinity: what the user likes, from recent plays, skips and favourites.
// ---------------------------------------------------------------------------------------------

export interface TrackAffinity {
  /** Weighted plays minus skips, plus the favourite bonus; under zero for a song mostly skipped. */
  score: number;
  plays: number;
  skips: number;
}

/** Each song's affinity from the plays in the window and the favourites in the library. */
export function affinities(
  tracks: readonly Track[],
  events: readonly ListenEvent[],
  now: Date,
  windowDays = DAILY_MIX_WINDOW_DAYS,
): Map<string, TrackAffinity> {
  const out = new Map<string, TrackAffinity>();
  const from = now.getTime() - windowDays * 86_400_000;
  const get = (id: string): TrackAffinity => {
    let a = out.get(id);
    if (!a) {
      a = { score: 0, plays: 0, skips: 0 };
      out.set(id, a);
    }
    return a;
  };
  for (const event of events) {
    const at = Date.parse(event.at);
    if (!(at >= from) || at > now.getTime()) continue;
    const decay = 0.5 ** ((now.getTime() - at) / (HALF_LIFE_DAYS * 86_400_000));
    const a = get(event.trackId);
    if (event.skipped) {
      a.skips += 1;
      a.score -= SKIP_WEIGHT * decay;
    } else {
      a.plays += 1;
      a.score += (event.completed ? 1 : 0.6) * decay;
    }
  }
  for (const track of tracks) if (track.isFavorite) get(track.id).score += FAVORITE_WEIGHT;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Groups and mixes.
// ---------------------------------------------------------------------------------------------

/** What a mix is about: the facet that made it and the features most of its songs share. */
export interface DailyMixLabel {
  /** The facet that started the group. */
  facet: FacetKind;
  language?: MixLanguage;
  mood?: MoodWord;
  energy?: EnergyBand;
  decade?: number;
  genre?: string;
  /** The artist the group grew around (a facet `artist` group) or the most liked one in it. */
  artist?: string;
  /** Up to three artists the mix leans on, most liked first, for the description. */
  artists: string[];
}

export interface DailyMix {
  /** `1` to `6` within the day: what the page's address names. */
  id: string;
  label: DailyMixLabel;
  tracks: Track[];
  /** Songs the user already plays or keeps as favourites. */
  familiar: number;
  /** Less played songs added because their features match. */
  fresh: number;
  /** The ids of the less played songs, for advanced mode. */
  freshIds: string[];
}

export interface DailyMixInput {
  tracks: readonly Track[];
  events: readonly ListenEvent[];
  /** The hub's mood and energy for a song (F77), when it has tagged it. */
  tags?: (trackId: string) => SongTags | undefined;
  /** The day the mixes are for, `YYYY-MM-DD`; with `seed` it fixes every random draw. */
  day: string;
  /** Who the mixes are for (`server:user`), so two people on one device get their own. */
  seed: string;
  /** The instant plays are read up to; the end of `day` when left out. */
  now?: Date;
}

interface Group {
  facet: FacetKind;
  value: string;
  seeds: string[];
  weight: number;
}

type FeatureMap = Map<string, TrackFeatures>;

/** Share of the group's weight per value of each facet. */
type Profile = Record<FacetKind, Map<string, number>>;

function profileOf(
  ids: readonly string[],
  features: FeatureMap,
  weightOf: (id: string) => number,
): Profile {
  const profile = Object.fromEntries(
    FACET_ORDER.map((f) => [f, new Map<string, number>()]),
  ) as Profile;
  let total = 0;
  for (const id of ids) {
    const w = weightOf(id);
    total += w;
    const f = features.get(id) ?? {};
    for (const facet of FACET_ORDER) {
      const v = f[facet];
      if (v) profile[facet].set(v, (profile[facet].get(v) ?? 0) + w);
    }
  }
  if (total > 0)
    for (const facet of FACET_ORDER)
      for (const [k, v] of profile[facet]) profile[facet].set(k, v / total);
  return profile;
}

/** How well a song fits a group: the share of the group sharing each of its features, weighted. */
function fit(features: TrackFeatures, profile: Profile): number {
  let score = 0;
  for (const facet of FACET_ORDER) {
    const v = features[facet];
    if (v) score += (profile[facet].get(v) ?? 0) * FACET_WEIGHT[facet] * 2;
  }
  return score;
}

function dominant(profile: Profile, facet: FacetKind): string | undefined {
  let best: [string, number] | undefined;
  for (const entry of profile[facet])
    if (!best || entry[1] > best[1] || (entry[1] === best[1] && entry[0] < best[0])) best = entry;
  return best && best[1] >= DOMINANT ? best[0] : undefined;
}

function overlap(a: readonly string[], b: readonly string[]): number {
  const set = new Set(a);
  const shared = b.filter((x) => set.has(x)).length;
  return shared / Math.min(a.length, b.length);
}

/** The groups the liked songs fall into, strongest first, each distinct from the ones before. */
function groupsOf(
  seeds: readonly string[],
  features: FeatureMap,
  weight: (id: string) => number,
): Group[] {
  const byValue = new Map<string, Group>();
  for (const id of seeds) {
    const f = features.get(id) ?? {};
    for (const facet of FACET_ORDER) {
      const value = f[facet];
      if (!value) continue;
      const key = `${facet}:${value}`;
      let group = byValue.get(key);
      if (!group) {
        group = { facet, value, seeds: [], weight: 0 };
        byValue.set(key, group);
      }
      group.seeds.push(id);
      group.weight += weight(id) * FACET_WEIGHT[facet];
    }
  }
  const ranked = [...byValue.values()]
    .filter((g) => g.seeds.length >= MIN_SEEDS)
    .sort(
      (a, b) =>
        b.weight - a.weight ||
        FACET_ORDER.indexOf(a.facet) - FACET_ORDER.indexOf(b.facet) ||
        (a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
    );
  const chosen: Group[] = [];
  for (const group of ranked) {
    if (chosen.length >= DAILY_MIX_MAX) break;
    if (chosen.some((c) => overlap(c.seeds, group.seeds) > MAX_OVERLAP)) continue;
    chosen.push(group);
  }
  return chosen;
}

function labelOf(group: Group, profile: Profile, artists: string[]): DailyMixLabel {
  const label: DailyMixLabel = { facet: group.facet, artists };
  const pick = (facet: FacetKind): string | undefined =>
    group.facet === facet ? group.value : dominant(profile, facet);
  const language = pick('language');
  if (language) label.language = language as MixLanguage;
  const mood = pick('mood');
  if (mood) label.mood = mood as MoodWord;
  const energy = pick('energy');
  if (energy) label.energy = energy as EnergyBand;
  const decade = pick('decade');
  if (decade) label.decade = Number(decade);
  const genre = pick('genre');
  if (genre) label.genre = genre;
  // Every song in an artist's group is by that artist, so the most liked name is theirs.
  const lead = artists[0];
  if (lead) label.artist = lead;
  return label;
}

/**
 * The day's mixes: up to six, each about 40 songs (25 to 50 when the library has them), mostly
 * familiar songs with about a third less played ones whose features match; no song in two mixes.
 * Pure and seeded: the same input gives the same mixes.
 */
export function buildDailyMixes(input: DailyMixInput): DailyMix[] {
  const now = input.now ?? new Date(`${input.day}T23:59:59.999`);
  const random = seededRandom(hashSeed(`${input.seed}|${input.day}`));
  const byId = new Map(input.tracks.map((t) => [t.id, t]));
  const features: FeatureMap = new Map(
    input.tracks.map((t) => [t.id, featuresOf(t, input.tags?.(t.id))]),
  );
  const affinity = affinities(input.tracks, input.events, now);
  const liked = [...affinity]
    .filter(([id, a]) => a.score > 0 && byId.has(id))
    .sort((a, b) => b[1].score - a[1].score || (a[0] < b[0] ? -1 : 1))
    .map(([id]) => id);
  if (!liked.length) return [];
  const weight = (id: string): number => Math.max(affinity.get(id)?.score ?? 0, 0);
  const groups = groupsOf(liked, features, weight);

  // A song is familiar when the log or the server says it is played or it is a favourite; one the
  // log scores at or under zero (skipped as much as played, or more) is never added, as familiar or
  // as new.
  const familiarity = (track: Track): number => {
    const a = affinity.get(track.id);
    if (a && a.score <= 0) return -1;
    if (a && a.score > 0) return a.score;
    if (track.isFavorite) return FAVORITE_WEIGHT;
    return track.playCount >= 3 ? Math.log2(track.playCount) / 4 : 0;
  };

  const used = new Set<string>();
  const mixes: DailyMix[] = [];
  for (const group of groups) {
    const profile = profileOf(group.seeds, features, weight);
    const matches = (track: Track): boolean => {
      const f = features.get(track.id) ?? {};
      if (group.facet === 'artist')
        return f.artist === group.value || fit(f, profile) >= FRESH_MIN_SCORE * 1.5;
      return f[group.facet] === group.value;
    };
    const pool = input.tracks.filter((t) => !used.has(t.id) && matches(t));
    const familiarPool = pool.filter((t) => familiarity(t) > 0);
    const freshPool = pool.filter(
      (t) =>
        familiarity(t) === 0 &&
        t.playCount <= 2 &&
        fit(features.get(t.id) ?? {}, profile) >= FRESH_MIN_SCORE,
    );
    const freshTarget = Math.min(
      freshPool.length,
      Math.round(DAILY_MIX_TARGET * DAILY_MIX_FRESH_SHARE),
    );
    const familiarPicks = weightedSample(
      familiarPool,
      (t) => familiarity(t) * (1 + fit(features.get(t.id) ?? {}, profile)),
      DAILY_MIX_TARGET - freshTarget,
      random,
    );
    // About a third less played songs, never more than the familiar ones; a few more when that
    // brings a short mix up to DAILY_MIX_SHORT.
    const freshCount = Math.min(
      freshPool.length,
      DAILY_MIX_LIMIT - familiarPicks.length,
      Math.max(
        Math.round((familiarPicks.length * DAILY_MIX_FRESH_SHARE) / (1 - DAILY_MIX_FRESH_SHARE)),
        Math.min(familiarPicks.length, DAILY_MIX_SHORT - familiarPicks.length),
      ),
    );
    const freshPicks = weightedSample(
      freshPool,
      (t) => fit(features.get(t.id) ?? {}, profile),
      freshCount,
      random,
    );
    if (familiarPicks.length + freshPicks.length < DAILY_MIX_MIN || !familiarPicks.length) continue;
    // Familiar songs open the mix; the new ones are spread through the rest.
    const ordered = seededShuffle(familiarPicks, random);
    const opening = Math.min(3, ordered.length);
    const rest = seededShuffle([...ordered.slice(opening), ...freshPicks], random);
    const tracks = [...ordered.slice(0, opening), ...rest];
    for (const t of tracks) used.add(t.id);
    const artistWeight = new Map<string, number>();
    for (const id of group.seeds) {
      const name = byId.get(id)?.artistName;
      if (name) artistWeight.set(name, (artistWeight.get(name) ?? 0) + weight(id));
    }
    const artists = [...artistWeight]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 3)
      .map(([name]) => name);
    mixes.push({
      id: String(mixes.length + 1),
      label: labelOf(group, profile, artists),
      tracks,
      familiar: familiarPicks.length,
      fresh: freshPicks.length,
      freshIds: freshPicks.map((t) => t.id),
    });
  }
  return mixes;
}

// ---------------------------------------------------------------------------------------------
// Names and descriptions in words.
// ---------------------------------------------------------------------------------------------

/** The translate function the templates need: i18next's `t`, or a stand-in in tests. */
export type MixTranslate = TFunction;

export interface DailyMixWords {
  name: string;
  description: string;
}

/**
 * Words for a mix from somewhere other than the templates: the model (F78) or its recorded answers.
 * `undefined` means no answer, and the templates are used.
 */
export interface DailyMixNamer {
  name(mix: DailyMix, language: string): DailyMixWords | undefined;
}

/** What a recorded answer is keyed by: the label's features, the same whatever songs were drawn. */
export function dailyMixSignature(label: DailyMixLabel): string {
  return [
    label.facet,
    label.language ?? '',
    label.mood ?? '',
    label.energy ?? '',
    label.decade ?? '',
    label.genre ?? '',
    label.facet === 'artist' ? (label.artist ?? '') : '',
  ].join('|');
}

/**
 * The recorded-answers mode for the model's wording (F78): answers keyed by language and
 * `dailyMixSignature`, replayed without a model call. Only the hook exists; nothing records yet.
 */
export function recordedMixNamer(
  answers: Readonly<Record<string, Readonly<Record<string, DailyMixWords>>>>,
): DailyMixNamer {
  return {
    name: (mix, language) => answers[language]?.[dailyMixSignature(mix.label)],
  };
}

/** "90s", "2000s": figures stay in Latin letters in every language. */
export function decadeLabel(decade: number): string {
  return decade < 2000 ? `${String(decade % 100).padStart(2, '0')}s` : `${decade}s`;
}

const titleCase = (text: string): string =>
  text.replace(/(^|[\s/-])(\p{L})/gu, (_, sep: string, ch: string) => sep + ch.toUpperCase());

/**
 * The template name and description for a mix: "Mellow 90s Hindi", "High-energy workout". The feel
 * comes from the energy band (or the mood when there is no energy), the era from the decade, and the
 * kind from the language, else the genre, else the mood, else the artist.
 */
export function nameDailyMix(label: DailyMixLabel, t: MixTranslate): DailyMixWords {
  const feel = label.energy
    ? t(`dailyMixes.energy.${label.energy}`)
    : label.mood && (label.language || label.genre)
      ? t(`dailyMixes.mood.${label.mood}`)
      : '';
  const era = label.decade ? decadeLabel(label.decade) : '';
  const kind = label.language
    ? t(`dailyMixes.language.${label.language}`)
    : label.genre
      ? titleCase(label.genre)
      : label.mood
        ? t(`dailyMixes.kind.${label.mood}`)
        : '';
  let name: string;
  if (label.facet === 'artist' && label.artist) {
    name = t('dailyMixes.name.artist', { artist: label.artist });
  } else if (kind || feel || era) {
    const parts = `${feel ? 'Feel' : ''}${era ? 'Era' : ''}${kind ? 'Kind' : ''}`;
    name = t(`dailyMixes.name.with${parts}`, { feel, era, kind });
  } else {
    name = t('dailyMixes.name.plain');
  }
  const artists = label.artists.join(', ');
  const description = artists
    ? t('dailyMixes.description.artists', { artists })
    : t('dailyMixes.description.plain');
  return { name: name.charAt(0).toUpperCase() + name.slice(1), description };
}

/** The words for a mix: the namer's answer when it has one, the templates otherwise. */
export function wordsForDailyMix(
  mix: DailyMix,
  t: MixTranslate,
  language: string,
  namer?: DailyMixNamer,
): DailyMixWords {
  return namer?.name(mix, language) ?? nameDailyMix(mix.label, t);
}

// ---------------------------------------------------------------------------------------------
// Keeping a day's mixes: stored as ids, read back against the library.
// ---------------------------------------------------------------------------------------------

export interface StoredDailyMix {
  id: string;
  label: DailyMixLabel;
  trackIds: string[];
  freshIds: string[];
}

export interface StoredDailyMixes {
  day: string;
  mixes: StoredDailyMix[];
}

export function storeDailyMixes(day: string, mixes: readonly DailyMix[]): StoredDailyMixes {
  return {
    day,
    mixes: mixes.map((m) => ({
      id: m.id,
      label: m.label,
      trackIds: m.tracks.map((t) => t.id),
      freshIds: m.freshIds,
    })),
  };
}

/**
 * A stored day read back against the library: songs gone from the library are left out, and a mix
 * left with none is dropped. `null` when the stored day is not `day` or the value is not ours.
 */
export function restoreDailyMixes(
  raw: unknown,
  day: string,
  tracks: readonly Track[],
): DailyMix[] | null {
  if (!raw || typeof raw !== 'object') return null;
  const stored = raw as Partial<StoredDailyMixes>;
  if (stored.day !== day || !Array.isArray(stored.mixes)) return null;
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const out: DailyMix[] = [];
  for (const m of stored.mixes as Partial<StoredDailyMix>[]) {
    if (
      !m ||
      typeof m.id !== 'string' ||
      !Array.isArray(m.trackIds) ||
      !m.label ||
      typeof m.label !== 'object'
    )
      return null;
    const fresh = new Set(Array.isArray(m.freshIds) ? m.freshIds : []);
    const list = m.trackIds.map((id) => byId.get(id)).filter((t): t is Track => !!t);
    if (!list.length) continue;
    const freshIds = list.filter((t) => fresh.has(t.id)).map((t) => t.id);
    out.push({
      id: m.id,
      label: { ...m.label, artists: Array.isArray(m.label.artists) ? m.label.artists : [] },
      tracks: list,
      familiar: list.length - freshIds.length,
      fresh: freshIds.length,
      freshIds,
    });
  }
  return out;
}
