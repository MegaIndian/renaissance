/**
 * Spotify playlist import from an Exportify CSV (F58). Pure: the CSV text and the library's songs go
 * in, one row per CSV song comes out, matched, uncertain (with up to three candidates) or missing.
 *
 * Matching, in order:
 * 1. ISRC, when the CSV has one and the library knows a song's ISRC (Jellyfin keeps it in the song's
 *    provider ids when the file is tagged with it; `jellyfinIsrcs` reads them).
 * 2. Exact: the same normalised title, a shared artist, and a duration within 3 s (or no duration
 *    on either side).
 * 3. Fuzzy: a confidence from title similarity (Dice on letter pairs, 60 %), artist similarity
 *    (25 %) and duration (15 %; without a duration, 70 % title and 30 % artist). A candidate whose
 *    title is under 0.6 alike is never the song; titles that agree only without their brackets,
 *    or differ in a number ("Part II"), score 0.8 at most, so such a row always waits for a pick.
 *    Version words that name the same recording (remaster, mono, radio edit) are dropped; those
 *    that name another (live, instrumental, acoustic, remix) are kept. At 0.9 or more, with an artist in common and the
 *    duration within 3 s, the row is matched; from 0.6 it is uncertain and the person picks from
 *    the top three; below 0.6 it is missing.
 *
 * Missing rows are what a request service can fetch later (`missingTracks`).
 */
import type { Track } from './models';

/** One song as the CSV names it. */
export interface CsvTrack {
  /** Position in the CSV, from 0, among the songs kept (the playlist keeps this order). */
  index: number;
  title: string;
  artists: string[];
  album: string;
  /** Milliseconds; absent when the CSV has no duration column or the cell is not a number. */
  durationMs?: number;
  /** Upper case, without hyphens. */
  isrc?: string;
  /** `spotify:track:...` (or `spotify:local:...` for a local file in Spotify). */
  uri?: string;
}

export interface ParsedPlaylist {
  tracks: CsvTrack[];
  /** Data rows left out because they had no title (an empty line in a hand-edited file). */
  skipped: number;
}

/** A CSV the import cannot read: nothing in it, or no title or artist column. */
export class CsvFormatError extends Error {
  constructor(readonly reason: 'empty' | 'columns') {
    super(reason === 'empty' ? 'The CSV has no rows' : 'The CSV has no title or artist column');
    this.name = 'CsvFormatError';
  }
}

export interface MatchCandidate {
  track: Track;
  /** 0 to 1. */
  confidence: number;
}

export type MatchedVia = 'isrc' | 'exact' | 'fuzzy' | 'confirmed';

export type ImportRow =
  | { status: 'matched'; source: CsvTrack; track: Track; via: MatchedVia; confidence: number }
  | { status: 'uncertain'; source: CsvTrack; candidates: MatchCandidate[] }
  | { status: 'missing'; source: CsvTrack; rejected?: boolean };

export type ImportStatus = ImportRow['status'];

/** The thresholds the matcher uses, exported so screens and docs can state them. */
export const MATCH_RULES = {
  /** Seconds a duration may differ for an artist and title match to count. */
  durationToleranceSeconds: 3,
  /** At or above this confidence (with a shared artist and the duration in tolerance), matched. */
  autoConfidence: 0.9,
  /** Below this, missing; between the two, uncertain. */
  minConfidence: 0.6,
  /** A candidate whose title is less alike than this is not the song, whatever the artist. */
  minTitle: 0.6,
  /**
   * The title score when titles agree only once brackets and ` - ` parts are gone, or differ in a
   * number ("Part I", "Part II"): low enough that the row is never matched without a pick.
   */
  looseTitle: 0.8,
  /** Candidates shown for an uncertain row. */
  candidates: 3,
} as const;

// ---------------------------------------------------------------------------------------------
// CSV

/**
 * RFC 4180 CSV: quoted fields, `""` for a quote inside one, commas and line breaks inside quotes,
 * CRLF, LF or CR line ends, a byte-order mark. Blank lines are dropped. `delimiter` reads a tab- or
 * semicolon-separated file the same way.
 */
