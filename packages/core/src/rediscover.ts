/**
 * Rediscover (F45): songs, albums and artists the user loved (a favourite) or played a lot, last
 * heard about a year ago or longer, and quiet since. Pure functions over the library snapshot and the
 * local listening log (F47, ADR 0014):
 *
 * - The server's play count, favourite and last-played date cover the years before this device's
 *   log existed; the log adds plays the server has not counted (offline, before a report landed).
 *   A song's plays are the larger of the two counts, never their sum, since most logged plays were
 *   also reported to the server.
 * - "Quiet" is read from both: a play in the log or on the server (any client) inside the quiet
 *   window keeps an item out. A skip counts as a play here: the song was heard recently.
 * - "Not now" hides an item until a date (`RediscoverSnoozes`); the screen keeps the map.
 */
import { artistKey, creditsOf } from './artists';
import { lastPlayed, playsPerTrack } from './listening-log';
import type { ListenEvent } from './listening-log';
import type { Album, Artist, Track } from './models';

export type RediscoverKind = 'track' | 'album' | 'artist';

/** Nothing heard for this many days counts as quiet: about a year. */
export const QUIET_DAYS = 330;
/** "Not now" hides an item for this many days. */
export const SNOOZE_DAYS = 60;
/** Plays that make a song, an album or an artist one the user played a lot. */
export const HEAVY_PLAYS: Readonly<Record<RediscoverKind, number>> = {
  track: 5,
  album: 12,
  artist: 20,
};
/** A favourite ranks as if it had this many more plays. */
export const FAVORITE_WEIGHT = 10;

const DAY_MS = 86_400_000;

interface ItemOf {
  track: Track;
  album: Album;
  artist: Artist;
}

/** One item that qualifies, with what made it: `kind` names which of song, album or artist it is. */
export type RediscoverPick<K extends RediscoverKind = RediscoverKind> = {
  [P in K]: { kind: P; item: ItemOf[P] } & RediscoverFacts;
}[K];

export interface RediscoverFacts {
  /** Plays across the item's songs (server count or log count, whichever is larger per song). */
  plays: number;
  favorite: boolean;
  /** The newest play anywhere (ISO, UTC). */
  lastPlayed: string;
  score: number;
}

export interface RediscoverResult {
  tracks: RediscoverPick<'track'>[];
  albums: RediscoverPick<'album'>[];
  artists: RediscoverPick<'artist'>[];
  /** Items that qualify but the user hid with "Not now". */
  hidden: number;
  /** The oldest play in the log (ISO), so a screen can say how far back this device's own history goes. */
  logSince?: string;
}

/** `kind:id` to the instant (ISO) the item may show again. */
export type RediscoverSnoozes = Readonly<Record<string, string>>;

export interface RediscoverOptions {
  now?: Date;
  quietDays?: number;
  snoozes?: RediscoverSnoozes;
  /** At most this many of each kind; all when left out. */
  limit?: number;
}

export interface RediscoverLibrary {
  tracks: readonly Track[];
  albums: readonly Album[];
  artists: readonly Artist[];
}

export function snoozeKey(kind: RediscoverKind, id: string): string {
  return `${kind}:${id}`;
}

/** Hide one item for `days` from `now`; returns a new map. */
export function snooze(
  snoozes: RediscoverSnoozes,
  kind: RediscoverKind,
  id: string,
  now: Date = new Date(),
  days: number = SNOOZE_DAYS,
): Record<string, string> {
  return {
    ...snoozes,
    [snoozeKey(kind, id)]: new Date(now.getTime() + days * DAY_MS).toISOString(),
  };
}

/** The map without one item; returns a new map. */
export function unsnooze(
  snoozes: RediscoverSnoozes,
  kind: RediscoverKind,
  id: string,
): Record<string, string> {
  const { [snoozeKey(kind, id)]: _, ...rest } = snoozes;
  return rest;
}

/** Only the entries still in force at `now`; expired ones are dropped so the map stays small. */
export function activeSnoozes(
  snoozes: RediscoverSnoozes,
  now: Date = new Date(),
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, until] of Object.entries(snoozes)) {
    const time = Date.parse(until);
    if (Number.isFinite(time) && time > now.getTime()) out[key] = until;
  }
  return out;
}

/** The later of two instants, either possibly missing; ISO strings with offsets compare by time. */
function later(a: string | undefined, b: string | undefined): string | undefined {
  const ta = a ? Date.parse(a) : Number.NaN;
  const tb = b ? Date.parse(b) : Number.NaN;
  if (!Number.isFinite(ta)) return Number.isFinite(tb) ? new Date(tb).toISOString() : undefined;
  if (!Number.isFinite(tb) || ta >= tb) return new Date(ta).toISOString();
  return new Date(tb).toISOString();
}

interface Heard {
  plays: number;
  lastPlayed: string | undefined;
  /** Songs in the library behind it: none means nothing to play, and it is left out. */
  songs: number;
}

function heard(plays: number, lastPlayed: string | undefined, songs = 0): Heard {
  // Normalised to UTC so picks compare by time as strings.
  return { plays, lastPlayed: later(lastPlayed, undefined), songs };
}

function add(into: Heard, from: Heard): void {
  into.plays += from.plays;
  into.lastPlayed = later(into.lastPlayed, from.lastPlayed);
  into.songs += 1;
}

