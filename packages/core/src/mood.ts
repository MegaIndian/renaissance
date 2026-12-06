/**
 * Session mood (Sahil, 2026-12-05: "if I'm skipping certain songs at that time or I'm liking songs at that
 * time, I want it to keep that kind of vibe going ... indicate, hey, I'm in a mood right now"). A pure model
 * of what this listening session wants, built from what happens in it:
 *
 * - a song liked (+4), played through (+1.5), or picked as "the vibe" (+5) pulls toward its artist, genres,
 *   decade and album;
 * - a song skipped early (-2.5) pushes away from them;
 * - chips the user taps (a mood word, a genre or a decade) pull hard toward it; the hub's mood words
 *   and energy for each song (F77) count when it has them.
 *
 * Every library song is scored against that, plus a boost for songs the server's own instant mix (Jellyfin
 * InstantMix) put next to a liked or chosen song. Nothing here needs the hub or the network; the web layer
 * feeds it events and asks it for the next few songs. A session ends after 45 minutes with no music.
 */
import type { SongTags } from './hub';
import type { Track } from './models';

/** The hub's mood and energy for a song (F77), when it has tagged it. */
export type MoodTagLookup = (trackId: string) => SongTags | undefined;

export type MoodEventKind = 'like' | 'unlike' | 'complete' | 'partial' | 'skip' | 'seed';

export interface MoodSignal {
  trackId: string;
  kind: MoodEventKind;
  /** Snapshot of what the song is, so the session works even if the library changes. */
  artist: string;
  genres: string[];
  decade?: number;
  albumId?: string;
  /** The hub's mood words and energy for the song when it was noted (F77). */
  moods?: string[];
  energy?: number;
  at: number;
}

export interface MoodChips {
  genres: string[];
  decades: number[];
  /** Mood words chosen outright ("chill", "sad"); absent in sessions saved before F77. */
  moods?: string[];
}

export interface MoodSession {
  startedAt: number;
  lastAt: number;
  signals: MoodSignal[];
  chips: MoodChips;
  /** Song id to boost, from the server's instant mix around liked and chosen songs. */
  related: Record<string, number>;
}

export const MOOD_IDLE_MS = 45 * 60_000;
export const MOOD_SIGNALS_MAX = 120;
/** Under this many seconds and under half the song, moving on counts as a skip. */
export const SKIP_SECONDS = 30;

const WEIGHT: Record<MoodEventKind, number> = {
  seed: 5,
  like: 4,
  complete: 1.5,
  partial: 0.4,
  skip: -2.5,
  unlike: -2,
};

/** How much one signal counts toward each feature of a song. */
const FEATURE = { artist: 1, genre: 0.7, decade: 0.35, album: 0.5, mood: 0.9 } as const;
const CHIP_MOOD = 4;
/** How far apart in energy two songs can be before it counts against: a full point at the same energy. */
const ENERGY_WEIGHT = 1.5;
const CHIP_GENRE = 4;
const CHIP_DECADE = 2.5;

export function emptyMoodSession(now: number): MoodSession {
  return {
    startedAt: now,
    lastAt: now,
    signals: [],
    chips: { genres: [], decades: [] },
    related: {},
  };
}

/** The session to keep using: a fresh one once the last music was 45 minutes ago. */
export function liveMoodSession(session: MoodSession | null | undefined, now: number): MoodSession {
  if (!session || now - session.lastAt > MOOD_IDLE_MS) return emptyMoodSession(now);
  return session;
}

/** "Drake, Future", "Drake feat. X": the first named artist. Linear: no `\s*` around separators. */
export const firstArtist = (name: string): string =>
  (name.split(/,|&|;| feat\.? | ft\.? | x /i)[0] ?? name).trim();

export const moodArtistKey = (track: Pick<Track, 'artistName' | 'albumArtistName'>): string =>
  firstArtist(track.artistName || track.albumArtistName || '').toLowerCase();

const genreKey = (g: string): string => g.trim().toLowerCase();
export const decadeOf = (year: number | undefined): number | undefined =>
  year && year > 1000 ? Math.floor(year / 10) * 10 : undefined;

