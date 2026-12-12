/**
 * Year in review (F48): one calendar year of listening, read from the listening log (F47, ADR 0014)
 * with Jellyfin's play counts filling in what the log cannot know (plays before it existed, plays on
 * other apps). The two sources are never blended silently: every figure says how much came from
 * each, so a screen can say which numbers are exact and which are estimates.
 *
 * Rules:
 * - Years, months and days are the listener's calendar in `timeZone` (the device's by default).
 * - A play belongs to the year it started in. A play that runs over midnight on 31 December credits
 *   each year with the share of its heard time that fell in it, so the minutes add up across the two.
 * - Skips are not listens: they add no play, no minutes, no day and no streak.
 * - A partial play counts as one play with the seconds actually heard, not the song's length.
 * - Jellyfin's estimate covers time before the log began: for each library song, the plays Jellyfin
 *   counted beyond the ones in the log, at the song's full length, put in the year of its last play
 *   on the server when that was before the log's first play. When the server's last play is later
 *   (this device reports its plays too, so one logged play moves it), the earlier plays cannot be
 *   dated and are left out rather than piled onto this year. Calendar facts (days, streak, month,
 *   first song, new to you) come from the log alone.
 *
 * Kept out of the core barrel: the web loads it with the year screen only.
 */
import type { ListenEvent } from './listening-log';
import type { SongTags } from './hub';
import type { Artist, Track } from './models';

/** One artist, album or song in a top list. */
export interface YearTop {
  id: string;
  name: string;
  /** The artist line for a song or album; empty for an artist. */
  detail: string;
  imageId?: string;
  /** Every play: `logPlays + serverPlays`. */
  plays: number;
  /** Plays in this device's listening log (exact). */
  logPlays: number;
  /** Plays only Jellyfin counted (estimate, see the module comment). */
  serverPlays: number;
  /** Seconds heard: exact for log plays, the song's length for Jellyfin's. */
  seconds: number;
}

export interface YearCount {
  name: string;
  plays: number;
}

export interface YearReview {
  year: number;
  /** From the log: exact. */
  log: { plays: number; seconds: number; skips: number };
  /** From Jellyfin's play counts: an estimate, zero when every play is in the log. */
  server: { plays: number; seconds: number };
  /** Days with at least one play in the log. */
  days: number;
  /** The longest run of days in a row with a play in the log; `null` with no plays. */
  streak: { days: number; from: string; to: string } | null;
  /** The month (1 to 12) with the most minutes in the log. */
  topMonth: { month: number; seconds: number } | null;
  /** The first play of the year in the log. */
  firstSong: {
    trackId: string;
    title: string;
    artistName: string;
    at: string;
  } | null;
  /** Songs first heard this year: in the log this year, never before it, and Jellyfin knows no other play. */
  newToYou: number;
  topArtists: YearTop[];
  topAlbums: YearTop[];
  topTracks: YearTop[];
  /** From the library's genres; `null` when no played song has one. */
  topGenre: YearCount | null;
  /** From the hub's mood tags; `null` when none of the played songs is tagged. */
  topMood: YearCount | null;
  /** The log's first play ever (ISO), or `null` when it is empty. */
  logStart: string | null;
  /** True when the log began after this year did, so part of the year is Jellyfin's or missing. */
  partial: boolean;
}

export interface YearReviewInput {
  year: number;
  /** The listening log, any order; events outside the year are read for "new to you" and the edges. */
  events: readonly ListenEvent[];
  /** The library with Jellyfin's play counts; leave out for the log alone. */
  library?: readonly Track[];
  /** The library's artists, to name each artist of a song the library has no credits for. */
  artists?: readonly Artist[];
  /** Mood tags by track id (hub `/tags`). */
  tags?: Readonly<Record<string, SongTags>>;
  /** IANA zone, for example "Asia/Kolkata"; the device's by default. */
  timeZone?: string;
  /** How many items each top list keeps; 5 by default. */
  limit?: number;
}

// ---------------------------------------------------------------------------------------------
// Calendar in a time zone
// ---------------------------------------------------------------------------------------------

interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formats = new Map<string, Intl.DateTimeFormat>();

function formatFor(timeZone: string | undefined): Intl.DateTimeFormat {
  const key = timeZone ?? '';
  let format = formats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      ...(timeZone ? { timeZone } : {}),
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(key, format);
  }
  return format;
}

