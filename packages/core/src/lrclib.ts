/**
 * Lyrics from LrcLib (F41) for a song the server has none for: the query, which LrcLib records
 * are the same song, the order they are offered in, and the hub's answer to the apps. The hub
 * makes the calls (one cache for the house, a User-Agent that names the app, no listener address
 * sent to LrcLib); the apps turn the chosen match into `Lyrics` with the same parser as F39.
 *
 * Imported as `@renaissance/core/lrclib`, never from the index, so the app shell does not carry it.
 */
import { z } from 'zod';

import { lyricsFromText } from './lyrics';
import type { Lyrics } from './models';
import { normalize } from './search';

/** LrcLib's own match window for `/api/get`, used for search results too. */
export const LRCLIB_DURATION_TOLERANCE_S = 2;
/** At most this many matches are offered; "Wrong lyrics?" walks through them. */
export const LRCLIB_MAX_MATCHES = 5;

/** One record of `/api/get` or `/api/search`. */
export const LrclibRecord = z.object({
  id: z.number(),
  trackName: z.string().nullish(),
  artistName: z.string().nullish(),
  albumName: z.string().nullish(),
  /** Seconds. */
  duration: z.number().nullish(),
  instrumental: z.boolean().nullish(),
  plainLyrics: z.string().nullish(),
  syncedLyrics: z.string().nullish(),
});
export type LrclibRecord = z.infer<typeof LrclibRecord>;
export const LrclibSearch = z.array(LrclibRecord);

/** The song as the server knows it. */
export interface LrclibSong {
  title: string;
  artist: string;
  album?: string | undefined;
  /** Seconds; LrcLib's `/api/get` needs it. */
  duration?: number | undefined;
}

/** One candidate the hub offers: LrcLib's id, and its synced LRC when it has one, else plain text. */
export const LyricsMatch = z.object({
  id: z.number(),
  synced: z.boolean(),
  text: z.string().min(1),
  title: z.string(),
  artist: z.string(),
  album: z.string().optional(),
});
export type LyricsMatch = z.infer<typeof LyricsMatch>;

/** `GET /lyrics/:trackId` on the hub. `canSave`: this profile is an admin, so it may save them. */
export const OnlineLyricsAnswer = z.object({
  matches: z.array(LyricsMatch),
  canSave: z.boolean(),
});
export type OnlineLyricsAnswer = z.infer<typeof OnlineLyricsAnswer>;

/**
 * `/api/get`'s query, or null when the song lacks what LrcLib's exact lookup matches on (title,
 * artist, album and length); the search still runs for such a song.
 */
export function lrclibGetParams(song: LrclibSong): Record<string, string> | null {
  if (!song.title.trim() || !song.artist.trim() || !song.album?.trim()) return null;
  if (!song.duration || song.duration <= 0) return null;
  return {
    track_name: song.title,
    artist_name: song.artist,
    album_name: song.album,
    duration: String(Math.round(song.duration)),
  };
}

/** `/api/search`'s query: title and artist, so a different album name still finds the song. */
export function lrclibSearchParams(song: LrclibSong): Record<string, string> | null {
  if (!song.title.trim()) return null;
  return {
    track_name: song.title,
    ...(song.artist.trim() ? { artist_name: song.artist } : {}),
  };
}

/**
 * A title without what versions add to it: `(feat. X)`, `[Remastered]`, `- 2011 Remaster`,
 * `- Radio Edit`. LrcLib's titles and the server's tags disagree on these more than on the words.
 */
export function titleKey(title: string): string {
  const bare = title
    .replace(/\s*[([][^)\]]*[)\]]/g, ' ')
    .replace(/\s+[-–—]\s+.*\b(remaster(ed)?|version|edit|live|mix|mono|stereo|demo)\b.*$/i, '');
  return normalize(bare) || normalize(title);
}

