/**
 * What a car screen lists (F52): the library as rows for CarPlay's list templates, in pages that fit
 * the car's item limit. Framework-free, so Android Auto can take the same rows later. A row's id says
 * what a tap does (`album:<id>`, `track:<index>:<id>`, `page:<offset>`), and `parseCarRowId` reads it back.
 */
import { creditsArtist, findArtist } from './artists';
import type { Album, Artist, Playlist, Track } from './models';
import { sortAlbumTracks, sortItems } from './sort';

/** One row of a car list. `imageId` is the server's image; `symbol` a system icon when there is none. */
export interface CarRow {
  id: string;
  text: string;
  detail?: string;
  imageId?: string;
  symbol?: string;
  /** Opens another list (shows a chevron); rows that play have none. */
  disclosure?: boolean;
  /** The song playing now, marked in the list. */
  playing?: boolean;
}

/** The translated words the rows need; the app passes `t`. */
export type CarLabel = (key: string, options?: Record<string, unknown>) => string;

export type CarRowAction =
  | { kind: 'artists' | 'albums' | 'playlists' | 'shuffleAll' }
  | { kind: 'artist' | 'album' | 'playlist' | 'mix'; id: string }
  | { kind: 'track'; index: number; id: string }
  | { kind: 'page'; offset: number };

export function parseCarRowId(id: string): CarRowAction | null {
  const at = id.indexOf(':');
  const kind = at < 0 ? id : id.slice(0, at);
  const rest = at < 0 ? '' : id.slice(at + 1);
  switch (kind) {
    case 'artists':
    case 'albums':
    case 'playlists':
    case 'shuffleAll':
      return at < 0 ? { kind } : null;
    case 'artist':
    case 'album':
    case 'playlist':
    case 'mix':
      return rest ? { kind, id: rest } : null;
    case 'track': {
      const sep = rest.indexOf(':');
      const index = sep < 0 ? NaN : Number(rest.slice(0, sep));
      const trackId = sep < 0 ? '' : rest.slice(sep + 1);
      if (!Number.isInteger(index) || index < 0 || !trackId) return null;
      return { kind, index, id: trackId };
    }
    case 'page': {
      const n = Number(rest);
      if (!rest || !Number.isInteger(n) || n < 0) return null;
      return { kind, offset: n };
    }
    default:
      return null;
  }
}

/** The fewest rows a page can have: one row of content between Previous and More. */
const MIN_ROWS = 3;

export interface CarPage<T> {
  items: T[];
  /** Index in the whole list of the first item shown. */
  offset: number;
  total: number;
  /** Offset of the page before, or null on the first page. */
  previous: number | null;
  /** Offset of the page after, or null on the last page. */
  next: number | null;
}

/**
 * The page of `all` that starts at `offset`, in at most `maxRows` rows counting the Previous and
 * More rows. A list that fits shows whole without either. Otherwise every page holds `maxRows - 2`
 * items, so pages start at fixed offsets and Previous leads back to the same page; an offset in
 * between (or past the end) snaps to the page holding it.
 */
export function carPage<T>(all: readonly T[], offset: number, maxRows: number): CarPage<T> {
  const total = all.length;
  const max = Math.max(MIN_ROWS, Math.floor(maxRows));
  if (total <= max) return { items: [...all], offset: 0, total, previous: null, next: null };
  const size = max - 2;
  const last = Math.floor((total - 1) / size) * size;
  const start = Math.min(last, Math.max(0, Math.floor(offset / size) * size));
  const end = Math.min(total, start + size);
  return {
    items: all.slice(start, end),
    offset: start,
    total,
    previous: start > 0 ? start - size : null,
    next: end < total ? end : null,
  };
}

/** The page's rows with Previous above and More below, each naming the range it opens. */
export function pagedRows<T>(
  page: CarPage<T>,
  toRow: (item: T, index: number) => CarRow,
  label: CarLabel,
): CarRow[] {
  const rows = page.items.map((item, i) => toRow(item, page.offset + i));
  const range = (from: number, size: number) => ({
    from: from + 1,
    to: Math.min(page.total, from + size),
    total: page.total,
  });
  if (page.previous !== null) {
    rows.unshift({
      id: `page:${page.previous}`,
      text: label('carplay.previous'),
      detail: label('carplay.range', range(page.previous, page.offset - page.previous)),
      symbol: 'chevron.up',
    });
  }
  if (page.next !== null) {
    rows.push({
      id: `page:${page.next}`,
      text: label('carplay.more'),
      detail: label('carplay.range', range(page.next, page.next - page.offset)),
      symbol: 'chevron.down',
    });
  }
  return rows;
}

/** The Library tab: one row per list. */
export function libraryRows(label: CarLabel): CarRow[] {
  return [
    { id: 'artists', text: label('carplay.artists'), symbol: 'music.mic', disclosure: true },
    { id: 'albums', text: label('carplay.albums'), symbol: 'square.stack', disclosure: true },
    {
      id: 'playlists',
      text: label('carplay.playlists'),
      symbol: 'music.note.list',
      disclosure: true,
    },
  ];
}

/** The artists the phone's library shows (album artists when the server has them), by name. */
export function carArtists(snapshot: { artists: Artist[]; albumArtists: Artist[] }): Artist[] {
  return sortItems(
    snapshot.albumArtists.length ? snapshot.albumArtists : snapshot.artists,
    'name',
    'asc',
  );
}

