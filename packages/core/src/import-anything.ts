/**
 * Import from anything (F79, ADR 0038): a screenshot or photo of a playlist or a CD shelf, a pasted
 * list, or a public Spotify or Apple Music link becomes a list of songs (or albums) that #62's
 * matcher checks against the library. Pure and shared: the hub validates its answers with these
 * shapes, the apps parse pasted text and classify links with the same code.
 *
 * The rule from ADR 0007 holds here too: nothing in the list may be invented. Every entry must be
 * in the words it came from (the pasted text, the fetched page, or the words the model says it
 * read off the picture); `groundEntries` drops any entry that is not.
 */
import { z } from 'zod';

import type { NewRequest } from './hub';
import { HubError } from './hub-client';
import { matchTrack, normalizeText, splitArtists } from './playlist-import';
import type { CsvTrack, ImportRow, MatchIndex } from './playlist-import';
import { trimTrailingSlashes } from './url';

/** Entries one import may hold; a longer list is cut here and the rest counted as left out. */
export const MAX_ENTRIES = 500;
/** Longest pasted text the hub reads (about 500 lines). */
export const MAX_IMPORT_TEXT = 20_000;
/** Largest picture the hub sends to the model, decoded; the apps shrink bigger ones first. */
export const MAX_IMAGE_BYTES = 3_750_000;
/** Below this the model was not sure what it read: the entry is left out and counted as unclear. */
export const MIN_CONFIDENCE = 0.5;

const words = z.string().trim().max(200);

/** One song or album as the source names it. */
export const ImportEntry = z.object({
  kind: z.enum(['song', 'album']),
  /** The song's title, or the album's for an album. */
  title: words.min(1),
  /** Empty when the source does not name one. */
  artist: words,
  album: words.optional(),
  /** 0 to 1: how sure the reader is (1 for parsed text and fetched pages). */
  confidence: z.number().min(0).max(1),
  /** The words as printed in the picture, for the no-invention check on a model's reading. */
  seen: z.string().max(300).optional(),
  /** Milliseconds, when the page states it. */
  durationMs: z.number().int().nonnegative().optional(),
  /**
   * "A - B" in a pasted line: either side may be the artist. The matcher tries both and keeps the
   * one the library agrees with.
   */
  swappable: z.boolean().optional(),
});
export type ImportEntry = z.infer<typeof ImportEntry>;

export const ImportOrigin = z.enum(['image', 'text', 'link']);
export type ImportOrigin = z.infer<typeof ImportOrigin>;

/** What one source held, after the no-invention check. */
export const Extraction = z.object({
  origin: ImportOrigin,
  /** How it was read: the line patterns, the model (live or recorded), or a public page. */
  via: z.enum(['parse', 'model', 'recorded', 'page']),
  service: z.enum(['spotify', 'apple']).optional(),
  /** The playlist's or album's name, when the source states one. */
  name: z.string().max(200).optional(),
  entries: z.array(ImportEntry).max(MAX_ENTRIES),
  /** Entries left out because they were not clear enough (low confidence, an unreadable line). */
  unclear: z.number().int().nonnegative(),
  /** Entries the model gave that are not in the source: dropped by the no-invention check. */
  dropped: z.number().int().nonnegative(),
});
export type Extraction = z.infer<typeof Extraction>;

export const ImageType = z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export type ImageType = z.infer<typeof ImageType>;

/** `POST /import/extract`. */
export const ExtractRequest = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('image'),
    mediaType: ImageType,
    /** Base64, no data-URL prefix. */
    data: z
      .string()
      .min(1)
      .max(Math.ceil(MAX_IMAGE_BYTES / 3) * 4)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }),
  z.object({ kind: z.literal('text'), text: z.string().trim().min(1).max(MAX_IMPORT_TEXT) }),
  z.object({ kind: z.literal('link'), url: z.string().trim().min(1).max(500) }),
]);
export type ExtractRequest = z.infer<typeof ExtractRequest>;