/** How a song that stopped being current was treated: played through, skipped or neither. */
export function classifyEnd(
  position: number,
  duration: number,
  endedNaturally: boolean,
): 'complete' | 'skip' | 'partial' {
  if (endedNaturally) return 'complete';
  // The last ten seconds count as played through only past half the song: an 8-second interlude
  // skipped at second 1 is a skip.
  if (
    duration > 0 &&
    (position >= duration * 0.85 || (duration - position < 10 && position >= duration / 2))
  )
    return 'complete';
  if (position < SKIP_SECONDS && (duration <= 0 || position < duration / 2)) return 'skip';
  return 'partial';
}

export function noteMood(
  session: MoodSession,
  track: Track,
  kind: MoodEventKind,
  now: number,
  tags?: SongTags,
): MoodSession {
  const signal: MoodSignal = {
    trackId: track.id,
    kind,
    artist: moodArtistKey(track),
    genres: track.genres.map(genreKey),
    at: now,
  };
  const decade = decadeOf(track.year);
  if (decade !== undefined) signal.decade = decade;
  if (track.albumId) signal.albumId = track.albumId;
  if (tags?.moods.length) signal.moods = [...tags.moods];
  if (tags && tags.energy !== null) signal.energy = tags.energy;
  // An unlike takes the like back rather than stacking on top of it.
  const signals =
    kind === 'unlike'
      ? session.signals.filter((s) => !(s.trackId === track.id && s.kind === 'like'))
      : session.signals;
  const tookBack = kind === 'unlike' && signals.length !== session.signals.length;
  return {
    ...session,
    lastAt: now,
    signals: (tookBack ? signals : [...signals, signal]).slice(-MOOD_SIGNALS_MAX),
  };
}

export function setMoodChips(session: MoodSession, chips: MoodChips, now: number): MoodSession {
  return {
    ...session,
    lastAt: now,
    chips: {
      genres: chips.genres.map(genreKey),
      decades: [...chips.decades],
      moods: [...(chips.moods ?? [])],
    },
  };
}

/** Songs the server mixed around a liked or chosen song; earlier in its mix counts more. */
export function addRelated(
  session: MoodSession,
  ids: readonly string[],
  weight: number,
): MoodSession {
  const related = { ...session.related };
  ids.forEach((id, i) => {
    related[id] = Math.min(
      6,
      (related[id] ?? 0) + weight * (1 - (0.5 * i) / Math.max(1, ids.length)),
    );
  });
  return { ...session, related };
}

export interface MoodProfile {
  artists: Map<string, number>;
  genres: Map<string, number>;
  decades: Map<number, number>;
  albums: Map<string, number>;
  moods: Map<string, number>;
  /** The energy the session leans to (0 calm to 1 intense) and how sure that is (0 to 1). */
  energy: { target: number; confidence: number } | null;
  related: Record<string, number>;
  /** Songs heard or skipped this session; never offered again. */
  heard: Set<string>;
  /** Whether anything says what the mood is yet. */
  active: boolean;
}

const bump = <K>(map: Map<K, number>, key: K, by: number) => map.set(key, (map.get(key) ?? 0) + by);

export function moodProfile(session: MoodSession, now: number): MoodProfile {
  const profile: MoodProfile = {
    artists: new Map(),
    genres: new Map(),
    decades: new Map(),
    albums: new Map(),
    moods: new Map(),
    energy: null,
    related: session.related,
    heard: new Set(),
    active: false,
  };
  let energySum = 0;
  let energyWeight = 0;
  for (const s of session.signals) {
    profile.heard.add(s.trackId);
    // The last twenty minutes count fully; older signals fade to half, so the mood can drift.
    const age = Math.max(0, now - s.at);
    const w = WEIGHT[s.kind] * (age < 20 * 60_000 ? 1 : 0.5);
    if (s.artist) bump(profile.artists, s.artist, w * FEATURE.artist);
    // A skip of a song whose genre the user chose is about the song, not the genre.
    for (const g of s.genres) {
      const chosen = session.chips.genres.includes(g);
      if (!(w < 0 && chosen))
        bump(profile.genres, g, (w * FEATURE.genre) / Math.max(1, s.genres.length / 2));
    }
    if (s.decade !== undefined) bump(profile.decades, s.decade, w * FEATURE.decade);
    if (s.albumId) bump(profile.albums, s.albumId, w * FEATURE.album);
    (s.moods ?? []).forEach((m, i) => bump(profile.moods, m, (w * FEATURE.mood) / (1 + 0.5 * i)));
    // Energy follows the songs kept, not the ones skipped: a skip says "not this", not "the opposite".
    if (s.energy !== undefined && w > 0) {
      energySum += s.energy * w;
      energyWeight += w;
    }
  }
  for (const m of session.chips.moods ?? []) bump(profile.moods, m, CHIP_MOOD);
  if (energyWeight > 0)
    profile.energy = {
      target: energySum / energyWeight,
      confidence: Math.min(1, energyWeight / 5),
    };
  for (const g of session.chips.genres) bump(profile.genres, g, CHIP_GENRE);
  for (const d of session.chips.decades) bump(profile.decades, d, CHIP_DECADE);
  profile.active =
    session.chips.genres.length > 0 ||
    session.chips.decades.length > 0 ||
    (session.chips.moods?.length ?? 0) > 0 ||
    session.signals.some((s) => s.kind !== 'partial');
  return profile;
}