export function carAlbums(albums: readonly Album[]): Album[] {
  return sortItems(albums, 'name', 'asc');
}

export function carPlaylists(playlists: readonly Playlist[]): Playlist[] {
  return sortItems(playlists, 'name', 'asc');
}

/** An artist's own albums, newest first, then the albums they appear on. */
export function artistAlbums(
  artist: Artist,
  albums: readonly Album[],
  tracks: readonly Track[],
): Album[] {
  const own = albums.filter((a) => creditsArtist(a, artist));
  const ownIds = new Set(own.map((a) => a.id));
  const appearsOn = new Set(
    tracks.filter((x) => x.albumId && creditsArtist(x, artist)).map((x) => x.albumId),
  );
  const guest = albums.filter((a) => !ownIds.has(a.id) && appearsOn.has(a.id));
  return [...sortItems(own, 'year', 'desc'), ...sortItems(guest, 'name', 'asc')];
}

/** Every cached song of an album, in disc and track order. */
export function albumTracks(albumId: string, tracks: readonly Track[]): Track[] {
  return sortAlbumTracks(tracks.filter((x) => x.albumId === albumId));
}

export function artistRow(artist: Artist, label: CarLabel): CarRow {
  return {
    id: `artist:${artist.id}`,
    text: artist.name || label('library.unknownArtist'),
    ...(artist.imageId ? { imageId: artist.imageId } : { symbol: 'music.mic' }),
    disclosure: true,
  };
}

export function albumRow(album: Album, label: CarLabel): CarRow {
  const detail = [album.artistName, album.year].filter((x) => x !== undefined && x !== '');
  return {
    id: `album:${album.id}`,
    text: album.title || label('library.untitled'),
    ...(detail.length ? { detail: detail.join(' · ') } : {}),
    ...(album.imageId ? { imageId: album.imageId } : { symbol: 'square.stack' }),
    disclosure: true,
  };
}

export function playlistRow(playlist: Playlist, label: CarLabel): CarRow {
  return {
    id: `playlist:${playlist.id}`,
    text: playlist.name || label('library.untitled'),
    detail: label('carplay.songCount', { count: playlist.trackCount }),
    ...(playlist.imageId ? { imageId: playlist.imageId } : { symbol: 'music.note.list' }),
    disclosure: true,
  };
}

/**
 * A song row. The id carries the song's place in the list it plays from and its id, so a tap on a
 * list that changed since it was drawn still plays the song the driver saw.
 */
export function trackRow(
  track: Track,
  index: number,
  label: CarLabel,
  playingId?: string | null,
): CarRow {
  return {
    id: `track:${index}:${track.id}`,
    text: track.title || label('library.untitled'),
    detail: track.artistName || label('library.unknownArtist'),
    ...(track.imageId ? { imageId: track.imageId } : { symbol: 'music.note' }),
    ...(playingId && track.id === playingId ? { playing: true } : {}),
  };
}

/** Songs played most lately first, from the cache's last-played dates. */
export function recentlyPlayed(tracks: readonly Track[], limit: number): Track[] {
  return tracks
    .filter((t) => t.lastPlayed)
    .sort((a, b) => Date.parse(b.lastPlayed ?? '') - Date.parse(a.lastPlayed ?? ''))
    .slice(0, limit);
}

/**
 * The artists a mix starts from: the ones heard most lately, then the most played, then favourites,
 * each once. Each becomes a server instant mix seeded by that artist.
 */
export function mixArtists(
  snapshot: { tracks: readonly Track[]; artists: Artist[]; albumArtists: Artist[] },
  limit: number,
): Artist[] {
  const pool = [...snapshot.artists, ...snapshot.albumArtists];
  const out: Artist[] = [];
  const seen = new Set<string>();
  const add = (artist: Artist | undefined) => {
    if (!artist || out.length >= limit) return;
    const key = artist.name.trim().toLowerCase() || artist.id;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(artist);
  };
  const byTrack = (t: Track) => findArtist(pool, t.artistIds[0], t.artistName);
  for (const t of recentlyPlayed(snapshot.tracks, snapshot.tracks.length)) add(byTrack(t));
  for (const t of sortItems(
    snapshot.tracks.filter((x) => x.playCount > 0),
    'playCount',
    'desc',
  )) {
    add(byTrack(t));
  }
  for (const a of sortItems(
    pool.filter((x) => x.isFavorite),
    'name',
    'asc',
  ))
    add(a);
  return out;
}

/** The Mixes tab: Shuffle all, then one mix per artist. */
export function mixRows(artists: readonly Artist[], label: CarLabel, hasSongs: boolean): CarRow[] {
  const rows: CarRow[] = hasSongs
    ? [{ id: 'shuffleAll', text: label('carplay.shuffleAll'), symbol: 'shuffle' }]
    : [];
  for (const artist of artists) {
    rows.push({
      id: `mix:${artist.id}`,
      text: label('carplay.mixFor', { name: artist.name || label('library.unknownArtist') }),
      detail: label('carplay.mixDetail'),
      ...(artist.imageId
        ? { imageId: artist.imageId }
        : { symbol: 'dot.radiowaves.left.and.right' }),
    });
  }
  return rows;
}
