/**
 * New in your library, grouped by week (F46). Reads the library cache the delta refresh keeps
 * (`dateAdded` is Jellyfin's `DateCreated`), so it never asks the server for anything. Weeks are
 * local calendar weeks: they start on Monday, or on Sunday in a United States locale, and a week
 * that crosses a month or a year is still one week.
 */
import type { Album, Track } from './models';
import { sortAlbumTracks } from './sort';

/** 0 is Sunday, 1 is Monday, as `Date.getDay()` counts them. */
export type WeekStartDay = 0 | 1;

const DAY = 86_400_000;

/** How many weeks the page looks back over, this week included. */
export const NEW_WEEKS = 8;

/**
 * The first day of the week for a BCP 47 locale: Sunday when the region is the United States
 * (`en-US`, `es-US`), Monday everywhere else, including a bare language (`en`, `gu`) or a tag
 * that does not parse.
 */
export function weekStartDay(locale: string | undefined): WeekStartDay {
  if (!locale) return 1;
  try {
    return new Intl.Locale(locale).region === 'US' ? 0 : 1;
  } catch {
    return 1;
  }
}

/** Local midnight on the first day of the week `date` falls in. */
export function startOfWeek(date: Date, weekStart: WeekStartDay): Date {
  const back = (date.getDay() - weekStart + 7) % 7;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - back);
}

/**
 * One card on the page. An album is new when it, or a song added to it later, arrived inside the
 * window. An album with one song is a single; a song whose album is not in the cache
 * (no album at all, or the album list is behind) is a single too. Songs that share an album the
 * cache does not hold are gathered into one album card built from what the songs carry.
 */
export type NewEntry =
  | {
      kind: 'album';
      id: string;
      album: Album;
      trackCount: number;
      single: boolean;
      dateAdded: string;
    }
  | { kind: 'track'; id: string; track: Track; dateAdded: string };

export type NewWeekLabel = 'thisWeek' | 'lastWeek' | 'earlier';

export interface NewWeek {
  /** Local midnight on the week's first day. */
  start: Date;
  label: NewWeekLabel;
  /** Newest first. */
  entries: NewEntry[];
}

export interface NewByWeekOptions {
  now?: Date;
  weekStart?: WeekStartDay;
  weeks?: number;
}

/**
 * Albums and singles added in the last `weeks` weeks, one group per week that has any, newest week
 * first. Something stamped up to a day later than `now` (a server clock ahead of this one) counts
 * as this week; a stamp further ahead is a bad clock and is left out, or it would stay new for good.
 */