/** The wall clock in `timeZone` at an instant. */
export function wallTime(ms: number, timeZone?: string): Wall {
  const out: Record<string, number> = {};
  for (const part of formatFor(timeZone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') out[part.type] = Number(part.value);
  }
  return {
    year: out.year ?? 1970,
    month: out.month ?? 1,
    day: out.day ?? 1,
    hour: (out.hour ?? 0) % 24,
    minute: out.minute ?? 0,
    second: out.second ?? 0,
  };
}

/** `YYYY-MM-DD` of an instant in `timeZone`. */
export function dayIn(ms: number, timeZone?: string): string {
  const w = wallTime(ms, timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}

/** The instant 1 January `year` 00:00 begins in `timeZone`. */
export function yearStart(year: number, timeZone?: string): number {
  const target = Date.UTC(year, 0, 1);
  let guess = target;
  // Two rounds settle the zone's offset, including a change of offset near the date.
  for (let i = 0; i < 2; i += 1) {
    const w = wallTime(guess, timeZone);
    const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
    guess += target - asUtc;
  }
  return guess;
}

const dayNumber = (day: string): number => {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) / 86_400_000;
};

// ---------------------------------------------------------------------------------------------
// The review
// ---------------------------------------------------------------------------------------------

interface Acc {
  id: string;
  name: string;
  detail: string;
  imageId?: string;
  logPlays: number;
  serverPlays: number;
  seconds: number;
  last: string;
}

function bump(
  map: Map<string, Acc>,
  id: string,
  make: () => Omit<Acc, 'logPlays' | 'serverPlays' | 'seconds' | 'last'>,
  logPlays: number,
  serverPlays: number,
  seconds: number,
  at: string,
): void {
  let acc = map.get(id);
  if (!acc) {
    acc = { ...make(), logPlays: 0, serverPlays: 0, seconds: 0, last: at };
    map.set(id, acc);
  }
  acc.logPlays += logPlays;
  acc.serverPlays += serverPlays;
  acc.seconds += seconds;
  if (at > acc.last) acc.last = at;
}

/** Most plays, then most time, then the most recent. */
function ranked(map: Map<string, Acc>, limit: number): YearTop[] {
  return [...map.values()]
    .filter((a) => a.logPlays + a.serverPlays > 0)
    .sort(
      (a, b) =>
        b.logPlays + b.serverPlays - (a.logPlays + a.serverPlays) ||
        b.seconds - a.seconds ||
        (a.last < b.last ? 1 : a.last > b.last ? -1 : 0),
    )
    .slice(0, limit)
    .map(({ last: _last, ...a }) => ({
      ...a,
      plays: a.logPlays + a.serverPlays,
      seconds: Math.round(a.seconds),
    }));
}

function topCount(map: Map<string, number>): YearCount | null {
  let best: YearCount | null = null;
  for (const [name, plays] of map) {
    if (!best || plays > best.plays || (plays === best.plays && name < best.name)) {
      best = { name, plays };
    }
  }
  return best;
}

/**
 * The share of a play's heard time that fell in [from, to), taking the seconds heard as one stretch
 * from the start: `endedAt` also counts pauses (a song left paused overnight), so it is not used. A
 * play with no time heard is wholly where it started.
 */
function shareIn(event: ListenEvent, from: number, to: number): number {
  const start = Date.parse(event.at);
  const end = start + event.listened * 1000;
  if (end === start) return start >= from && start < to ? 1 : 0;
  const overlap = Math.min(end, to) - Math.max(start, from);
  return overlap > 0 ? overlap / (end - start) : 0;
}

/** Plays Jellyfin counted for a song beyond the ones in the log. */
function serverExtra(track: Track, logged: Map<string, number>): number {
  return Math.max(0, track.playCount - (logged.get(track.id) ?? 0));
}

/** Plays (skips excluded) per track in the whole log, and the log's first play. */
function logTotals(events: readonly ListenEvent[]): {
  logged: Map<string, number>;
  start: number;
} {
  const logged = new Map<string, number>();
  let start = Number.POSITIVE_INFINITY;
  for (const e of events) {
    start = Math.min(start, Date.parse(e.at));
    if (!e.skipped) logged.set(e.trackId, (logged.get(e.trackId) ?? 0) + 1);
  }
  return { logged, start };
}

/**
 * The Jellyfin plays that can be dated: the extra plays of a song whose last play on the server came
 * before the log began, placed at that last play.
 */
function datedServerPlays(
  library: readonly Track[],
  logged: Map<string, number>,
  logStart: number,
): { track: Track; extra: number; at: number }[] {
  return library.flatMap((track) => {
    const extra = serverExtra(track, logged);
    const at = track.lastPlayed ? Date.parse(track.lastPlayed) : Number.NaN;
    return extra && !Number.isNaN(at) && at < logStart ? [{ track, extra, at }] : [];
  });
}

/**
 * Artists credited on a song, named from the song's credits, else the library's artists, else the
 * song's artist line when it names one artist. An artist with no name to show is left out, so a
 * line such as "A & B" never stands for each of them.
 */
function artistsOf(
  ids: readonly string[],
  line: string,
  track: Track | undefined,
  names: Map<string, string>,
): { id: string; name: string }[] {
  const unique = [...new Set(ids)];
  return unique.flatMap((id) => {
    const name =
      track?.artistCredits?.find((c) => c.id === id)?.name ??
      names.get(id) ??
      (unique.length === 1 ? line : undefined);
    return name === undefined ? [] : [{ id, name }];
  });
}

export function yearReview(input: YearReviewInput): YearReview {
  const { year, events, library = [], tags = {}, timeZone } = input;
  const limit = input.limit ?? 5;
  const from = yearStart(year, timeZone);
  const to = yearStart(year + 1, timeZone);
  const byId = new Map(library.map((t) => [t.id, t]));
  const names = new Map<string, string>();
  for (const artist of input.artists ?? []) {
    for (const id of artist.ids ?? [artist.id]) if (artist.name) names.set(id, artist.name);
  }
  const { logged, start: logStartMs } = logTotals(events);

  const artists = new Map<string, Acc>();
  const albums = new Map<string, Acc>();
  const tracks = new Map<string, Acc>();
  const genres = new Map<string, number>();
  const moods = new Map<string, number>();
  const months = new Map<number, number>();
  const days = new Set<string>();
  const heardBefore = new Set<string>();
  const firstThisYear = new Map<string, string>();
  let logPlays = 0;
  let logSeconds = 0;
  let skips = 0;
  let first: ListenEvent | null = null;
  let logStart: string | null = null;

  const credit = (
    trackId: string,
    logCount: number,
    serverCount: number,
    seconds: number,
    at: string,
    fallback: {
      title: string;
      artistName: string;
      artistIds: readonly string[];
      albumId?: string | undefined;
      albumTitle?: string | undefined;
      imageId?: string | undefined;
    },
  ): void => {
    const track = byId.get(trackId);
    const imageId = track?.imageId ?? fallback.imageId;
    bump(
      tracks,
      trackId,
      () => ({
        id: trackId,
        name: track?.title ?? fallback.title,
        detail: track?.artistName ?? fallback.artistName,
        ...(imageId ? { imageId } : {}),
      }),
      logCount,
      serverCount,
      seconds,
      at,
    );
    const albumId = track?.albumId ?? fallback.albumId;
    if (albumId) {
      bump(
        albums,
        albumId,
        () => ({
          id: albumId,
          name: track?.albumTitle ?? fallback.albumTitle ?? '',
          detail: track?.albumArtistName ?? track?.artistName ?? fallback.artistName,
          ...(imageId ? { imageId } : {}),
        }),
        logCount,
        serverCount,
        seconds,
        at,
      );
    }
    for (const artist of artistsOf(
      track?.artistIds.length ? track.artistIds : fallback.artistIds,
      track?.artistName ?? fallback.artistName,
      track,
      names,
    )) {
      bump(
        artists,
        artist.id,
        () => ({ id: artist.id, name: artist.name, detail: '' }),
        logCount,
        serverCount,
        seconds,
        at,
      );
    }
    const plays = logCount + serverCount;
    if (!plays) return;
    const genre = track?.genres[0];
    if (genre) genres.set(genre, (genres.get(genre) ?? 0) + plays);
    const mood = tags[trackId]?.moods[0];
    if (mood) moods.set(mood, (moods.get(mood) ?? 0) + plays);
  };

  for (const e of events) {
    if (!logStart || e.at < logStart) logStart = e.at;
    const start = Date.parse(e.at);
    const startsIn = start >= from && start < to;
    if (e.skipped) {
      if (startsIn) skips += 1;
      continue;
    }
    if (start < from) heardBefore.add(e.trackId);
    const share = shareIn(e, from, to);
    if (!share) continue;
    const seconds = e.listened * share;
    logSeconds += seconds;
    credit(e.trackId, startsIn ? 1 : 0, 0, seconds, e.at, e);
    if (!startsIn) continue;
    logPlays += 1;
    const day = dayIn(start, timeZone);
    days.add(day);
    const month = Number(day.slice(5, 7));
    months.set(month, (months.get(month) ?? 0) + seconds);
    if (!first || e.at < first.at) first = e;
    const seen = firstThisYear.get(e.trackId);
    if (!seen || e.at < seen) firstThisYear.set(e.trackId, e.at);
  }

  let serverPlays = 0;
  let serverSeconds = 0;
  for (const { track, extra, at } of datedServerPlays(library, logged, logStartMs)) {
    if (at < from || at >= to) continue;
    const seconds = extra * track.duration;
    serverPlays += extra;
    serverSeconds += seconds;
    credit(track.id, 0, extra, seconds, new Date(at).toISOString(), track);
  }

  let newToYou = 0;
  for (const trackId of firstThisYear.keys()) {
    if (heardBefore.has(trackId)) continue;
    // Jellyfin counted a play the log does not have: it may have come first, so not new for sure.
    const track = byId.get(trackId);
    if (track && serverExtra(track, logged) > 0) continue;
    newToYou += 1;
  }

  let streak: YearReview['streak'] = null;
  const sorted = [...days].sort();
  let runFrom = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    if (i > 0 && dayNumber(sorted[i]!) - dayNumber(sorted[i - 1]!) !== 1) runFrom = i;
    const length = i - runFrom + 1;
    if (!streak || length > streak.days) {
      streak = { days: length, from: sorted[runFrom]!, to: sorted[i]! };
    }
  }

  let topMonth: YearReview['topMonth'] = null;
  for (const [month, seconds] of [...months].sort((a, b) => a[0] - b[0])) {
    if (!topMonth || seconds > topMonth.seconds) topMonth = { month, seconds };
  }
  if (topMonth) topMonth = { ...topMonth, seconds: Math.round(topMonth.seconds) };

  const firstEvent = first as ListenEvent | null;
  return {
    year,
    log: { plays: logPlays, seconds: Math.round(logSeconds), skips },
    server: { plays: serverPlays, seconds: Math.round(serverSeconds) },
    days: days.size,
    streak,
    topMonth,
    firstSong: firstEvent
      ? {
          trackId: firstEvent.trackId,
          title: firstEvent.title,
          artistName: firstEvent.artistName,
          at: firstEvent.at,
        }
      : null,
    newToYou,
    topArtists: ranked(artists, limit),
    topAlbums: ranked(albums, limit),
    topTracks: ranked(tracks, limit),
    topGenre: topCount(genres),
    topMood: topCount(moods),
    logStart,
    partial: !logStart || Date.parse(logStart) > from,
  };
}

/**
 * Years with something to show, newest first: a play in the log, or Jellyfin plays dated to that
 * year (before the log began). This year is always there.
 */
export function reviewYears(
  events: readonly ListenEvent[],
  library: readonly Track[] = [],
  options: { timeZone?: string; now?: Date } = {},
): number[] {
  const { timeZone } = options;
  const years = new Set<number>([wallTime((options.now ?? new Date()).getTime(), timeZone).year]);
  for (const e of events) if (!e.skipped) years.add(wallTime(Date.parse(e.at), timeZone).year);
  const { logged, start } = logTotals(events);
  for (const { at } of datedServerPlays(library, logged, start)) {
    years.add(wallTime(at, timeZone).year);
  }
  return [...years].sort((a, b) => b - a);
}

/**
 * The songs to play or save for "your top songs": up to `limit` track ids in rank order, only songs
 * the library still has (a removed song cannot be queued or put in a playlist).
 */
export function topSongIds(
  input: YearReviewInput,
  limit = 25,
  has: (trackId: string) => boolean = () => true,
): string[] {
  return yearReview({ ...input, limit: Number.POSITIVE_INFINITY })
    .topTracks.map((t) => t.id)
    .filter(has)
    .slice(0, limit);
}
