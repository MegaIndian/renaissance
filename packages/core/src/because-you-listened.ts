/**
 * "Because you listened to X" (F44): Home rows seeded from the listening log (F47, ADR 0014).
 *
 * Seeds are the artists (or, when the listening sat on one record, the album) heard most in the
 * last weeks, each play weighted by how recent it was and whether it ran its course; a skip counts
 * against. Each seed's row is the server's Similar items for it, less anything played recently and
 * anything an earlier row already shows. Pure functions: the platform reads the log and the server.
 */
import type { ListenEvent, ListenWindow } from './listening-log';
import type { Album, Artist } from './models';

/** How far back seeds are read. */
export const BECAUSE_WINDOW_DAYS = 30;
/** A play this many days old weighs half a play from today. */
export const BECAUSE_HALF_LIFE_DAYS = 7;
/** Anything played in this many days is "played recently" and stays out of the rows. */
export const BECAUSE_RECENT_DAYS = 14;
/** When one album holds this share of an artist's weight, the seed is the album, not the artist. */
export const BECAUSE_ALBUM_SHARE = 0.6;
/** A play that did not run its course counts this much of one that did. */
const PARTIAL_PLAY = 0.5;
/** A skip takes this much off. */
const SKIP_PENALTY = 0.5;
const DAY = 86_400_000;

export type BecauseSeedKind = 'artist' | 'album';

export interface BecauseSeed {
  kind: BecauseSeedKind;
  /** The artist id or the album id: what the server is asked for similar items of. */
  id: string;
  /** The primary artist behind the seed (for an album seed, its artist). */
  artistId: string;
  /** The artist line or album title copied into the log. */
  name: string;
  /** For an album seed, its artist line. */
  artistName?: string;
  /** Recency-weighted plays of the artist; the rows are ordered by it. */
  weight: number;
  /** Plays (skips excluded) of the seed in the window. */
  plays: number;
  /** The newest play's start (ISO). */
  lastPlayed: string;
}

export interface SeedOptions {
  now?: Date;
  /** At most this many seeds. */
  limit?: number;
  halfLifeDays?: number;
  albumShare?: number;
}

/** The window seeds are read from: the last `BECAUSE_WINDOW_DAYS` days up to `now`. */
export function becauseWindow(now: Date = new Date()): Required<ListenWindow> {
  return { from: new Date(now.getTime() - BECAUSE_WINDOW_DAYS * DAY), to: now };
}

/** One play's weight: halves every half-life, partial plays count less, skips count against. */
export function playWeight(
  event: ListenEvent,
  now: Date,
  halfLifeDays = BECAUSE_HALF_LIFE_DAYS,
): number {
  const age = Math.max(0, now.getTime() - Date.parse(event.at)) / DAY;
  const decay = 0.5 ** (age / halfLifeDays);
  if (event.skipped) return -SKIP_PENALTY * decay;
  return (event.completed ? 1 : PARTIAL_PLAY) * decay;
}

interface Bucket {
  weight: number;
  plays: number;
  lastPlayed: string;
  name: string;
}

function add(map: Map<string, Bucket>, key: string, name: string, event: ListenEvent, w: number) {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = { weight: 0, plays: 0, lastPlayed: event.at, name };
    map.set(key, bucket);
  }
  bucket.weight += w;
  if (!event.skipped) bucket.plays += 1;
  if (event.at >= bucket.lastPlayed) {
    bucket.lastPlayed = event.at;
    // The newest play with a name names it, so a renamed tag shows its current name.
    if (name) bucket.name = name;
  }
}

/**
 * The seeds, heaviest first, one per artist: the artist, or its album when one album holds most of
 * that artist's weight. Artists with no weight left after skips are not seeds. Events outside the
 * window should be filtered by the caller (the log's query does it); events from the future count
 * as now.
 */