export function parseCsv(text: string, delimiter = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  /** A quote opens a quoted field only as its first character; elsewhere it is a character. */
  let atStart = true;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const endRow = (): void => {
    row.push(field);
    field = '';
    atStart = true;
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };
  for (; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && atStart) {
      quoted = true;
      atStart = false;
    } else if (c === delimiter) {
      row.push(field);
      field = '';
      atStart = true;
    } else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else {
      field += c;
      atStart = false;
    }
  }
  if (field !== '' || row.length) endRow();
  return rows;
}

const COLUMNS = {
  title: ['track name', 'name', 'title', 'song', 'track'],
  artists: ['artist name(s)', 'artist names', 'artist name', 'artists', 'artist'],
  album: ['album name', 'album'],
  duration: ['duration (ms)', 'track duration (ms)', 'duration_ms', 'duration'],
  isrc: ['isrc'],
  uri: ['track uri', 'spotify uri', 'uri'],
} as const;

function column(header: string[], names: readonly string[]): number {
  for (const name of names) {
    const at = header.indexOf(name);
    if (at >= 0) return at;
  }
  return -1;
}

/**
 * The artists in an Exportify cell. Exportify joins them with commas and writes a comma inside a
 * name as `\,`; a plain comma inside a name ("Tyler, The Creator" from an older export) splits it,
 * which the matcher makes up for by also trying the whole cell as one name.
 */
export function splitArtists(cell: string): string[] {
  return cell
    .split(/(?<!\\),/)
    .map((name) => name.replace(/\\,/g, ',').trim())
    .filter(Boolean);
}

/** Exportify's CSV (exportify.net), or any CSV with a title and an artist column. */
export function parseExportify(text: string): ParsedPlaylist {
  const rows = parseCsv(text);
  const head = rows[0];
  if (!head) throw new CsvFormatError('empty');
  const header = head.map((h) => h.trim().toLowerCase());
  const at = {
    title: column(header, COLUMNS.title),
    artists: column(header, COLUMNS.artists),
    album: column(header, COLUMNS.album),
    duration: column(header, COLUMNS.duration),
    isrc: column(header, COLUMNS.isrc),
    uri: column(header, COLUMNS.uri),
  };
  if (at.title < 0 || at.artists < 0) throw new CsvFormatError('columns');
  const cell = (row: string[], index: number): string =>
    index < 0 ? '' : (row[index] ?? '').trim();
  const tracks: CsvTrack[] = [];
  let skipped = 0;
  for (const row of rows.slice(1)) {
    const title = cell(row, at.title);
    if (!title) {
      skipped++;
      continue;
    }
    const track: CsvTrack = {
      index: tracks.length,
      title,
      artists: splitArtists(cell(row, at.artists)),
      album: cell(row, at.album),
    };
    const duration = Number(cell(row, at.duration));
    if (cell(row, at.duration) && Number.isFinite(duration) && duration > 0) {
      track.durationMs = Math.round(duration);
    }
    const isrc = normalizeIsrc(cell(row, at.isrc));
    if (isrc) track.isrc = isrc;
    const uri = cell(row, at.uri);
    if (uri) track.uri = uri;
    tracks.push(track);
  }
  if (!tracks.length) throw new CsvFormatError('empty');
  return { tracks, skipped };
}

/** An ISRC in its stored form (upper case, no hyphens or spaces), or undefined when it is not one. */
export function normalizeIsrc(value: string | undefined | null): string | undefined {
  const isrc = (value ?? '').replace(/[-\s]/g, '').toUpperCase();
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc) ? isrc : undefined;
}