/** Highest score first, then the one that went quiet most recently (closest to a year ago), then id. */
type Ranked = RediscoverFacts & { item: { id: string } };

function byScore(a: Ranked, b: Ranked): number {
  return (
    b.score - a.score ||
    (a.lastPlayed < b.lastPlayed ? 1 : a.lastPlayed > b.lastPlayed ? -1 : 0) ||
    (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0)
  );
}

/**
 * Everything the user loved or played a lot and has not heard for `quietDays` (default about a
 * year), best first, per kind. Items in the log but no longer in the library, and albums and artists
 * with no song in the library, are left out: there is nothing to play. Items with no known play are left out too: there is no telling when they were
 * loved.
 */
export function rediscover(
  library: RediscoverLibrary,
  events: readonly ListenEvent[],
  options: RediscoverOptions = {},
): RediscoverResult {
  const now = options.now ?? new Date();
  const quietBefore = now.getTime() - (options.quietDays ?? QUIET_DAYS) * DAY_MS;
  const snoozes = activeSnoozes(options.snoozes ?? {}, now);
  const logPlays = playsPerTrack(events);
  const logLast = lastPlayed(events);

  const perTrack = new Map<string, Heard>();
  for (const track of library.tracks) {
    perTrack.set(
      track.id,
      heard(
        Math.max(track.playCount, logPlays.get(track.id) ?? 0),
        later(track.lastPlayed, logLast.get(track.id)),
        1,
      ),
    );
  }

  const perAlbum = new Map<string, Heard>();
  for (const album of library.albums) {
    perAlbum.set(album.id, heard(0, album.lastPlayed));
  }
  const artistById = new Map<string, Artist>();
  const artistByName = new Map<string, Artist>();
  for (const artist of library.artists) {
    for (const id of [artist.id, ...(artist.ids ?? [])]) artistById.set(id, artist);
    if (artist.name.trim()) artistByName.set(artistKey(artist.name), artist);
  }
  const perArtist = new Map<string, Heard>();
  for (const artist of library.artists) {
    perArtist.set(artist.id, heard(0, artist.lastPlayed));
  }

  for (const track of library.tracks) {
    const stat = perTrack.get(track.id);
    if (!stat) continue;
    if (track.albumId) {
      const album = perAlbum.get(track.albumId);
      if (album) add(album, stat);
    }
    const credited = new Set<string>();
    for (const id of track.artistIds) {
      const artist = artistById.get(id);
      if (artist) credited.add(artist.id);
    }
    for (const credit of creditsOf(track)) {
      const artist = artistById.get(credit.id) ?? artistByName.get(artistKey(credit.name));
      if (artist) credited.add(artist.id);
    }
    for (const id of credited) {
      const artist = perArtist.get(id);
      if (artist) add(artist, stat);
    }
  }

  let hidden = 0;
  const pick = <K extends RediscoverKind>(
    kind: K,
    items: readonly ItemOf[K][],
    stats: Map<string, Heard>,
  ): RediscoverPick<K>[] => {
    const out: RediscoverPick<K>[] = [];
    for (const item of items) {
      const stat = stats.get(item.id);
      if (!stat?.lastPlayed || !stat.songs) continue;
      if (Date.parse(stat.lastPlayed) > quietBefore) continue;
      // An album's or artist's own server count can run ahead of its songs' (songs since removed).
      const plays = kind === 'track' ? stat.plays : Math.max(stat.plays, item.playCount);
      const favorite = item.isFavorite;
      if (!favorite && plays < HEAVY_PLAYS[kind]) continue;
      if (snoozes[snoozeKey(kind, item.id)]) {
        hidden += 1;
        continue;
      }
      out.push({
        kind,
        item,
        plays,
        favorite,
        lastPlayed: stat.lastPlayed,
        score: plays + (favorite ? FAVORITE_WEIGHT : 0),
      } as RediscoverPick<K>);
    }
    out.sort(byScore);
    return options.limit === undefined ? out : out.slice(0, options.limit);
  };

  const tracks = pick('track', library.tracks, perTrack);
  const albums = pick('album', library.albums, perAlbum);
  const artists = pick('artist', library.artists, perArtist);
  let logSince: string | undefined;
  for (const event of events) if (!logSince || event.at < logSince) logSince = event.at;
  return { tracks, albums, artists, hidden, ...(logSince ? { logSince } : {}) };
}

/**
 * One row for Home: songs, albums and artists taken in turn, best first, up to `limit`. A song from
 * an album in the row is left out, so one record does not fill it.
 */
export function rediscoverMix(result: RediscoverResult, limit = 12): RediscoverPick[] {
  const queues: RediscoverPick[][] = [[...result.tracks], [...result.albums], [...result.artists]];
  let out: RediscoverPick[] = [];
  const albumsShown = new Set<string>();
  const covered = (p: RediscoverPick): boolean =>
    p.kind === 'track' && p.item.albumId !== undefined && albumsShown.has(p.item.albumId);
  while (out.length < limit && queues.some((q) => q.length)) {
    for (const queue of queues) {
      if (out.length >= limit) break;
      let next = queue.shift();
      while (next && covered(next)) next = queue.shift();
      if (!next) continue;
      if (next.kind === 'album') {
        albumsShown.add(next.item.id);
        // A song of this album picked in an earlier turn gives its place to the album.
        out = out.filter((p) => !covered(p));
      }
      out.push(next);
    }
  }
  return out;
}