/** Why the hub could not read a source; the apps word each one. */
export const ExtractFailure = z.enum([
  /** No key and no recorded answers, or the budget is switched off. */
  'off',
  'budget',
  'daily_limit',
  /** Recorded mode and this picture or text has no recorded answer. */
  'not_recorded',
  /** The model call failed or its answer was not the list asked for. */
  'model_failed',
  /** The model declined to read it. */
  'refused',
  /** Read, but nothing in it is a song or album. */
  'nothing',
  /** Not a Spotify or Apple Music playlist or album link. */
  'link_unsupported',
  /** The page has no list (private, removed, or a mistyped id). */
  'link_not_found',
  /** The service did not answer, or answered with something else. */
  'link_failed',
  /** The picture is not the type it says, or too large. */
  'bad_image',
]);
export type ExtractFailure = z.infer<typeof ExtractFailure>;

export const ExtractResponse = z.object({
  extraction: Extraction.optional(),
  error: ExtractFailure.optional(),
  /** The model id that read it, `recorded`, or `off` when no model ran. */
  model: z.string(),
  usage: z
    .object({
      inputTokens: z.number().int(),
      outputTokens: z.number().int(),
      costUsd: z.number(),
    })
    .optional(),
});
export type ExtractResponse = z.infer<typeof ExtractResponse>;

/**
 * The JSON a model returns for a picture or a messy text, checked again with zod. Lengths and the
 * confidence range are not limits here: one long `seen` or a confidence of 1.2 must not throw the
 * whole reading away, so `entriesFromReading` trims and clamps them instead.
 */
export const ModelReading = z.object({
  name: z.string().nullable(),
  entries: z.array(
    z.object({
      kind: z.enum(['song', 'album']),
      title: z.string(),
      artist: z.string(),
      album: z.string().nullable(),
      confidence: z.number(),
      seen: z.string(),
    }),
  ),
});
export type ModelReading = z.infer<typeof ModelReading>;

/** `ModelReading` as JSON Schema, for the API's structured output (`output_config.format`). */
export const MODEL_READING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'entries'],
  properties: {
    name: { type: ['string', 'null'] },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'title', 'artist', 'album', 'confidence', 'seen'],
        properties: {
          kind: { type: 'string', enum: ['song', 'album'] },
          title: { type: 'string' },
          artist: { type: 'string' },
          album: { type: ['string', 'null'] },
          confidence: { type: 'number' },
          seen: { type: 'string' },
        },
      },
    },
  },
} as const;

// ---------------------------------------------------------------------------------------------
// The no-invention check

const wordsOf = (text: string): string[] => normalizeText(text).split(' ').filter(Boolean);

function hasRun(hay: readonly string[], needle: string): boolean {
  const want = wordsOf(needle);
  if (want.length === 0) return false;
  for (let i = 0; i + want.length <= hay.length; i++)
    if (want.every((w, j) => hay[i + j] === w)) return true;
  return false;
}

/** True when `needle`'s words appear in `haystack` side by side, in order; nothing matches nothing. */
export function containsWords(haystack: string, needle: string): boolean {
  return hasRun(wordsOf(haystack), needle);
}

/**
 * Keeps the entries whose title, artist and album are in `source` (or, when `source` is
 * `'seen'`, in the entry's own `seen` words, which in turn must be non-empty). An entry with no
 * artist is fine; one that names an artist the source never names is not.
 *
 * For a picture this is a consistency check, not proof: the model writes `seen` as well as the
 * entry, so a model that both invents a song and claims to have read it passes. It catches a model
 * that "corrects" or completes what it read; nothing from a picture is requested without a tap.
 */
export function groundEntries(
  entries: readonly ImportEntry[],
  source: string | 'seen',
): { kept: ImportEntry[]; dropped: number } {
  const kept: ImportEntry[] = [];
  let dropped = 0;
  // The source's words once, not once per entry: a 20 kB paste and 500 entries stay quick.
  const shared = source === 'seen' ? null : wordsOf(source);
  for (const entry of entries) {
    const hay = shared ?? wordsOf(entry.seen ?? '');
    const ok =
      hasRun(hay, entry.title) &&
      (!entry.artist || hasRun(hay, entry.artist)) &&
      (!entry.album || hasRun(hay, entry.album));
    if (ok) kept.push(entry);
    else dropped += 1;
  }
  return { kept, dropped };
}

/**
 * A model's reading as entries: validated, low-confidence ones counted as unclear, and every one
 * checked against `source` (the pasted text) or its own `seen` words (a picture).
 */