export function newByWeek(
  library: { albums: readonly Album[]; tracks: readonly Track[] },
  { now = new Date(), weekStart = 1, weeks = NEW_WEEKS }: NewByWeekOptions = {},
): NewWeek[] {
  const thisWeek = startOfWeek(now, weekStart);
  const starts = Array.from(
    { length: Math.max(1, Math.floor(weeks) || 1) },
    (_, i) => new Date(thisWeek.getFullYear(), thisWeek.getMonth(), thisWeek.getDate() - 7 * i),
  );
  const oldest = starts[starts.length - 1]!.getTime();
  const latest = now.getTime() + DAY;
  /** The stamp's time when it falls inside the window, else minus infinity. */
  const inWindow = (iso: string | undefined): number => {
    const time = timeOf(iso);
    return time >= oldest && time <= latest ? time : Number.NEGATIVE_INFINITY;
  };
  const weekOf = (time: number): number => {
    const i = starts.findIndex((start) => time >= start.getTime());
    return i < 0 ? starts.length - 1 : i;
  };

  const albumsById = new Map(library.albums.map((a) => [a.id, a]));
  const songsPerAlbum = new Map<string, number>();
  // The newest song added to each cached album inside the window: songs added to an album the
  // library already had bring that album back as new.
  const freshSongs = new Map<string, Track>();
  const loose = new Map<string, { track: Track; time: number }[]>();
  for (const track of library.tracks) {
    if (track.albumId)
      songsPerAlbum.set(track.albumId, (songsPerAlbum.get(track.albumId) ?? 0) + 1);
    const time = inWindow(track.dateAdded);
    if (time < oldest) continue;
    if (track.albumId && albumsById.has(track.albumId)) {
      const seen = freshSongs.get(track.albumId);
      if (!seen || time > timeOf(seen.dateAdded)) freshSongs.set(track.albumId, track);
      continue;
    }
    const key = track.albumId ? `album:${track.albumId}` : `track:${track.id}`;
    const list = loose.get(key);
    if (list) list.push({ track, time });
    else loose.set(key, [{ track, time }]);
  }

  const entries: { entry: NewEntry; time: number }[] = [];
  for (const album of library.albums) {
    // An album sits in the week of its latest arrival: itself, or a song added to it later.
    const fresh = freshSongs.get(album.id);
    const albumTime = inWindow(album.dateAdded);
    const songTime = inWindow(fresh?.dateAdded);
    const time = Math.max(albumTime, songTime);
    if (time < oldest) continue;
    const trackCount = album.trackCount ?? songsPerAlbum.get(album.id) ?? 0;
    entries.push({
      time,
      entry: {
        kind: 'album',
        id: album.id,
        album,
        trackCount,
        single: trackCount === 1,
        dateAdded: (songTime > albumTime ? fresh!.dateAdded : album.dateAdded)!,
      },
    });
  }
  for (const list of loose.values()) {
    const newest = list.reduce((a, b) => (b.time > a.time ? b : a));
    if (list.length === 1) {
      entries.push({
        time: newest.time,
        entry: {
          kind: 'track',
          id: newest.track.id,
          track: newest.track,
          dateAdded: newest.track.dateAdded!,
        },
      });
      continue;
    }
    const first = list[0]!.track;
    entries.push({
      time: newest.time,
      entry: {
        kind: 'album',
        id: first.albumId!,
        album: albumFromTracks(list.map((x) => x.track)),
        // Every cached song of the album, which is what play and add to queue send.
        trackCount: songsPerAlbum.get(first.albumId!) ?? list.length,
        single: false,
        dateAdded: newest.track.dateAdded!,
      },
    });
  }

  const groups = starts.map<NewWeek>((start, i) => ({
    start,
    label: i === 0 ? 'thisWeek' : i === 1 ? 'lastWeek' : 'earlier',
    entries: [],
  }));
  entries.sort((a, b) => b.time - a.time || (a.entry.id < b.entry.id ? -1 : 1));
  for (const { entry, time } of entries) groups[weekOf(time)]!.entries.push(entry);
  return groups.filter((g) => g.entries.length > 0);
}

/** This week's entries, for the Home row; empty when nothing arrived since the week began. */
export function newThisWeek(groups: readonly NewWeek[]): NewEntry[] {
  const first = groups[0];
  return first && first.label === 'thisWeek' ? first.entries : [];
}

/** Every song behind an entry, in disc and track order, from the songs the caller has. */
export function entryTracks(entry: NewEntry, tracks: readonly Track[]): Track[] {
  if (entry.kind === 'track') return [entry.track];
  return sortAlbumTracks(tracks.filter((x) => x.albumId === entry.album.id));
}

function timeOf(iso: string | undefined): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

function albumFromTracks(tracks: Track[]): Album {
  const first = tracks[0]!;
  const artistName = first.albumArtistName ?? first.artistName;
  return {
    id: first.albumId!,
    title: first.albumTitle ?? '',
    artistIds: first.artistIds,
    artistName,
    ...(first.year === undefined ? {} : { year: first.year }),
    genres: [],
    ...(first.imageId === undefined ? {} : { imageId: first.imageId }),
    isFavorite: false,
    playCount: 0,
  };
}