/** The artists in a credit, one key each: `A, B & C feat. D` is four. */
function artistKeys(artist: string): string[] {
  return artist
    .split(/\s*(?:,|&|;|\/|\bfeat\b\.?|\bft\b\.?|\bfeaturing\b|\bx\b|\band\b)\s*/i)
    .map(normalize)
    .filter(Boolean);
}

/** Same song by name: the titles agree once versions are set aside, and one artist is shared. */
export function sameSong(song: LrclibSong, record: LrclibRecord): boolean {
  const a = titleKey(song.title);
  const b = titleKey(record.trackName ?? '');
  if (!a || !b || a !== b) return false;
  if (!song.artist.trim()) return true;
  const mine = artistKeys(song.artist);
  const theirs = artistKeys(record.artistName ?? '');
  return mine.some((m) =>
    theirs.some((t) => t === m || t.startsWith(`${m} `) || m.startsWith(`${t} `)),
  );
}

/** Within LrcLib's window of the song's length; a song or record without one is not ruled out. */
export function durationMatches(song: LrclibSong, record: LrclibRecord): boolean {
  if (!song.duration || !record.duration) return true;
  return Math.abs(song.duration - record.duration) <= LRCLIB_DURATION_TOLERANCE_S;
}

/**
 * The record's synced LRC when it has sung lines, else its plain text when that has any; null for
 * an instrumental record or one whose text is only tags or empty timings, which the view could
 * not show.
 */
function toMatch(record: LrclibRecord): LyricsMatch | null {
  if (record.instrumental) return null;
  const synced = record.syncedLyrics?.trim() ?? '';
  const plain = record.plainLyrics?.trim() ?? '';
  const useSynced = !!synced && lyricsFromText('', synced)?.synced === true;
  const text = useSynced ? synced : plain;
  if (!text || !lyricsFromText('', text)) return null;
  return {
    id: record.id,
    synced: useSynced,
    text,
    title: record.trackName ?? '',
    artist: record.artistName ?? '',
    ...(record.albumName ? { album: record.albumName } : {}),
  };
}

/**
 * The matches to offer, best first. `/api/get`'s record is LrcLib's own exact match (title,
 * artist, album, length within 2 s) and leads; search results count only when they are the same
 * song by name and within 2 s of its length. Then synced before plain, the closer length, and the
 * same album. Instrumental records and records without text are left out; one id is offered once.
 */
export function rankLrclib(
  song: LrclibSong,
  exact: LrclibRecord | null,
  found: readonly LrclibRecord[],
): LyricsMatch[] {
  const album = normalize(song.album ?? '');
  const scored: { match: LyricsMatch; exact: boolean; gap: number; sameAlbum: boolean }[] = [];
  const seen = new Set<number>();
  const consider = (record: LrclibRecord, isExact: boolean) => {
    if (seen.has(record.id)) return;
    if (!isExact && !(sameSong(song, record) && durationMatches(song, record))) return;
    const match = toMatch(record);
    if (!match) return;
    seen.add(record.id);
    scored.push({
      match,
      exact: isExact,
      gap: song.duration && record.duration ? Math.abs(song.duration - record.duration) : 0,
      sameAlbum: !!album && normalize(record.albumName ?? '') === album,
    });
  };
  if (exact) consider(exact, true);
  for (const record of found) consider(record, false);
  scored.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      Number(b.match.synced) - Number(a.match.synced) ||
      a.gap - b.gap ||
      Number(b.sameAlbum) - Number(a.sameAlbum),
  );
  return scored.slice(0, LRCLIB_MAX_MATCHES).map((s) => s.match);
}

/** A match as the lyrics view shows it, with F39's parser; null when nothing in it is sung. */
export function matchToLyrics(trackId: string, match: LyricsMatch): Lyrics | null {
  return lyricsFromText(trackId, match.text);
}

/** The file name Jellyfin is given on a save: its extension picks Jellyfin's parser. */
export function lyricsFileName(match: Pick<LyricsMatch, 'synced'>): string {
  return match.synced ? 'lyrics.lrc' : 'lyrics.txt';
}