export function entriesFromReading(
  reading: unknown,
  source: string | 'seen',
): { name?: string; entries: ImportEntry[]; unclear: number; dropped: number } | null {
  const parsed = ModelReading.safeParse(reading);
  if (!parsed.success) return null;
  let unclear = 0;
  const candidates: ImportEntry[] = [];
  const all = parsed.data.entries;
  for (const e of all.slice(0, MAX_ENTRIES)) {
    const title = e.title.trim().slice(0, 200);
    if (!title) continue;
    const confidence = Number.isFinite(e.confidence) ? Math.min(1, Math.max(0, e.confidence)) : 0;
    if (confidence < MIN_CONFIDENCE) {
      unclear += 1;
      continue;
    }
    const entry: ImportEntry = {
      kind: e.kind,
      title,
      artist: e.artist.trim().slice(0, 200),
      confidence,
      seen: e.seen.slice(0, 300),
    };
    const album = e.album?.trim().slice(0, 200);
    if (album && e.kind === 'song') entry.album = album;
    candidates.push(entry);
  }
  unclear += Math.max(0, all.length - MAX_ENTRIES);
  const { kept, dropped } = groundEntries(candidates, source);
  const name = parsed.data.name?.trim().slice(0, 200);
  return { ...(name ? { name } : {}), entries: kept, unclear, dropped };
}

// ---------------------------------------------------------------------------------------------
// Pasted text: the cheap parse

/** `1.`, `01)`, `#3`, `-`, `•`: a list's numbering or bullet at the start of a line. */
const LEAD = /^(?:\d{1,4}\s*[.):]|#\d{1,4}|[-*•·▪◦–—])\s*/;
/** `3:45`, `(3:45)`, `[1:02:03]` at the end of a line. */
const DURATION = /[([]?\b\d{1,2}:\d{2}(?::\d{2})?[)\]]?$/;
const DASHES = [' - ', ' – ', ' — ', ' -- '];

const QUOTES = new Set(['"', "'", '“', '”', '‘', '’']);

/** The part without the quotes around it; a loop, so a run of quotes costs linear time. */
function clean(part: string): string {
  let start = 0;
  let end = part.length;
  while (start < end && QUOTES.has(part[start]!)) start += 1;
  while (end > start && QUOTES.has(part[end - 1]!)) end -= 1;
  return part.slice(start, end).trim();
}

function durationOf(stamp: string): number | undefined {
  const parts = stamp
    .replace(/[^\d:]/g, '')
    .split(':')
    .map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return undefined;
  const seconds = parts.reduce((total, n) => total * 60 + n, 0);
  return seconds > 0 ? seconds * 1000 : undefined;
}

/** One pasted line as a song, or null when no pattern fits. */
export function parseLine(raw: string): ImportEntry | null {
  let line = raw.trim().replace(LEAD, '');
  let durationMs: number | undefined;
  const stamp = DURATION.exec(line);
  if (stamp) {
    durationMs = durationOf(stamp[0]);
    line = line.slice(0, stamp.index).trim();
  }
  if (!line || line.length > 400) return null;
  const base = { kind: 'song' as const, confidence: 1, ...(durationMs ? { durationMs } : {}) };
  // A tab (a spreadsheet copied): title, then artist, as most exports order them.
  if (line.includes('\t')) {
    const [title = '', artist = ''] = line.split('\t').map(clean);
    if (title && artist) return { ...base, title, artist, swappable: true };
  }
  // "Artist - Title" (file names, video titles, most lists); either side may be the artist. Before
  // " by ", so "Ben E. King - Stand by Me" keeps its title.
  for (const dash of DASHES) {
    const at = line.indexOf(dash);
    if (at > 0) {
      const artist = clean(line.slice(0, at));
      const title = clean(line.slice(at + dash.length));
      if (title && artist) return { ...base, title, artist, swappable: true };
    }
  }
  // "Title by Artist": the last " by ", so "Stand by Me by Ben E. King" keeps its title.
  const by = line.toLowerCase().lastIndexOf(' by ');
  if (by > 0) {
    const title = clean(line.slice(0, by));
    const artist = clean(line.slice(by + 4));
    if (title && artist) return { ...base, title, artist };
  }
  return null;
}

export interface ParsedList {
  /** True when the patterns read the text; false sends it to the model (when there is one). */
  ok: boolean;
  name?: string;
  entries: ImportEntry[];
  /** Non-empty lines no pattern read. */
  unclear: number;
}

