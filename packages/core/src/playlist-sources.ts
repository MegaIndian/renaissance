/**
 * The files a playlist import reads besides Exportify's (F64): Apple Music's text and XML exports,
 * TuneMyMusic and Soundiiz CSVs, YouTube Music from Google Takeout, and any other CSV once its
 * columns are named. Pure: text in, `CsvTrack` rows out, which go through the matcher in
 * `playlist-import` unchanged.
 *
 * - `decodeText` reads the bytes: UTF-16 (Apple's "Export Playlist…" text file), UTF-8 with or
 *   without a byte-order mark, and Windows-1252 when the bytes are not UTF-8.
 * - `detectSource` names the source from the headers (or the XML), and `inspectSource` lists what a
 *   screen needs to ask: the columns of a CSV it does not know, and the playlists in a file that
 *   holds several.
 * - `readSource` turns the text into rows for the chosen source.
 */
import {
  CsvFormatError,
  normalizeIsrc,
  normalizeText,
  parseCsv,
  parseExportify,
} from './playlist-import';
import type { CsvTrack, ParsedPlaylist } from './playlist-import';

export type ImportSource =
  | 'spotify'
  | 'appleText'
  | 'appleXml'
  | 'tuneMyMusic'
  | 'soundiiz'
  | 'youtubeSongs'
  | 'youtubePlaylist'
  | 'generic';

/** Every source, in the order a screen lists them. */
export const IMPORT_SOURCES: readonly ImportSource[] = [
  'spotify',
  'appleText',
  'appleXml',
  'youtubeSongs',
  'youtubePlaylist',
  'tuneMyMusic',
  'soundiiz',
  'generic',
];

/**
 * A file the chosen source cannot read: nothing in it (`empty`), no title or artist column
 * (`columns`), XML that is not an Apple Music plist (`xml`), or a YouTube playlist that holds only
 * video ids and came without the library's songs file to name them (`videoIds`).
 */
export class SourceFormatError extends Error {
  constructor(readonly reason: 'empty' | 'columns' | 'xml' | 'videoIds') {
    super(`The file cannot be read as this source (${reason})`);
    this.name = 'SourceFormatError';
  }
}

/** The columns a CSV's songs are read from, by position; -1 for a column the file lacks. */
export interface ColumnMapping {
  title: number;
  artist: number;
  album: number;
  duration: number;
}

/** A playlist inside a file that holds several (an Apple Music library, a TuneMyMusic export). */
export interface PlaylistChoice {
  name: string;
  count: number;
}

export interface SourceInspection {
  /** A CSV's first row, for the column step; empty for XML. */
  header: string[];
  /** Up to three rows after the header, to show what each column holds. */
  sample: string[][];
  /** The columns guessed from the header names. */
  mapping: ColumnMapping;
  /** The playlists in the file; empty when it is one list. */
  playlists: PlaylistChoice[];
  /**
   * Whether a screen should ask which playlist (or every song): several playlists, or a whole Apple
   * Music library with even one, where every song is as likely as that one list.
   */
  askPlaylist: boolean;
}

export interface SourceOptions {
  /** For `generic`: the columns to read. Without it, the columns are guessed from the header. */
  mapping?: ColumnMapping;
  /** One playlist from `inspectSource(...).playlists`, by position; without it, every song. */
  playlist?: number;
  /** For a YouTube playlist that holds only video ids: the text of `music-library-songs.csv`. */
  songs?: string;
}

export interface SourceResult extends ParsedPlaylist {
  /** The playlist's own name when the file holds one (Apple XML, a chosen playlist). */
  name?: string;
  /** YouTube videos the songs file does not name, left out. */
  unnamed: number;
}

// ---------------------------------------------------------------------------------------------
// Bytes

/**
 * The file's text. A byte-order mark names the encoding; without one, zero bytes in every other
 * place mean UTF-16; otherwise UTF-8, or Windows-1252 when the bytes are not valid UTF-8 (an old
 * Windows export).
 */