/**
 * How much each genre says about a song: a genre on most of the library ("Pop" on 60% of Sahil's
 * songs, 2026-12-05) says little, a rare one ("Indie Folk") a lot. log2(songs / songs with it) / 2,
 * kept between 0.2 and 1.5.
 */
export function genreRarity(library: readonly Track[]): Map<string, number> {
  const df = new Map<string, number>();
  for (const t of library) for (const g of new Set(t.genres.map(genreKey))) bump(df, g, 1);
  const n = Math.max(1, library.length);
  const out = new Map<string, number>();
  for (const [g, count] of df) out.set(g, Math.min(1.5, Math.max(0.2, Math.log2(n / count) / 2)));
  return out;
}

export function scoreForMood(
  profile: MoodProfile,
  track: Track,
  rarity?: ReadonlyMap<string, number>,
  tags?: SongTags,
): number {
  let score = 0;
  if (tags) {
    tags.moods.forEach((m, i) => (score += (profile.moods.get(m) ?? 0) / (1 + 0.5 * i)));
    if (profile.energy && tags.energy !== null)
      score +=
        ENERGY_WEIGHT *
        profile.energy.confidence *
        (1 - 4 * Math.abs(tags.energy - profile.energy.target));
  }
  const artist = moodArtistKey(track);
  if (artist) score += profile.artists.get(artist) ?? 0;
  const genres = track.genres.map(genreKey);
  for (const g of genres)
    score +=
      ((profile.genres.get(g) ?? 0) * (rarity?.get(g) ?? 1)) / Math.max(1, genres.length / 2);
  const decade = decadeOf(track.year);
  if (decade !== undefined) score += profile.decades.get(decade) ?? 0;
  if (track.albumId) score += profile.albums.get(track.albumId) ?? 0;
  score += profile.related[track.id] ?? 0;
  // A small nudge toward songs kept, so ties go to what the user likes anyway.
  if (track.isFavorite) score += 0.5;
  return score;
}

export interface MoodPickOptions {
  count: number;
  /** Song ids already queued or playing. */
  exclude?: ReadonlySet<string>;
  /** At most this many songs by one artist in one batch. */
  perArtist?: number;
  random?: () => number;
  /** The hub's mood tags (F77), when it has them. */
  tags?: MoodTagLookup;
}

/**
 * The next songs for the mood, best first. Only songs that score above zero; a little randomness among
 * close scores so the same session does not replay the same order, and no more than two songs by one
 * artist per batch so it stays a mood, not an artist radio.
 */
export function pickForMood(
  profile: MoodProfile,
  library: readonly Track[],
  { count, exclude = new Set(), perArtist = 2, random = Math.random, tags }: MoodPickOptions,
): Track[] {
  if (!profile.active || count <= 0) return [];
  const scored: { track: Track; score: number }[] = [];
  const rarity = genreRarity(library);
  for (const track of library) {
    if (exclude.has(track.id) || profile.heard.has(track.id)) continue;
    const score = scoreForMood(profile, track, rarity, tags?.(track.id));
    if (score > 0.6) scored.push({ track, score: score * (0.85 + 0.3 * random()) });
  }
  scored.sort((a, b) => b.score - a.score);
  const out: Track[] = [];
  const perArtistCount = new Map<string, number>();
  for (const { track } of scored) {
    const who = moodArtistKey(track);
    const n = perArtistCount.get(who) ?? 0;
    if (n >= perArtist) continue;
    perArtistCount.set(who, n + 1);
    out.push(track);
    if (out.length >= count) break;
  }
  return out;
}