export function pickSeeds(
  events: readonly ListenEvent[],
  options: SeedOptions = {},
): BecauseSeed[] {
  const now = options.now ?? new Date();
  const halfLife = options.halfLifeDays ?? BECAUSE_HALF_LIFE_DAYS;
  const share = options.albumShare ?? BECAUSE_ALBUM_SHARE;
  const artists = new Map<string, Bucket>();
  /** Albums per primary artist. */
  const albums = new Map<string, Map<string, Bucket & { artistName: string }>>();
  for (const event of events) {
    const artistId = event.artistIds[0];
    if (!artistId) continue;
    const w = playWeight(event, now, halfLife);
    add(artists, artistId, event.artistName, event, w);
    if (event.albumId) {
      let own = albums.get(artistId);
      if (!own) {
        own = new Map();
        albums.set(artistId, own);
      }
      add(own as Map<string, Bucket>, event.albumId, event.albumTitle ?? '', event, w);
      const album = own.get(event.albumId);
      if (album && album.lastPlayed === event.at) album.artistName = event.artistName;
    }
  }
  const seeds: BecauseSeed[] = [];
  for (const [artistId, artist] of artists) {
    if (artist.weight <= 0 || artist.plays === 0) continue;
    let top: [string, Bucket & { artistName: string }] | undefined;
    for (const entry of albums.get(artistId) ?? []) {
      if (!top || entry[1].weight > top[1].weight) top = entry;
    }
    if (top && top[1].name && top[1].plays > 0 && top[1].weight >= share * artist.weight) {
      seeds.push({
        kind: 'album',
        id: top[0],
        artistId,
        name: top[1].name,
        artistName: top[1].artistName,
        weight: artist.weight,
        plays: top[1].plays,
        lastPlayed: top[1].lastPlayed,
      });
    } else {
      seeds.push({
        kind: 'artist',
        id: artistId,
        artistId,
        name: artist.name,
        weight: artist.weight,
        plays: artist.plays,
        lastPlayed: artist.lastPlayed,
      });
    }
  }
  seeds.sort(
    (a, b) =>
      b.weight - a.weight ||
      (a.lastPlayed < b.lastPlayed ? 1 : a.lastPlayed > b.lastPlayed ? -1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return options.limit === undefined ? seeds : seeds.slice(0, options.limit);
}

/** What was played recently, skips included: these stay out of the rows. */
export interface RecentPlays {
  trackIds: Set<string>;
  albumIds: Set<string>;
  artistIds: Set<string>;
}

export function recentPlays(
  events: readonly ListenEvent[],
  now: Date = new Date(),
  days = BECAUSE_RECENT_DAYS,
): RecentPlays {
  const from = new Date(now.getTime() - days * DAY).toISOString();
  const out: RecentPlays = { trackIds: new Set(), albumIds: new Set(), artistIds: new Set() };
  for (const event of events) {
    if (event.at < from) continue;
    out.trackIds.add(event.trackId);
    if (event.albumId) out.albumIds.add(event.albumId);
    for (const id of event.artistIds) out.artistIds.add(id);
  }
  return out;
}

/** The server's answer for one seed: similar artists for an artist, similar albums for an album. */
export interface SimilarItems {
  artists?: readonly Artist[];
  albums?: readonly Album[];
}

export interface BecauseRow {
  seed: BecauseSeed;
  artists: Artist[];
  albums: Album[];
}

export interface RowOptions {
  /** Items per row at most. */
  perRow?: number;
  /** A row with fewer items is dropped. */
  minPerRow?: number;
  /** Rows at most. */
  limit?: number;
}

/** A stable key for a seed, used to look up its similar items. */
export function seedKey(seed: Pick<BecauseSeed, 'kind' | 'id'>): string {
  return `${seed.kind}:${seed.id}`;
}

/**
 * The rows, in seed order. Each keeps the server's order, drops what was played recently and the
 * seed itself, and never repeats an item an earlier row shows. Seeds whose answer has not come yet
 * (no entry in `similar`) are skipped, so rows appear as answers arrive.
 */
export function buildBecauseRows(
  seeds: readonly BecauseSeed[],
  similar: ReadonlyMap<string, SimilarItems>,
  recent: RecentPlays,
  options: RowOptions = {},
): BecauseRow[] {
  const perRow = options.perRow ?? 12;
  const minPerRow = options.minPerRow ?? 3;
  // Every seed and every seed's artist: a row never suggests what another row is named after.
  const seen = new Set<string>(
    seeds.flatMap((seed) => [seedKey(seed), seedKey({ kind: 'artist', id: seed.artistId })]),
  );
  const rows: BecauseRow[] = [];
  for (const seed of seeds) {
    if (options.limit !== undefined && rows.length >= options.limit) break;
    const answer = similar.get(seedKey(seed));
    if (!answer) continue;
    const artists: Artist[] = [];
    const albums: Album[] = [];
    if (seed.kind === 'artist') {
      for (const artist of answer.artists ?? []) {
        if (artists.length >= perRow) break;
        const key = seedKey({ kind: 'artist', id: artist.id });
        const ids = [artist.id, ...(artist.ids ?? [])];
        const shown = ids.some((id) => seen.has(seedKey({ kind: 'artist', id })));
        if (shown || ids.some((id) => recent.artistIds.has(id))) continue;
        seen.add(key);
        artists.push(artist);
      }
    } else {
      for (const album of answer.albums ?? []) {
        if (albums.length >= perRow) break;
        const key = seedKey({ kind: 'album', id: album.id });
        if (seen.has(key) || recent.albumIds.has(album.id)) continue;
        seen.add(key);
        albums.push(album);
      }
    }
    if (artists.length + albums.length >= minPerRow) rows.push({ seed, artists, albums });
    else {
      // A row too thin to show gives its items back, so a later row may use them.
      for (const a of artists) seen.delete(seedKey({ kind: 'artist', id: a.id }));
      for (const a of albums) seen.delete(seedKey({ kind: 'album', id: a.id }));
    }
  }
  return rows;
}