/**
 * The cheap parse: one song per line, in one of the patterns `parseLine` knows. It counts as read
 * when at least one line is a song and at least 60 % of the lines are; a first line that is not a
 * song is taken as the list's name.
 */
export function parseSongList(text: string): ParsedList {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const entries: ImportEntry[] = [];
  let unclear = 0;
  let name: string | undefined;
  lines.forEach((line, i) => {
    const entry = parseLine(line);
    if (entry) entries.push(entry);
    else if (i === 0 && lines.length > 1 && line.length <= 100)
      name = clean(line.replace(/:$/, ''));
    else unclear += 1;
  });
  const counted = entries.length + unclear;
  const ok = entries.length > 0 && entries.length >= counted * 0.6;
  return {
    ok,
    ...(name && ok ? { name } : {}),
    entries: entries.slice(0, MAX_ENTRIES),
    unclear: unclear + Math.max(0, entries.length - MAX_ENTRIES),
  };
}

// ---------------------------------------------------------------------------------------------
// Links

export interface MusicLink {
  service: 'spotify' | 'apple';
  kind: 'playlist' | 'album';
  id: string;
  /** Apple Music's two-letter store (`us`); Spotify has none. */
  storefront?: string;
}

const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;
const APPLE_ALBUM_ID = /^\d{1,15}$/;
const APPLE_PLAYLIST_ID = /^pl\.[A-Za-z0-9-]{1,64}$/;

/**
 * A public Spotify or Apple Music playlist or album link, or null for anything else (another host,
 * a song, an artist, a short link). Only these two hosts are ever named; the hub builds the page
 * address from the parts, never from the pasted text.
 */
export function parseMusicLink(input: string): MusicLink | null {
  const text = input.trim();
  const uri = /^spotify:(playlist|album):([A-Za-z0-9]{22})$/.exec(text);
  if (uri) return { service: 'spotify', kind: uri[1] as 'playlist' | 'album', id: uri[2]! };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || (url.port && url.port !== '443')) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname === 'open.spotify.com') {
    // `/intl-de/playlist/<id>` and `/embed/album/<id>` name the same list.
    const rest = parts.filter((p) => !/^intl-[a-z-]+$/i.test(p) && p !== 'embed');
    const [kind, id] = rest;
    if ((kind === 'playlist' || kind === 'album') && id && SPOTIFY_ID.test(id))
      return { service: 'spotify', kind, id };
    return null;
  }
  if (url.hostname === 'music.apple.com' || url.hostname === 'embed.music.apple.com') {
    const [storefront, kind] = parts;
    const id = parts[parts.length - 1];
    if (!storefront || !/^[a-z]{2}$/.test(storefront) || !id) return null;
    if (kind === 'album' && APPLE_ALBUM_ID.test(id))
      return { service: 'apple', kind, id, storefront };
    if (kind === 'playlist' && APPLE_PLAYLIST_ID.test(id))
      return { service: 'apple', kind, id, storefront };
    return null;
  }
  return null;
}

/** True when the text looks like a link at all (so the app sends it to the hub, not the parser). */
export function looksLikeLink(text: string): boolean {
  return /^(?:https?:\/\/|spotify:)\S+$/i.test(text.trim());
}

// ---------------------------------------------------------------------------------------------
// Matching

/** One entry as #62's matcher's source row. */
export function entryTrack(entry: ImportEntry, index: number, swap = false): CsvTrack {
  const title = swap ? entry.artist : entry.title;
  const artist = swap ? entry.title : entry.artist;
  const track: CsvTrack = {
    index,
    title,
    artists: artist ? splitArtists(artist) : [],
    album: entry.album ?? '',
  };
  if (entry.durationMs) track.durationMs = entry.durationMs;
  return track;
}

const RANK: Record<ImportRow['status'], number> = { matched: 2, uncertain: 1, missing: 0 };

function better(a: ImportRow, b: ImportRow): ImportRow {
  if (RANK[a.status] !== RANK[b.status]) return RANK[a.status] > RANK[b.status] ? a : b;
  const conf = (r: ImportRow): number =>
    r.status === 'matched'
      ? r.confidence
      : r.status === 'uncertain'
        ? (r.candidates[0]?.confidence ?? 0)
        : 0;
  return conf(b) > conf(a) ? b : a;
}