/** The playlist name a file suggests: `my_road_trip.csv` → `my road trip`. */
export function playlistNameFromFile(fileName: string): string {
  return fileName
    .replace(/\.csv$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------------------------
// Normalisation

const FOLD: Record<string, string> = {
  ø: 'o',
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ł: 'l',
  đ: 'd',
  ð: 'd',
  þ: 'th',
  ı: 'i',
};

/**
 * Lower case, accents off Latin letters (é → e; marks on other scripts stay, since they change the
 * word in Gujarati or Hindi), `&` → `and`, apostrophes dropped, every other mark a space.
 */
export function normalizeText(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[øßæœłđðþı]/g, (c) => FOLD[c] ?? c)
    .replace(/&/g, ' and ')
    .replace(/['’‘`´]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Words that name a release of the same recording: a remaster, a mono mix, the single or album
 * version, a radio edit. A bracket or ` - ` suffix made of these goes; the duration check still
 * tells an edit from the full length.
 */
const SAME_RECORDING =
  /\b(?:remaster(?:ed)?|re-?master(?:ed)?|re-?recorded|mono|stereo|single|album|radio edit|edit|version|deluxe|bonus(?: track)?|explicit|clean|original|\d{4})\b/i;
/**
 * Words that name another recording: these stay in the title, so a live take, an instrumental or a
 * remix is never the same song as the studio vocal.
 */
const OTHER_RECORDING =
  /\b(?:live|instrumental|karaoke|acoustic|remix(?:ed)?|(?<!original\s)mix|extended|demo|unplugged|orchestral|piano|acapella|a cappella|cover|sped up|slowed|reverb|nightcore|session|take|rehearsal)\b/i;
/** A bracket that names a featured artist: `(feat. X)`, `[with Y]`. */
// No leading whitespace in these, and a bracket's body cannot hold another bracket: each runs in
// linear time whatever the title (CodeQL js/polynomial-redos). The spaces left are collapsed by
// `normalizeText`.
const FEAT_BRACKET = /[([](?:feat\.?|ft\.?|featuring|with)\s[^()[\]]*[)\]]/gi;
const BRACKET = /[([]([^()[\]]*)[)\]]/g;
/** A ` - Remastered 2011` style suffix (Spotify's way of naming a version): the last one. */
const SUFFIX = /\s[-–—]\s(?=[^-–—]*$)([^-–—]*)$/;

function sameRecording(words: string): boolean {
  return SAME_RECORDING.test(words) && !OTHER_RECORDING.test(words);
}

/** `Song feat. X` without brackets. */
const FEAT = /\s(?:feat\.?|ft\.?|featuring)\s.*$/i;

/** The title with featured artists and version names removed, then `normalizeText`. */
export function normalizeTitle(title: string): string {
  return normalizeText(
    title
      .replace(FEAT_BRACKET, '')
      .replace(BRACKET, (whole, words: string) => (sameRecording(words) ? '' : whole))
      .replace(SUFFIX, (whole, words: string) => (sameRecording(words) ? '' : whole))
      .replace(FEAT, ''),
  );
}

/** Looser still: anything in brackets and anything after ` - ` goes too. */
function looseTitle(title: string): string {
  return normalizeText(
    title
      .replace(/[([][^()[\]]*[)\]]/g, '')
      .replace(/\s[-–—]\s.*$/, '')
      .replace(FEAT, ''),
  );
}

/** Each name a credit string holds: `A; B`, `A & B`, `A feat. B`, and the whole string too. */
function artistNames(values: readonly (string | undefined)[]): Set<string> {
  const names = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    const whole = normalizeText(value);
    if (whole) names.add(whole);
    for (const part of value.split(/;|\/|,|&|\bfeat\.?|\bft\.|\bfeaturing\b|\bx\b|\bvs\.?/i)) {
      const name = normalizeText(part);
      if (name) names.add(name);
    }
  }
  return names;
}

// ---------------------------------------------------------------------------------------------
// Similarity

type Grams = Map<string, number>;

function bigrams(value: string): Grams {
  const grams: Grams = new Map();
  for (let i = 0; i < value.length - 1; i++) {
    const gram = value.slice(i, i + 2);
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  return grams;
}

function dice(a: string, x: Grams, b: string, y: Grams): number {
  if (a === b) return a ? 1 : 0;
  if (a.length < 2 || b.length < 2) return 0;
  const [small, large] = x.size <= y.size ? [x, y] : [y, x];
  let common = 0;
  for (const [gram, count] of small) common += Math.min(count, large.get(gram) ?? 0);
  return (2 * common) / (a.length - 1 + (b.length - 1));
}

/** Sørensen–Dice on character pairs: 1 for the same text, 0 for nothing in common. */
export function similarity(a: string, b: string): number {
  return dice(a, bigrams(a), b, bigrams(b));
}

/** The best Dice two texts can reach from their lengths alone, to skip the count when it cannot pass. */
function diceCeiling(a: number, b: number): number {
  return a < 2 || b < 2 ? 0 : (2 * (Math.min(a, b) - 1)) / (a - 1 + (b - 1));
}

// ---------------------------------------------------------------------------------------------
// Index

interface Entry {
  track: Track;
  title: string;
  loose: string;
  artists: Set<string>;
  album: string;
  /** Title bigrams, made on first use. */
  grams?: Grams;
  looseGrams?: Grams;
  /** The title's numbers and part numerals, made on first use. */
  markers?: string;
}

/** The library prepared for matching; build it once per import. */
export interface MatchIndex {
  readonly entries: readonly Entry[];
  readonly byIsrc: ReadonlyMap<string, Entry[]>;
  readonly byTitle: ReadonlyMap<string, Entry[]>;
  readonly byArtist: ReadonlyMap<string, Entry[]>;
  readonly byToken: ReadonlyMap<string, Entry[]>;
}

function push<K>(map: Map<K, Entry[]>, key: K, entry: Entry): void {
  const list = map.get(key);
  if (list) list.push(entry);
  else map.set(key, [entry]);
}

function tokens(title: string): string[] {
  return [...new Set(title.split(' ').filter((t) => t.length > 1))];
}

/**
 * The library's songs keyed by ISRC, normalised title, artist and title word. `isrcs` maps a song
 * id to its ISRC, for a library whose songs carry one.
 */
export function buildMatchIndex(
  tracks: readonly Track[],
  isrcs: ReadonlyMap<string, string> = new Map(),
): MatchIndex {
  const entries: Entry[] = [];
  const byIsrc = new Map<string, Entry[]>();
  const byTitle = new Map<string, Entry[]>();
  const byArtist = new Map<string, Entry[]>();
  const byToken = new Map<string, Entry[]>();
  for (const track of tracks) {
    const entry: Entry = {
      track,
      title: normalizeTitle(track.title),
      loose: looseTitle(track.title),
      artists: artistNames([
        track.artistName,
        track.albumArtistName,
        ...(track.artistCredits ?? []).map((c) => c.name),
      ]),
      album: normalizeTitle(track.albumTitle ?? ''),
    };
    if (!entry.title) continue;
    entries.push(entry);
    const isrc = normalizeIsrc(isrcs.get(track.id));
    if (isrc) push(byIsrc, isrc, entry);
    push(byTitle, entry.title, entry);
    if (entry.loose && entry.loose !== entry.title) push(byTitle, entry.loose, entry);
    for (const artist of entry.artists) push(byArtist, artist, entry);
    for (const token of tokens(entry.title)) push(byToken, token, entry);
  }
  return { entries, byIsrc, byTitle, byArtist, byToken };
}

// ---------------------------------------------------------------------------------------------
// Matching

/**
 * Songs compared per CSV row through a title word: the three rarest words, and only words that at
 * most 200 songs share ("love" in a big library names thousands and finds nothing the artist and
 * title lookups did not).
 */
const TOKEN_POSTINGS = 3;
const TOKEN_CAP = 200;

interface Scored {
  entry: Entry;
  confidence: number;
  artist: number;
  durationOk: boolean;
  exact: boolean;
}

function durationDelta(source: CsvTrack, track: Track): number | null {
  if (source.durationMs === undefined || !track.duration) return null;
  return Math.abs(source.durationMs / 1000 - track.duration);
}

/**
 * The numbers and part numerals in a normalised title ("part ii", "no 5", "1999"). Two titles that
 * differ only there are different songs, however alike the letters: never more than uncertain.
 */
function markers(title: string): string {
  return title
    .split(' ')
    .filter((word) => /^(?:\d+|ii|iii|iv|v|vi|vii|viii|ix|x)$/.test(word))
    .join(' ');
}

/** The normalised forms of one CSV song, made once and compared with every candidate. */
interface Probe {
  source: CsvTrack;
  title: string;
  markers: string;
  loose: string;
  grams: Grams;
  looseGrams: Grams;
  artists: Set<string>;
  album: string;
}

function probe(source: CsvTrack): Probe {
  const title = normalizeTitle(source.title);
  const loose = looseTitle(source.title);
  return {
    source,
    title,
    markers: markers(title),
    loose,
    grams: bigrams(title),
    looseGrams: bigrams(loose),
    artists: artistNames([...source.artists, source.artists.join(', ')]),
    album: normalizeTitle(source.album),
  };
}

function titleScore(p: Probe, entry: Entry): number {
  if (p.title === entry.title) return 1;
  const cap = p.markers === (entry.markers ??= markers(entry.title)) ? 1 : MATCH_RULES.looseTitle;
  if (p.loose && (p.loose === entry.loose || p.loose === entry.title || p.title === entry.loose)) {
    return MATCH_RULES.looseTitle;
  }
  return Math.min(cap, fuzzyTitle(p, entry));
}

function fuzzyTitle(p: Probe, entry: Entry): number {
  let best = 0;
  if (diceCeiling(p.title.length, entry.title.length) >= MATCH_RULES.minTitle) {
    entry.grams ??= bigrams(entry.title);
    best = dice(p.title, p.grams, entry.title, entry.grams);
  }
  if (
    best < MATCH_RULES.minTitle &&
    diceCeiling(p.loose.length, entry.loose.length) >= MATCH_RULES.minTitle
  ) {
    entry.looseGrams ??= bigrams(entry.loose);
    best = Math.max(best, dice(p.loose, p.looseGrams, entry.loose, entry.looseGrams));
  }
  return best;
}

/** One candidate's confidence, or null when its title is too far off to be the song at all. */
function score(p: Probe, entry: Entry): Scored | null {
  const title = titleScore(p, entry);
  if (title < MATCH_RULES.minTitle) return null;
  let artist = 0;
  for (const name of p.artists) {
    if (entry.artists.has(name)) {
      artist = 1;
      break;
    }
  }
  if (artist < 1) {
    for (const a of p.artists)
      for (const b of entry.artists) artist = Math.max(artist, similarity(a, b));
  }
  const delta = durationDelta(p.source, entry.track);
  const tolerance = MATCH_RULES.durationToleranceSeconds;
  const durationOk = delta === null || delta <= tolerance;
  let confidence: number;
  if (delta === null) confidence = 0.7 * title + 0.3 * artist;
  else {
    const duration = delta <= tolerance ? 1 : Math.max(0, (30 - delta) / (30 - tolerance));
    confidence = 0.6 * title + 0.25 * artist + 0.15 * duration;
  }
  // The same album breaks ties between two copies of a song; it never lifts a row over a line.
  if (p.album && p.album === entry.album) confidence += 0.001;
  return {
    entry,
    confidence: Math.min(1, confidence),
    artist,
    durationOk,
    exact: title === 1 && artist === 1 && durationOk,
  };
}

function candidates(index: MatchIndex, { title, loose, artists }: Probe): Set<Entry> {
  const found = new Set<Entry>();
  const add = (list: readonly Entry[] | undefined): void => {
    for (const entry of list ?? []) found.add(entry);
  };
  add(index.byTitle.get(title));
  if (loose) add(index.byTitle.get(loose));
  for (const artist of artists) add(index.byArtist.get(artist));
  const postings = tokens(title)
    .map((t) => index.byToken.get(t))
    .filter((list): list is Entry[] => !!list && list.length <= TOKEN_CAP)
    .sort((a, b) => a.length - b.length)
    .slice(0, TOKEN_POSTINGS);
  for (const list of postings) add(list);
  return found;
}

/** One CSV song against the library. */
export function matchTrack(source: CsvTrack, index: MatchIndex): ImportRow {
  const p = probe(source);
  const isrcHits = source.isrc ? index.byIsrc.get(source.isrc) : undefined;
  if (isrcHits?.length) {
    // Two copies of one recording: the one whose title and duration agree best.
    const best = isrcHits
      .map((entry) => ({ entry, s: score(p, entry)?.confidence ?? 0 }))
      .sort((a, b) => b.s - a.s)[0];
    if (best)
      return { status: 'matched', source, track: best.entry.track, via: 'isrc', confidence: 1 };
  }

  const scored = [...candidates(index, p)]
    .map((entry) => score(p, entry))
    .filter((s): s is Scored => s !== null)
    .sort((a, b) => {
      if (a.exact !== b.exact) return a.exact ? -1 : 1;
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      return (
        (durationDelta(source, a.entry.track) ?? 0) - (durationDelta(source, b.entry.track) ?? 0)
      );
    });
  const best = scored[0];
  if (!best || best.confidence < MATCH_RULES.minConfidence) return { status: 'missing', source };
  if (best.exact) {
    return { status: 'matched', source, track: best.entry.track, via: 'exact', confidence: 1 };
  }
  if (best.confidence >= MATCH_RULES.autoConfidence && best.artist === 1 && best.durationOk) {
    return {
      status: 'matched',
      source,
      track: best.entry.track,
      via: 'fuzzy',
      confidence: round(best.confidence),
    };
  }
  return {
    status: 'uncertain',
    source,
    candidates: scored
      .filter((s) => s.confidence >= MATCH_RULES.minConfidence)
      .slice(0, MATCH_RULES.candidates)
      .map((s) => ({ track: s.entry.track, confidence: round(s.confidence) })),
  };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export interface MatchProgress {
  done: number;
  total: number;
}

export interface MatchOptions {
  /** Rows matched between two pauses; small enough that a 5,000-row CSV never holds the page. */
  chunkSize?: number;
  onProgress?: (progress: MatchProgress) => void;
  signal?: AbortSignal;
  /** Gives the thread back between chunks; a test passes one that resolves at once. */
  pause?: () => Promise<void>;
}

export class MatchCancelledError extends Error {
  constructor() {
    super('Matching was cancelled');
    this.name = 'MatchCancelledError';
  }
}

const nextTask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Every CSV song against the library, in chunks with a pause between them so a screen keeps
 * painting its progress bar. Rows come back in CSV order. Rejects with `MatchCancelledError` once
 * `signal` aborts.
 */
export async function matchPlaylist(
  tracks: readonly CsvTrack[],
  index: MatchIndex,
  { chunkSize = 200, onProgress, signal, pause = nextTask }: MatchOptions = {},
): Promise<ImportRow[]> {
  const rows: ImportRow[] = [];
  const size = Math.max(1, Math.floor(chunkSize));
  onProgress?.({ done: 0, total: tracks.length });
  for (let start = 0; start < tracks.length; start += size) {
    if (signal?.aborted) throw new MatchCancelledError();
    for (const source of tracks.slice(start, start + size)) rows.push(matchTrack(source, index));
    onProgress?.({ done: rows.length, total: tracks.length });
    if (rows.length < tracks.length) await pause();
  }
  if (signal?.aborted) throw new MatchCancelledError();
  return rows;
}

// ---------------------------------------------------------------------------------------------
// After matching

export interface ImportSummary {
  matched: number;
  uncertain: number;
  missing: number;
}

export function summarizeImport(rows: readonly ImportRow[]): ImportSummary {
  const summary: ImportSummary = { matched: 0, uncertain: 0, missing: 0 };
  for (const row of rows) summary[row.status]++;
  return summary;
}

/**
 * The person's answer for an uncertain row (or a change to a matched one): a song id makes it
 * matched; `null` ("none of these") makes it missing, so it can be requested.
 */
export function resolveRow(row: ImportRow, trackId: string | null): ImportRow {
  if (trackId === null) return { status: 'missing', source: row.source, rejected: true };
  const options =
    row.status === 'uncertain'
      ? row.candidates.map((c) => c.track)
      : row.status === 'matched'
        ? [row.track]
        : [];
  const track = options.find((t) => t.id === trackId);
  if (!track) return row;
  return { status: 'matched', source: row.source, track, via: 'confirmed', confidence: 1 };
}

/**
 * The matched songs' ids in CSV order. A song named twice is kept once, at its first place:
 * Jellyfin 10.10 keeps one copy of a song in a playlist anyway.
 */
export function playlistTrackIds(rows: readonly ImportRow[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.status !== 'matched' || seen.has(row.track.id)) continue;
    seen.add(row.track.id);
    ids.push(row.track.id);
  }
  return ids;
}

/** A song the library lacks, in the shape a request names one. */
export interface MissingTrack {
  title: string;
  /** The credited artists joined with ", ". */
  artist: string;
  album?: string;
  durationMs?: number;
  isrc?: string;
  spotifyUri?: string;
  /** The row's place in the CSV. */
  index: number;
}

/** The missing rows, in CSV order, for the request service (Q16, F62). */
export function missingTracks(rows: readonly ImportRow[]): MissingTrack[] {
  return rows.flatMap((row) => {
    if (row.status !== 'missing') return [];
    const { source } = row;
    const missing: MissingTrack = {
      title: source.title,
      artist: source.artists.join(', '),
      index: source.index,
    };
    if (source.album) missing.album = source.album;
    if (source.durationMs !== undefined) missing.durationMs = source.durationMs;
    if (source.isrc) missing.isrc = source.isrc;
    if (source.uri) missing.spotifyUri = source.uri;
    return [missing];
  });
}