export function decodeText(bytes: Uint8Array): string {
  const [a, b, c] = bytes;
  if (a === 0xff && b === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (a === 0xfe && b === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  if (a === 0xef && b === 0xbb && c === 0xbf) return new TextDecoder('utf-8').decode(bytes);
  if (bytes.length >= 4) {
    if (bytes[0] !== 0 && bytes[1] === 0 && bytes[3] === 0) {
      return new TextDecoder('utf-16le').decode(bytes);
    }
    if (bytes[0] === 0 && bytes[1] !== 0 && bytes[2] === 0) {
      return new TextDecoder('utf-16be').decode(bytes);
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

// ---------------------------------------------------------------------------------------------
// Tables

/** Tab, semicolon or comma: whichever the first line holds most of outside quotes. */
function sniffDelimiter(text: string): string {
  const counts: Record<string, number> = { '\t': 0, ';': 0, ',': 0 };
  let quoted = false;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '\n' || c === '\r')) {
      if (counts['\t'] || counts[';'] || counts[',']) break;
    } else if (!quoted && c in counts) counts[c] = (counts[c] ?? 0) + 1;
  }
  const tab = counts['\t'] ?? 0;
  const semi = counts[';'] ?? 0;
  const comma = counts[','] ?? 0;
  if (tab && tab >= comma && tab >= semi) return '\t';
  return semi > comma ? ';' : ',';
}

/** The rows of a CSV, tab- or semicolon-separated file. */
export function readTable(text: string): string[][] {
  const delimiter = sniffDelimiter(text);
  if (delimiter !== '\t') return parseCsv(text, delimiter);
  // Tab-separated files (Apple Music's text export) never quote: a cell that starts with `"` is
  // text, not the start of a field that runs on over tabs and lines.
  return text
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\r|\n/)
    .filter((line) => line !== '')
    .map((line) => line.split('\t'));
}

const headerKey = (cell: string): string => cell.trim().toLowerCase().replace(/\s+/g, ' ');

function find(header: readonly string[], names: readonly string[]): number {
  for (const name of names) {
    const at = header.indexOf(name);
    if (at >= 0) return at;
  }
  return -1;
}

const NAMES = {
  title: [
    'track name',
    'song title',
    'title',
    'name',
    'song',
    'track',
    'track title',
    'song name',
    'video title',
  ],
  artist: [
    'artist name(s)',
    'artist names',
    'artist name',
    'artist',
    'artists',
    'artist name 1',
    'performer',
    'channel',
    'channel title',
  ],
  album: ['album name', 'album title', 'album', 'release'],
  duration: [
    'duration (ms)',
    'track duration (ms)',
    'duration_ms',
    'duration',
    'time',
    'length',
    'total time',
  ],
} as const;

/** The columns a header names, by the usual names; -1 where none fits. */
export function guessMapping(header: readonly string[]): ColumnMapping {
  const keys = header.map(headerKey);
  return {
    title: find(keys, NAMES.title),
    artist: find(keys, NAMES.artist),
    album: find(keys, NAMES.album),
    duration: find(keys, NAMES.duration),
  };
}

/**
 * Milliseconds from a length cell: `3:45` and `1:02:03`, or a number, read as seconds below 10,000
 * and as milliseconds from there (no song runs 10,000 seconds; no song is under 10 seconds in
 * milliseconds).
 */
export function parseDuration(cell: string): number | undefined {
  const value = cell.trim();
  if (!value) return undefined;
  if (/^\d{1,3}(?::\d{1,2}){1,2}(?:\.\d+)?$/.test(value)) {
    const seconds = value.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
    return seconds > 0 ? Math.round(seconds * 1000) : undefined;
  }
  const number = Number(value.replace(',', '.'));
  if (!Number.isFinite(number) || number <= 0) return undefined;
  return Math.round(number < 10_000 ? number * 1000 : number);
}

interface Columns {
  title: number;
  artists: readonly number[];
  album: number;
  duration: number;
  isrc: number;
}

type Clean = (title: string, artists: string[]) => { title: string; artists: string[] };

/** The rows as songs; `onTrack` hears each song with the row it came from. */
function rowsToTracks(
  rows: readonly string[][],
  columns: Columns,
  clean?: Clean,
  onTrack?: (track: CsvTrack, row: readonly string[]) => void,
): { tracks: CsvTrack[]; skipped: number } {
  const cell = (row: readonly string[], at: number): string =>
    at < 0 ? '' : (row[at] ?? '').trim();
  const tracks: CsvTrack[] = [];
  let skipped = 0;
  for (const row of rows) {
    let title = cell(row, columns.title);
    let artists = columns.artists.flatMap((at) => splitCredit(cell(row, at)));
    if (clean) ({ title, artists } = clean(title, artists));
    if (!title) {
      skipped++;
      continue;
    }
    const track: CsvTrack = {
      index: tracks.length,
      title,
      artists,
      album: cell(row, columns.album),
    };
    const duration = parseDuration(cell(row, columns.duration));
    if (duration !== undefined) track.durationMs = duration;
    const isrc = normalizeIsrc(cell(row, columns.isrc));
    if (isrc) track.isrc = isrc;
    tracks.push(track);
    onTrack?.(track, row);
  }
  return { tracks, skipped };
}

/** The names in an artist cell: `A; B` and `A / B` split; commas stay, as in "Tyler, The Creator". */
function splitCredit(cell: string): string[] {
  return cell
    .split(/[;/]/)
    .map((name) => name.trim())
    .filter(Boolean);
}

function done(
  parsed: { tracks: CsvTrack[]; skipped: number },
  extra: { name?: string; unnamed?: number } = {},
): SourceResult {
  if (!parsed.tracks.length) throw new SourceFormatError('empty');
  const result: SourceResult = { ...parsed, unnamed: extra.unnamed ?? 0 };
  if (extra.name) result.name = extra.name;
  return result;
}

/**
 * The playlist name a file suggests: `my_road_trip.csv` → `my road trip`; Takeout's
 * `Road trip-videos.csv` → `Road trip`.
 */
export function nameFromFile(fileName: string): string {
  return fileName
    .replace(/\.(?:csv|tsv|txt|xml)$/i, '')
    .replace(/-videos$/i, '')
    .replace(/_+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------------------------
// Detection

/** The first rows of a table, enough to name its source without reading a large file twice. */
function head(text: string): string[][] {
  return readTable(text.slice(0, 64 * 1024)).slice(0, 4);
}

function looksLikeXml(text: string): boolean {
  const start = text.trimStart().slice(0, 200);
  return (
    start.startsWith('<?xml') || start.startsWith('<!DOCTYPE plist') || start.startsWith('<plist')
  );
}

/**
 * The source a file most likely comes from, from its headers (or its XML). A CSV whose header is
 * none of the known ones is `generic`; `inspectSource` says whether its columns can be guessed.
 */
export function detectSource(text: string): ImportSource {
  if (looksLikeXml(text)) return 'appleXml';
  const rows = head(text);
  const header = (rows[0] ?? []).map(headerKey);
  const has = (name: string): boolean => header.includes(name);
  if (has('video id') || (has('playlist id') && has('channel id'))) {
    return has('song title') ? 'youtubeSongs' : 'youtubePlaylist';
  }
  if (has('playlist name') && has('track name') && has('artist name')) return 'tuneMyMusic';
  if (has('artist name(s)') || has('track uri')) return 'spotify';
  if (has('name') && has('artist') && has('time') && sniffDelimiter(text) === '\t') {
    return 'appleText';
  }
  if (has('title') && has('artist') && has('isrc') && header.every((h) => SOUNDIIZ.has(h))) {
    return 'soundiiz';
  }
  return 'generic';
}

/** Soundiiz's columns (its CSV export names nothing else). */
const SOUNDIIZ = new Set(['title', 'artist', 'album', 'isrc', 'duration', 'playlist', 'type', '']);

// ---------------------------------------------------------------------------------------------
// Reading

/** What a screen shows before matching: the header and sample of a CSV, the playlists in the file. */
export function inspectSource(text: string, source: ImportSource): SourceInspection {
  if (source === 'appleXml') {
    const library = appleLibrary(text);
    const playlists = library.playlists.map(({ name, ids }) => ({ name, count: ids.length }));
    return {
      header: [],
      sample: [],
      mapping: { title: -1, artist: -1, album: -1, duration: -1 },
      playlists,
      askPlaylist: playlists.length > 1 || (library.whole && playlists.length > 0),
    };
  }
  const rows = readTable(text);
  const header = rows[0] ?? [];
  const named = source === 'tuneMyMusic' || source === 'soundiiz' ? tablePlaylists(rows) : [];
  const playlists = named.length > 1 ? named : [];
  return {
    header,
    sample: rows.slice(1, 4),
    mapping: guessMapping(header),
    playlists,
    askPlaylist: playlists.length > 1,
  };
}

/**
 * The songs in `text`, read as `source`. Throws `SourceFormatError` when the file is not that
 * source (or a generic CSV has no title or artist column).
 */
export function readSource(
  text: string,
  source: ImportSource,
  options: SourceOptions = {},
): SourceResult {
  switch (source) {
    case 'spotify':
      try {
        return { ...parseExportify(text), unnamed: 0 };
      } catch (error) {
        if (error instanceof CsvFormatError) throw new SourceFormatError(error.reason);
        throw error;
      }
    case 'appleXml':
      return readAppleXml(text, options.playlist);
    case 'youtubeSongs':
      return done(readYoutubeSongs(readTable(text), false).parsed);
    case 'youtubePlaylist':
      return readYoutubePlaylist(text, options.songs);
    default:
      return readColumns(text, source, options);
  }
}

function readColumns(
  text: string,
  source: 'appleText' | 'generic' | 'tuneMyMusic' | 'soundiiz',
  options: SourceOptions,
): SourceResult {
  const rows = readTable(text);
  const header = rows[0];
  if (!header) throw new SourceFormatError('empty');
  const keys = header.map(headerKey);
  const mapping = (source === 'generic' && options.mapping) || guessMapping(header);
  if (mapping.title < 0 || mapping.artist < 0) throw new SourceFormatError('columns');
  let body = rows.slice(1);
  let name: string | undefined;
  if (source === 'tuneMyMusic' || source === 'soundiiz') {
    const at = find(keys, ['playlist name', 'playlist']);
    const named = tablePlaylists(rows);
    const chosen = options.playlist !== undefined ? named[options.playlist] : undefined;
    if (at >= 0 && chosen) {
      body = body.filter((row) => (row[at] ?? '').trim() === chosen.name);
      name = chosen.name;
    } else if (named.length === 1) name = named[0]?.name;
  }
  const columns: Columns = {
    title: mapping.title,
    artists: [mapping.artist],
    album: mapping.album,
    duration: mapping.duration,
    isrc: find(keys, ['isrc']),
  };
  return done(rowsToTracks(body, columns), name ? { name } : {});
}

/** The playlists named in a TuneMyMusic or Soundiiz CSV's playlist column, in first-seen order. */
function tablePlaylists(rows: readonly string[][]): PlaylistChoice[] {
  const keys = (rows[0] ?? []).map(headerKey);
  const at = find(keys, ['playlist name', 'playlist']);
  if (at < 0) return [];
  const counts = new Map<string, number>();
  for (const row of rows.slice(1)) {
    const name = (row[at] ?? '').trim();
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => ({ name, count }));
}

// ---------------------------------------------------------------------------------------------
// YouTube Music (Google Takeout)

/** Words in a bracket that say how a video was posted, not which recording it is. */
const VIDEO_NOISE =
  /\b(?:official|officiel|video|audio|lyrics?|visuali[sz]er|hd|hq|4k|mv|m\/v|clip|full song|color coded)\b/i;
/** Words worth keeping from a noisy bracket: they name another recording. */
const VIDEO_KEEP =
  /\b(?:live|acoustic|remix|instrumental|unplugged|cover|sped up|slowed|demo|extended)\b/gi;
// A bracket's body cannot hold another bracket, so these run in linear time on any title.
const VIDEO_BRACKET = /[([]([^()[\]]*)[)\]]/g;

/**
 * The artist names a channel stands for: `Artist - Topic` → `Artist`; `AdeleVEVO` → `Adele`;
 * `TaylorSwiftVEVO` → `Taylor Swift` and `TaylorSwift`, since a name like `McFly` or `JoJo` is
 * written in camel case itself.
 */
export function channelNames(channel: string): string[] {
  const name = channel.trim();
  if (name.toLowerCase().endsWith(' - topic')) return [name.slice(0, -' - topic'.length).trim()];
  if (isVevo(name)) {
    const base = name.slice(0, -4).trim();
    const spaced = base.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2');
    return spaced === base ? [base] : [spaced, base];
  }
  return name ? [name] : [];
}

const isVevo = (name: string): boolean => /vevo$/i.test(name) && name.length > 4;

/** Words after ` - ` that name a version of the song, not the song: the title stays whole. */
const VERSION_AFTER_DASH =
  /\b(?:live|remaster(?:ed)?|edit|version|remix|mix|acoustic|demo|mono|stereo|session|unplugged|instrumental|extended)\b/i;

/**
 * A video's title and channel as a song's title and artists: posting noise (`(Official Video)`,
 * `[Lyrics]`, `| Album Name`) goes, a live or remix word in that bracket stays, and with `split`,
 * `Artist - Title` on a channel that is not an `- Topic` one is split (a Topic channel's titles are
 * the song's own, so ` - ` there is part of the title).
 */
export function cleanYoutube(
  title: string,
  artists: readonly string[],
  split = true,
): { title: string; artists: string[] } {
  const topic = artists.some((a) => a.trim().toLowerCase().endsWith(' - topic'));
  const names = [...new Set(artists.flatMap(channelNames))];
  let clean = title.replace(VIDEO_BRACKET, (whole, words: string) => {
    if (!VIDEO_NOISE.test(words)) return whole;
    const keep = words.match(VIDEO_KEEP);
    return keep ? `(${keep.map(capitalise).join(' ')})` : '';
  });
  for (const cut of [' | ', ' // ']) {
    const at = clean.indexOf(cut);
    if (at > 0) clean = clean.slice(0, at);
  }
  clean = clean.replace(/\s+/g, ' ').trim();
  if (split && !topic) {
    const at = clean.indexOf(' - ');
    const left = at > 0 ? clean.slice(0, at).trim() : '';
    const right = at > 0 ? clean.slice(at + 3).trim() : '';
    // Spaces aside, so `KevinMacLeodVEVO` is Kevin MacLeod's own channel.
    const squash = (name: string): string => normalizeText(name).replace(/ /g, '');
    const own = names.some((n) => squash(n) === squash(left));
    // `Artist - Title`, unless the part after the dash names a version ("Hello - Live at the BBC")
    // on the artist's own (VEVO) channel or anyone else's that does not open with the artist.
    // Brackets aside: "Paper Lanterns (Live)" names a song, "Live at the BBC" a version.
    const version = VERSION_AFTER_DASH.test(right.replace(VIDEO_BRACKET, ''));
    const vevo = artists.some((a) => isVevo(a.trim()));
    if (left && right && (own || (!version && !vevo))) return { title: right, artists: [left] };
  }
  return { title: clean, artists: names };
}

function capitalise(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

/**
 * `music-library-songs.csv` (Video ID, Song Title, Album Title, Artist Name 1, Artist Name 2, …), or
 * with `split`, a playlist CSV with title and channel columns.
 */
function readYoutubeSongs(
  rows: readonly string[][],
  split: boolean,
): {
  parsed: { tracks: CsvTrack[]; skipped: number };
  byId: Map<string, CsvTrack>;
} {
  const header = (rows[0] ?? []).map(headerKey);
  const title = find(header, ['song title', 'title', 'video title']);
  if (title < 0) throw new SourceFormatError('columns');
  const artists = header.flatMap((h, i) =>
    /^artist name(?: \d+)?$|^artist names$|^artists?$|^channel(?: title)?$/.test(h) ? [i] : [],
  );
  const id = find(header, ['video id']);
  const columns: Columns = {
    title,
    artists,
    album: find(header, ['album title', 'album']),
    duration: find(header, ['duration', 'duration seconds', 'length']),
    isrc: -1,
  };
  const byId = new Map<string, CsvTrack>();
  const parsed = rowsToTracks(
    rows.slice(1),
    columns,
    (t, a) => cleanYoutube(t, a, split),
    (track, row) => {
      const videoId = id < 0 ? '' : (row[id] ?? '').trim();
      if (videoId) byId.set(videoId, track);
    },
  );
  return { parsed, byId };
}

/**
 * A Takeout playlist CSV. The current one is `Video ID, Playlist Video Creation Timestamp`; an older
 * one starts with the playlist's own details (`Playlist ID, Channel ID, …, Title, …`), a blank line,
 * then `Video ID, Time Added`. Both name only videos, so the songs come from the library's songs
 * file. A playlist CSV with title and channel columns (from another tool) reads on its own.
 */
function readYoutubePlaylist(text: string, songs: string | undefined): SourceResult {
  const rows = readTable(text);
  let name: string | undefined;
  let start = 0;
  const first = (rows[0] ?? []).map(headerKey);
  if (first.includes('playlist id')) {
    const titleAt = find(first, ['title']);
    if (titleAt >= 0) name = (rows[1]?.[titleAt] ?? '').trim() || undefined;
    start = rows.findIndex((row, i) => i > 0 && row.some((c) => headerKey(c) === 'video id'));
    if (start < 0) throw new SourceFormatError('empty');
  }
  const header = (rows[start] ?? []).map(headerKey);
  const body = rows.slice(start + 1);
  if (find(header, ['title', 'video title', 'song title']) >= 0) {
    return done(readYoutubeSongs([rows[start] ?? [], ...body], true).parsed, name ? { name } : {});
  }
  const id = find(header, ['video id']);
  if (id < 0) throw new SourceFormatError('columns');
  if (!songs) throw new SourceFormatError('videoIds');
  const { byId } = readYoutubeSongs(readTable(songs), false);
  const tracks: CsvTrack[] = [];
  let skipped = 0;
  let unnamed = 0;
  for (const row of body) {
    const videoId = (row[id] ?? '').trim();
    if (!videoId) {
      skipped++;
      continue;
    }
    const song = byId.get(videoId);
    if (song) tracks.push({ ...song, index: tracks.length });
    else unnamed++;
  }
  if (!tracks.length && unnamed) return { tracks, skipped, unnamed, ...(name ? { name } : {}) };
  return done({ tracks, skipped }, { unnamed, ...(name ? { name } : {}) });
}

// ---------------------------------------------------------------------------------------------
// Apple Music XML (Library.xml, or File > Library > Export Playlist… as XML)

type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,4});/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const point =
        code[1] === 'x' || code[1] === 'X'
          ? parseInt(code.slice(2), 16)
          : parseInt(code.slice(1), 10);
      return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/**
 * A property list's value. A hand-made scanner (no regex over the whole file, so a 100 MB library
 * reads in one pass); throws `SourceFormatError('xml')` on anything it cannot follow.
 */
export function parsePlist(xml: string): PlistValue {
  let at = 0;
  interface Tag {
    name: string;
    close: boolean;
    empty: boolean;
  }
  const nextTag = (): Tag | null => {
    for (;;) {
      const open = xml.indexOf('<', at);
      if (open < 0) return null;
      if (xml.startsWith('<!--', open)) {
        const end = xml.indexOf('-->', open + 4);
        if (end < 0) throw new SourceFormatError('xml');
        at = end + 3;
        continue;
      }
      const end = xml.indexOf('>', open);
      if (end < 0) throw new SourceFormatError('xml');
      at = end + 1;
      const c = xml[open + 1];
      if (c === '?' || c === '!') continue;
      let body = xml.slice(open + 1, end).trim();
      const close = body.startsWith('/');
      const empty = body.endsWith('/');
      if (close) body = body.slice(1);
      if (empty) body = body.slice(0, -1);
      const space = body.search(/\s/);
      return { name: space < 0 ? body : body.slice(0, space), close, empty };
    }
  };
  const text = (name: string): string => {
    const end = xml.indexOf(`</${name}>`, at);
    if (end < 0) throw new SourceFormatError('xml');
    const value = xml.slice(at, end);
    at = end + name.length + 3;
    return decodeEntities(value);
  };
  const value = (tag: Tag | null): PlistValue => {
    if (!tag || tag.close) throw new SourceFormatError('xml');
    switch (tag.name) {
      case 'true':
      case 'false': {
        if (!tag.empty) nextTag();
        return tag.name === 'true';
      }
      case 'string':
      case 'date':
      case 'data':
      case 'key':
        return tag.empty ? '' : text(tag.name);
      case 'integer':
      case 'real': {
        const number = tag.empty ? NaN : Number(text(tag.name).trim());
        return Number.isFinite(number) ? number : 0;
      }
      case 'array': {
        const list: PlistValue[] = [];
        if (tag.empty) return list;
        for (
          let next = nextTag();
          next && !(next.close && next.name === 'array');
          next = nextTag()
        ) {
          list.push(value(next));
        }
        return list;
      }
      case 'dict': {
        // No prototype: a `__proto__` key in the file is a key like any other.
        const dict = Object.create(null) as { [key: string]: PlistValue };
        if (tag.empty) return dict;
        for (
          let next = nextTag();
          next && !(next.close && next.name === 'dict');
          next = nextTag()
        ) {
          if (next.name !== 'key') throw new SourceFormatError('xml');
          const key = String(value(next));
          dict[key] = value(nextTag());
        }
        return dict;
      }
      default:
        throw new SourceFormatError('xml');
    }
  };
  let tag = nextTag();
  if (tag?.name === 'plist') tag = nextTag();
  return value(tag);
}

interface AppleLibrary {
  /** Song id to song, in the library's order. */
  songs: Map<string, { title: string; artists: string[]; album: string; durationMs?: number }>;
  /** The person's playlists: no master list, no built-in Music or Podcasts lists, no folders. */
  playlists: { name: string; ids: string[] }[];
  /** A whole library (it has the master list), not one playlist exported as XML. */
  whole: boolean;
}

const isDict = (value: PlistValue | undefined): value is { [key: string]: PlistValue } =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The last library read, so a 100 MB Library.xml is parsed once for the screen and the import. */
let lastLibrary: { text: string; library: AppleLibrary } | null = null;

function appleLibrary(text: string): AppleLibrary {
  if (lastLibrary?.text === text) return lastLibrary.library;
  const library = readAppleLibrary(text);
  lastLibrary = { text, library };
  return library;
}

function readAppleLibrary(text: string): AppleLibrary {
  const root = parsePlist(text);
  if (!isDict(root) || !isDict(root['Tracks'])) throw new SourceFormatError('xml');
  const songs: AppleLibrary['songs'] = new Map();
  for (const [key, entry] of Object.entries(root['Tracks'])) {
    if (!isDict(entry)) continue;
    if (entry['Podcast'] === true || entry['Movie'] === true || entry['TV Show'] === true) continue;
    const id = String(entry['Track ID'] ?? key);
    const title = String(entry['Name'] ?? '').trim();
    const artist = String(entry['Artist'] ?? entry['Album Artist'] ?? '').trim();
    const song: { title: string; artists: string[]; album: string; durationMs?: number } = {
      title,
      artists: artist ? [artist] : [],
      album: String(entry['Album'] ?? '').trim(),
    };
    const time = entry['Total Time'];
    if (typeof time === 'number' && time > 0) song.durationMs = Math.round(time);
    songs.set(id, song);
  }
  const playlists: AppleLibrary['playlists'] = [];
  const lists = root['Playlists'];
  let whole = false;
  for (const list of Array.isArray(lists) ? lists : []) {
    if (!isDict(list)) continue;
    if (list['Master'] === true) whole = true;
    if (list['Master'] === true || list['Folder'] === true) continue;
    if (list['Distinguished Kind'] !== undefined) continue;
    const items = list['Playlist Items'];
    const ids = (Array.isArray(items) ? items : []).flatMap((item) =>
      isDict(item) && item['Track ID'] !== undefined ? [String(item['Track ID'])] : [],
    );
    playlists.push({ name: String(list['Name'] ?? '').trim(), ids });
  }
  return { songs, playlists, whole };
}

/**
 * Apple's XML: the chosen playlist, the only one when the file is one playlist exported as XML, or
 * every song in the library's order.
 */
function readAppleXml(text: string, playlist: number | undefined): SourceResult {
  const library = appleLibrary(text);
  const chosen =
    playlist !== undefined
      ? library.playlists[playlist]
      : !library.whole && library.playlists.length === 1
        ? library.playlists[0]
        : undefined;
  const ids = chosen ? chosen.ids : [...library.songs.keys()];
  const tracks: CsvTrack[] = [];
  let skipped = 0;
  for (const id of ids) {
    const song = library.songs.get(id);
    if (!song?.title) {
      skipped++;
      continue;
    }
    tracks.push({ index: tracks.length, ...song });
  }
  return done({ tracks, skipped }, chosen?.name ? { name: chosen.name } : {});
}