export interface EntryMatch {
  rows: ImportRow[];
  /** Row indexes that stand for a whole album (a CD on a shelf): requested as an album. */
  albums: Set<number>;
}

/**
 * Every entry against the library. A song goes through #62's matcher (both ways round for a
 * swappable "A - B" line, keeping the better answer); an album the library has becomes one matched
 * row per song, in track order; an album it lacks is one missing row, requested as an album.
 */
export function matchEntries(entries: readonly ImportEntry[], index: MatchIndex): EntryMatch {
  const rows: ImportRow[] = [];
  const albums = new Set<number>();
  for (const entry of entries) {
    if (entry.kind === 'album') {
      const tracks = albumTracks(entry, index);
      if (tracks.length === 0) {
        albums.add(rows.length);
        rows.push({ status: 'missing', source: entryTrack(entry, rows.length) });
      }
      for (const track of tracks) {
        const source: CsvTrack = {
          index: rows.length,
          title: track.title,
          artists: [track.artistName],
          album: entry.title,
        };
        rows.push({ status: 'matched', source, track, via: 'exact', confidence: 1 });
      }
      continue;
    }
    const at = rows.length;
    let row = matchTrack(entryTrack(entry, at), index);
    if (entry.swappable && row.status !== 'matched') {
      const swapped = matchTrack(entryTrack(entry, at, true), index);
      row = better(row, swapped);
    }
    rows.push(row);
  }
  return { rows, albums };
}

/** The library's songs on an album of that name by that artist (or any artist when none is named). */
function albumTracks(entry: ImportEntry, index: MatchIndex) {
  const title = normalizeText(entry.title);
  const artist = normalizeText(entry.artist);
  const found = index.entries
    .map((e) => e.track)
    .filter((t) => {
      if (!t.albumTitle || normalizeText(t.albumTitle) !== title) return false;
      if (!artist) return true;
      return [t.albumArtistName ?? '', t.artistName].some((name) => {
        const n = normalizeText(name);
        return n === artist || n.split(' and ').includes(artist);
      });
    });
  return found.sort(
    (a, b) =>
      (a.discNumber ?? 1) - (b.discNumber ?? 1) || (a.trackNumber ?? 0) - (b.trackNumber ?? 0),
  );
}

/** The missing rows as requests for the hub (`POST /requests`), in list order. */
export function missingRequests(
  rows: readonly ImportRow[],
  albums: ReadonlySet<number> = new Set(),
): { index: number; request: NewRequest }[] {
  return rows.flatMap((row) => {
    if (row.status !== 'missing') return [];
    const { source } = row;
    const artist = source.artists.join(', ').trim().slice(0, 200);
    const title = source.title.trim().slice(0, 200);
    // The request service needs an artist to search by; an entry without one stays listed only.
    if (!artist || !title) return [];
    const request: NewRequest = {
      kind: albums.has(source.index) ? 'album' : 'track',
      title,
      artist,
    };
    if (request.kind === 'track' && source.album) request.album = source.album.slice(0, 200);
    if (request.kind === 'track' && source.durationMs)
      request.duration = Math.round(source.durationMs / 1000);
    return [{ index: source.index, request }];
  });
}

// ---------------------------------------------------------------------------------------------
// The client

export interface ImportClientOptions {
  url: string;
  token?: string;
  fetch?: typeof fetch;
}

export function createImportClient(options: ImportClientOptions) {
  const base = trimTrailingSlashes(options.url);
  const doFetch = options.fetch ?? fetch;
  return {
    /** `POST /import/extract`; resolves with the hub's answer, rejects with `HubError`. */
    async extract(input: ExtractRequest, signal?: AbortSignal): Promise<ExtractResponse> {
      const res = await doFetch(`${base}/import/extract`, {
        method: 'POST',
        headers: {
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          'content-type': 'application/json',
        },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      });
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        body = undefined;
      }
      if (!res.ok) {
        const code =
          body && typeof (body as { error?: unknown }).error === 'string'
            ? (body as { error: string }).error
            : 'http_error';
        throw new HubError(res.status, code);
      }
      const parsed = ExtractResponse.safeParse(body);
      if (!parsed.success) throw new HubError(res.status, 'bad_answer');
      return parsed.data;
    },
  };
}
export type ImportClient = ReturnType<typeof createImportClient>;