export interface MoodSummary {
  /** Mood words (F77), strongest first. */
  moods: string[];
  /** Where the session's energy sits, once the tags say. */
  energy: 'low' | 'mid' | 'high' | null;
  genres: string[];
  decades: number[];
  artists: string[];
  /** Genres and artists the session is steering away from. */
  avoiding: string[];
  likes: number;
  skips: number;
}

/** What the mood is, in a few words, for the screen. Names come back as the library spells them. */
export function describeMood(
  profile: MoodProfile,
  session: MoodSession,
  library: readonly Track[],
): MoodSummary {
  const top = <K>(map: Map<K, number>, n: number) =>
    [...map.entries()]
      .filter(([, v]) => v > 0.9)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([k]) => k);
  const spelled = new Map<string, string>();
  for (const t of library) {
    for (const g of t.genres) spelled.set(genreKey(g), g);
    const a = moodArtistKey(t);
    const shown = t.artistName || t.albumArtistName || '';
    if (a && !spelled.has(`a:${a}`)) spelled.set(`a:${a}`, firstArtist(shown));
  }
  const avoid = [...profile.artists.entries(), ...profile.genres.entries()]
    .filter(([, v]) => v < -1.5)
    .sort((a, b) => a[1] - b[1])
    .slice(0, 3)
    .map(([k]) => spelled.get(`a:${k}`) ?? spelled.get(k) ?? k);
  const e = profile.energy;
  return {
    moods: top(profile.moods, 2),
    energy:
      e && e.confidence >= 0.3 ? (e.target < 0.4 ? 'low' : e.target > 0.62 ? 'high' : 'mid') : null,
    genres: top(profile.genres, 3).map((g) => spelled.get(g) ?? g),
    decades: top(profile.decades, 2),
    artists: top(profile.artists, 3).map((a) => spelled.get(`a:${a}`) ?? a),
    avoiding: avoid,
    likes: session.signals.filter((s) => s.kind === 'like' || s.kind === 'seed').length,
    skips: session.signals.filter((s) => s.kind === 'skip').length,
  };
}

/** The genres and decades the library has most of, for the mood chips. */
export function moodChoices(library: readonly Track[], genres = 14): MoodChips {
  const g = new Map<string, { name: string; n: number }>();
  const d = new Map<number, number>();
  for (const t of library) {
    for (const name of t.genres) {
      const key = genreKey(name);
      const e = g.get(key) ?? { name, n: 0 };
      e.n += 1;
      g.set(key, e);
    }
    const decade = decadeOf(t.year);
    if (decade !== undefined) bump(d, decade, 1);
  }
  return {
    genres: [...g.values()]
      .filter((e) => e.n >= 3)
      .sort((a, b) => b.n - a.n)
      .slice(0, genres)
      .map((e) => e.name),
    decades: [...d.entries()]
      .filter(([, n]) => n >= 3)
      .map(([k]) => k)
      .sort((a, b) => a - b),
  };
}

/**
 * The songs that best stand for this session, one per artist, for Discover's "for this mood" row:
 * chosen and liked songs first, then the ones played through.
 */
export function moodSeeds(session: MoodSession, library: readonly Track[], max = 8): Track[] {
  const byId = new Map(library.map((t) => [t.id, t]));
  const score = new Map<string, number>();
  for (const s of session.signals) bump(score, s.trackId, WEIGHT[s.kind]);
  const out: Track[] = [];
  const artists = new Set<string>();
  for (const [id, v] of [...score.entries()].sort((a, b) => b[1] - a[1])) {
    if (v <= 0) break;
    const t = byId.get(id);
    if (!t) continue;
    const who = moodArtistKey(t);
    if (artists.has(who)) continue;
    artists.add(who);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** Artists skipped more than liked this session, for leaving Discover rows out. */
export function moodAvoidArtists(session: MoodSession): Set<string> {
  const net = new Map<string, number>();
  for (const s of session.signals) if (s.artist) bump(net, s.artist, WEIGHT[s.kind]);
  return new Set([...net.entries()].filter(([, v]) => v <= -4).map(([k]) => k));
}
