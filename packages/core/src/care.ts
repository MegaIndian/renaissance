/**
 * Library care (F83): duplicate songs, albums split by tag differences, and missing or odd tags,
 * found in what the server lists, each with a proposed fix. Framework-free and deterministic: the hub
 * reads the library and asks MusicBrainz and Deezer, this module decides. The shapes the hub answers
 * with live here too, so the web screen validates them. A subpath export
 * (`@renaissance/core/care`), outside the barrel, so the app shell never carries it.
 */
import { z } from 'zod';

/** One song as the care checks read it: what the server lists, in plain fields. */
export interface CareSong {
  id: string;
  title: string;
  /** Track artists, in the order the file lists them. */
  artists: string[];
  albumArtist?: string | undefined;
  album?: string | undefined;
  albumId?: string | undefined;
  year?: number | undefined;
  track?: number | undefined;
  disc?: number | undefined;
  /** Seconds. */
  duration?: number | undefined;
  /** `flac`, `mp3`, `aac`… from the audio stream, else the container. */
  codec?: string | undefined;
  /** Bits per second. */
  bitrate?: number | undefined;
  sampleRate?: number | undefined;
  bitDepth?: number | undefined;
  recordingId?: string | undefined;
  /** MusicBrainz release id of the album the file belongs to. */
  releaseId?: string | undefined;
  path?: string | undefined;
}

/** One album as the server lists it: whether it has a cover. */
export interface CareAlbum {
  id: string;
  title: string;
  albumArtist?: string | undefined;
  hasCover: boolean;
}

export const CareKind = z.enum([
  'duplicate-song',
  'split-album',
  'missing-album-artist',
  'missing-year',
  'missing-track',
  'unknown-artist',
  'artist-spelling',
  'missing-cover',
]);
export type CareKind = z.infer<typeof CareKind>;

/** The four groups the screen shows, in this order. */
export const CareGroup = z.enum(['duplicates', 'albums', 'tags', 'covers']);
export type CareGroup = z.infer<typeof CareGroup>;

export const GROUP_OF: Record<CareKind, CareGroup> = {
  'duplicate-song': 'duplicates',
  'split-album': 'albums',
  'missing-album-artist': 'tags',
  'missing-year': 'tags',
  'missing-track': 'tags',
  'unknown-artist': 'tags',
  'artist-spelling': 'tags',
  'missing-cover': 'covers',
};

export const TagField = z.enum(['albumArtist', 'artist', 'album', 'year', 'track', 'disc']);
export type TagField = z.infer<typeof TagField>;

const TagValue = z.union([z.string(), z.number()]).nullable();

export const TagChange = z.object({
  itemId: z.string(),
  field: TagField,
  from: TagValue,
  to: z.union([z.string().min(1), z.number().int().nonnegative()]),
});
export type TagChange = z.infer<typeof TagChange>;

export const CareFix = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tags'), changes: TagChange.array().min(1) }),
  z.object({ kind: z.literal('cover'), albumId: z.string(), imageUrl: z.string().url() }),
  /** Keep one copy, hide the rest: never deletes a file. */
  z.object({ kind: z.literal('hide'), keep: z.string(), hide: z.string().array().min(1) }),
]);
export type CareFix = z.infer<typeof CareFix>;

/** Where a proposed value came from, so the admin can judge it. */
export const CareSource = z.enum(['library', 'path', 'musicbrainz', 'deezer']);
export type CareSource = z.infer<typeof CareSource>;

/** A song or album a finding is about, with what the screen shows for it. */
export const CareItem = z.object({
  id: z.string(),
  title: z.string(),
  artist: z.string().optional(),
  album: z.string().optional(),
  year: z.number().optional(),
  path: z.string().optional(),
  /** "FLAC · 1,411 kbps": the codec and bitrate, for duplicates. */
  quality: z.string().optional(),
});
export type CareItem = z.infer<typeof CareItem>;

/** What a lookup still has to answer before a fix can be proposed. */
export const CareNeed = z.enum(['year', 'cover', 'artist', 'track']);
export type CareNeed = z.infer<typeof CareNeed>;

export const CareFinding = z.object({
  id: z.string(),
  kind: CareKind,
  /** The album or song the finding is about. */
  title: z.string(),
  artist: z.string().optional(),
  items: CareItem.array(),
  fix: CareFix.nullable(),
  source: CareSource.optional(),
  /** Split albums: which tags differ between the parts. */
  differs: z.enum(['albumArtist', 'year', 'disc']).array().optional(),
  /** Spelling: the spellings found on the album. */
  variants: z.string().array().optional(),
  need: CareNeed.optional(),
});
export type CareFinding = z.infer<typeof CareFinding>;

export const CareStatus = z.enum(['open', 'applied', 'ignored']);
export type CareStatus = z.infer<typeof CareStatus>;

/** A finding as the hub keeps it: with its state and when it changed. */
export const CareRecord = CareFinding.extend({
  status: CareStatus,
  foundAt: z.string(),
  updatedAt: z.string(),
  /** Applied: who applied it; the undo data stays on the hub. */
  appliedBy: z.string().optional(),
});
export type CareRecord = z.infer<typeof CareRecord>;

export const CareScan = z.object({
  running: z.boolean(),
  phase: z.enum(['reading', 'checking', 'looking-up']).optional(),
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  /** The last scan stopped on an error (Jellyfin unreachable). */
  failed: z.boolean().optional(),
  songs: z.number().int().nonnegative().optional(),
});
export type CareScan = z.infer<typeof CareScan>;

export const CareAnswer = z.object({
  scan: CareScan,
  findings: CareRecord.array(),
});
export type CareAnswer = z.infer<typeof CareAnswer>;

export const CareSummary = z.object({
  open: z.number().int().nonnegative(),
  scan: CareScan,
});
export type CareSummary = z.infer<typeof CareSummary>;

export const CareLogAction = z.enum(['scan', 'apply', 'undo', 'ignore', 'restore', 'failed']);
export type CareLogAction = z.infer<typeof CareLogAction>;

export const CareLogEntry = z.object({
  id: z.number().int(),
  at: z.string(),
  who: z.string().optional(),
  action: CareLogAction,
  finding: z.string().optional(),
  kind: CareKind.optional(),
  title: z.string().optional(),
  /** Scans: how many findings; apply and undo: how many songs or albums changed. */
  count: z.number().int().nonnegative().optional(),
});
export type CareLogEntry = z.infer<typeof CareLogEntry>;

// ---------------------------------------------------------------------------------------------
// Words

/** Lower case, no accents, no punctuation, single spaces. */
export function fold(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

const FEATURE = /[([] ?(?:feat|ft|featuring|with)\.? [^()[\]]*[)\]]/gi;
const FEATURE_TAIL = / (?:feat|ft|featuring)\.? .*$/i;
/** Edition tags that do not make another recording; live, acoustic, remix and demo do. */
const EDITION =
  /[([][^()[\]]*(?:remaster|remastered|deluxe|edition|explicit|clean|bonus|anniversary|mono|stereo|album version|single version|radio edit)[^()[\]]*[)\]]/gi;
const DASH_EDITION =
  / - (?:\d{4} )?(?:remaster|remastered|deluxe|explicit|album version|single version|radio edit)\b.*$/i;

/** Runs of white space as one space, trimmed. */
function spaced(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The key two song titles compare by: featured artists and edition tags left out. */
export function titleKey(title: string): string {
  // One space between words first, so the patterns below meet no runs of spaces.
  return fold(
    spaced(title)
      .replace(FEATURE, ' ')
      .replace(FEATURE_TAIL, ' ')
      .replace(EDITION, ' ')
      .replace(DASH_EDITION, ' '),
  );
}

const UNKNOWN = new Set(['unknown', 'unknown artist', 'unknown artists', 'artist', 'none', 'n a']);

/** "Unknown Artist", "[unknown]", "<unknown>", or nothing at all. */
export function isUnknownArtist(name: string | undefined): boolean {
  if (name === undefined) return true;
  const f = fold(name);
  return f === '' || UNKNOWN.has(f);
}

/** The first credited artist: "A feat. B", "A & B" and "A, B" compare as A. */
export function artistKey(name: string): string {
  const first =
    spaced(name).split(/ ?(?:[,;/]|\b(?:feat|ft|vs)\.? |\bfeaturing |\bx ) ?/i)[0] ?? name;
  return fold(first);
}

/** A title that says nothing about the song ("Track 01", "Untitled"): never matched by words. */
function genericTitle(key: string): boolean {
  return /^(track|untitled|audiotrack|piste|titel)( \d+)?$/.test(key) || /^\d+$/.test(key);
}

const DISC_SUFFIX =
  /(?:[([] ?(?:disc|disk|cd|part) ?(\d+) ?[)\]]|[-–:,]? (?:disc|disk|cd) ?(\d+))$/i;

/** "Album (Disc 2)", "Album CD2", "Album - Disk 2": the album's own name and the disc. */
export function splitDisc(title: string): { base: string; disc?: number } {
  const text = spaced(title);
  const m = DISC_SUFFIX.exec(text);
  if (!m) return { base: text };
  const disc = Number(m[1] ?? m[2]);
  return { base: text.slice(0, m.index).trim(), disc };
}

// ---------------------------------------------------------------------------------------------
// Quality

const LOSSLESS = new Set([
  'flac',
  'alac',
  'wav',
  'aiff',
  'aif',
  'ape',
  'wv',
  'wavpack',
  'dsd',
  'dsf',
  'pcm',
]);

/** Higher is better: lossless first, then bitrate, then sample rate and bit depth. */
export function qualityScore(song: CareSong): number {
  const codec = (song.codec ?? '').toLowerCase();
  const lossless = LOSSLESS.has(codec) || codec.startsWith('pcm');
  const kbps = Math.min((song.bitrate ?? 0) / 1000, 9_999);
  const hiRes = ((song.sampleRate ?? 0) / 1000) * (song.bitDepth ?? 16);
  return (lossless ? 1e8 : 0) + Math.round(kbps) * 1e4 + Math.min(Math.round(hiRes), 9_999);
}

/** "FLAC · 1,411 kbps", or the codec alone. */
export function qualityLabel(song: CareSong): string | undefined {
  const parts: string[] = [];
  if (song.codec) parts.push(song.codec.toUpperCase());
  if (song.bitrate) parts.push(`${Math.round(song.bitrate / 1000).toLocaleString('en')} kbps`);
  return parts.length ? parts.join(' · ') : undefined;
}

/** The copy to keep: the best quality; on a tie the better tagged one, then the lower id. */
export function bestCopy(songs: readonly CareSong[]): CareSong {
  const tags = (s: CareSong) =>
    (s.albumArtist ? 1 : 0) + (s.year ? 1 : 0) + (s.track ? 1 : 0) + (s.recordingId ? 1 : 0);
  return [...songs].sort(
    (a, b) =>
      qualityScore(b) - qualityScore(a) ||
      tags(b) - tags(a) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )[0]!;
}

// ---------------------------------------------------------------------------------------------
// Ids

/** FNV-1a, 32 bits, hex: a short stable id from a finding's kind and items. */
export function hashId(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function findingId(kind: CareKind, keys: readonly string[]): string {
  return `${kind}-${hashId([...keys].sort().join('|'))}`;
}

function primaryArtist(song: CareSong): string | undefined {
  const a = song.artists.find((n) => !isUnknownArtist(n));
  return a ?? (isUnknownArtist(song.albumArtist) ? undefined : song.albumArtist);
}

function itemOf(song: CareSong, withQuality = false): CareItem {
  const item: CareItem = { id: song.id, title: song.title };
  const artist = primaryArtist(song);
  if (artist) item.artist = artist;
  if (song.album) item.album = song.album;
  if (song.year) item.year = song.year;
  if (song.path) item.path = song.path;
  const q = withQuality ? qualityLabel(song) : undefined;
  if (q) item.quality = q;
  return item;
}

/** The most common value; ties go to the one with accents or capitals, then the longer, then the first. */
export function majority<T extends string | number>(values: readonly T[]): T | undefined {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: T | undefined;
  let bestCount = 0;
  const richness = (v: T) =>
    typeof v === 'string' ? (/[^ -~]/.test(v) ? 2 : 0) + (/[A-Z]/.test(v) ? 1 : 0) : 0;
  for (const [v, n] of counts) {
    if (
      best === undefined ||
      n > bestCount ||
      (n === bestCount && richness(v) > richness(best)) ||
      (n === bestCount && richness(v) === richness(best) && String(v).length > String(best).length)
    ) {
      best = v;
      bestCount = n;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Duplicates

/** Two songs within this many seconds of each other can be the same recording. */
export const DURATION_SLACK_S = 2;

/**
 * The same song more than once: the same MusicBrainz recording id, or the same title and artist
 * (featured artists and edition tags left out) within two seconds. The best copy is kept and the rest
 * are proposed for hiding; their paths are listed so the admin can remove the files.
 */
export function findDuplicateSongs(songs: readonly CareSong[]): CareFinding[] {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  /** The MusicBrainz recording a group holds, by its root: two groups with different ones stay apart. */
  const recording = new Map<string, string>();
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    const ia = recording.get(ra);
    const ib = recording.get(rb);
    if (ia && ib && ia !== ib) return;
    const [root, child] = ra < rb ? [ra, rb] : [rb, ra];
    parent.set(child, root);
    const id = ia ?? ib;
    if (id) recording.set(root, id);
  };
  for (const s of songs) {
    parent.set(s.id, s.id);
    if (s.recordingId) recording.set(s.id, s.recordingId);
  }

  const byRecording = new Map<string, string>();
  for (const s of songs) {
    if (!s.recordingId) continue;
    const first = byRecording.get(s.recordingId);
    if (first) union(first, s.id);
    else byRecording.set(s.recordingId, s.id);
  }

  const byWords = new Map<string, CareSong[]>();
  for (const s of songs) {
    const artist = primaryArtist(s);
    const key = titleKey(s.title);
    if (!artist || !key || genericTitle(key) || s.duration === undefined) continue;
    const k = `${key}\u0000${artistKey(artist)}`;
    byWords.set(k, [...(byWords.get(k) ?? []), s]);
  }
  for (const bucket of byWords.values()) {
    if (bucket.length < 2) continue;
    const sorted = [...bucket].sort((a, b) => a.duration! - b.duration!);
    for (let i = 1; i < sorted.length; i++) {
      // Two recordings with different MusicBrainz ids are two recordings, however alike the words
      // (union keeps their groups apart, also through a song with no id between them).
      const a = sorted[i - 1]!;
      const b = sorted[i]!;
      if (b.duration! - a.duration! <= DURATION_SLACK_S) union(a.id, b.id);
    }
  }

  const groups = new Map<string, CareSong[]>();
  for (const s of songs) groups.set(find(s.id), [...(groups.get(find(s.id)) ?? []), s]);
  const out: CareFinding[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const keep = bestCopy(group);
    const rest = group.filter((s) => s !== keep);
    const items = [keep, ...rest].map((s) => itemOf(s, true));
    const artist = primaryArtist(keep);
    out.push({
      id: findingId(
        'duplicate-song',
        group.map((s) => s.id),
      ),
      kind: 'duplicate-song',
      title: keep.title,
      ...(artist ? { artist } : {}),
      items,
      fix: { kind: 'hide', keep: keep.id, hide: rest.map((s) => s.id) },
      source: 'library',
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Albums

interface AlbumPart {
  id: string;
  title: string;
  base: string;
  disc?: number;
  songs: CareSong[];
  artists: Set<string>;
}

function albumParts(songs: readonly CareSong[]): AlbumPart[] {
  const parts = new Map<string, AlbumPart>();
  for (const s of songs) {
    if (!s.albumId || !s.album) continue;
    let part = parts.get(s.albumId);
    if (!part) {
      const { base, disc } = splitDisc(s.album);
      part = {
        id: s.albumId,
        title: s.album,
        base,
        ...(disc !== undefined ? { disc } : {}),
        songs: [],
        artists: new Set(),
      };
      parts.set(s.albumId, part);
    }
    part.songs.push(s);
    for (const a of [...s.artists, s.albumArtist ?? '']) {
      if (!isUnknownArtist(a)) part.artists.add(artistKey(a));
    }
  }
  return [...parts.values()];
}

/**
 * One album the server lists as two or more: the same name (a disc suffix left out) and an artist in
 * common, but the album artist, the year or the disc tags differ, so the server split them. The fix
 * gives every song the album's most common album artist and year, the plain album name, and the
 * disc its part was named for.
 */
export function findSplitAlbums(songs: readonly CareSong[]): CareFinding[] {
  const byTitle = new Map<string, AlbumPart[]>();
  for (const part of albumParts(songs)) {
    const key = fold(part.base);
    if (!key) continue;
    byTitle.set(key, [...(byTitle.get(key) ?? []), part]);
  }
  const out: CareFinding[] = [];
  for (const parts of byTitle.values()) {
    if (parts.length < 2) continue;
    // Parts that share an artist belong together; "Greatest Hits" by two artists are two albums.
    const clusters: AlbumPart[][] = [];
    for (const part of parts) {
      const home = clusters.find((c) =>
        c.some((p) => [...p.artists].some((a) => part.artists.has(a))),
      );
      if (home) home.push(part);
      else clusters.push([part]);
    }
    for (const cluster of clusters) {
      if (cluster.length < 2) continue;
      out.push(splitFinding(cluster));
    }
  }
  return out;
}

function splitFinding(cluster: AlbumPart[]): CareFinding {
  const all = cluster.flatMap((p) => p.songs);
  const albumArtists = all
    .map((s) => s.albumArtist)
    .filter((a): a is string => !isUnknownArtist(a));
  const years = all.map((s) => s.year).filter((y): y is number => !!y);
  const targetArtist = majority(albumArtists);
  const targetYear = majority(years);
  const main = [...cluster].sort((a, b) => b.songs.length - a.songs.length)[0]!;
  const base = main.base;
  const differs = new Set<'albumArtist' | 'year' | 'disc'>();
  if (new Set(albumArtists).size > 1 || (albumArtists.length && albumArtists.length < all.length))
    differs.add('albumArtist');
  if (new Set(years).size > 1 || (years.length && years.length < all.length)) differs.add('year');
  if (cluster.some((p) => p.disc !== undefined || p.title !== base)) differs.add('disc');

  const changes: TagChange[] = [];
  for (const part of cluster) {
    for (const s of part.songs) {
      if (targetArtist && s.albumArtist !== targetArtist)
        changes.push({
          itemId: s.id,
          field: 'albumArtist',
          from: s.albumArtist ?? null,
          to: targetArtist,
        });
      if (targetYear && s.year !== targetYear)
        changes.push({ itemId: s.id, field: 'year', from: s.year ?? null, to: targetYear });
      if (s.album !== base)
        changes.push({ itemId: s.id, field: 'album', from: s.album ?? null, to: base });
      if (part.disc !== undefined && s.disc !== part.disc)
        changes.push({ itemId: s.id, field: 'disc', from: s.disc ?? null, to: part.disc });
    }
  }
  const artist = targetArtist ?? primaryArtist(main.songs[0]!);
  return {
    id: findingId(
      'split-album',
      cluster.map((p) => p.id),
    ),
    kind: 'split-album',
    title: base,
    ...(artist ? { artist } : {}),
    items: cluster.map((p) => {
      const first = p.songs[0]!;
      const item: CareItem = { id: p.id, title: p.title };
      if (first.albumArtist) item.artist = first.albumArtist;
      if (first.year) item.year = first.year;
      return item;
    }),
    fix: changes.length ? { kind: 'tags', changes } : null,
    source: 'library',
    differs: [...differs],
  };
}

// ---------------------------------------------------------------------------------------------
// Tags

/** "03 - Song.flac", "1-03 Song.mp3", "03. Song": the disc and track a file name starts with. */
export function trackFromPath(
  path: string | undefined,
): { track: number; disc?: number } | undefined {
  if (!path) return undefined;
  const name = path.split(/[\\/]/).pop() ?? '';
  const both = /^(\d{1,2})[-.](\d{1,3})(?=[\s._-])/.exec(name);
  if (both) return { disc: Number(both[1]), track: Number(both[2]) };
  const one = /^(\d{1,3})(?=[\s._-])/.exec(name);
  if (one) {
    const n = Number(one[1]);
    // "101 Song" is disc 1, track 1 when the number has three digits.
    if (one[1]!.length === 3 && n >= 101) return { disc: Math.floor(n / 100), track: n % 100 };
    if (n > 0) return { track: n };
  }
  return undefined;
}

/** "Artist - Title.mp3" where the title matches the song: the artist the file name gives. */
export function artistFromPath(path: string | undefined, title: string): string | undefined {
  if (!path) return undefined;
  const name = (path.split(/[\\/]/).pop() ?? '').replace(/\.[a-z0-9]{2,5}$/i, '');
  const parts = spaced(name).split(' - ');
  if (parts.length < 2) return undefined;
  const last = parts[parts.length - 1]!;
  if (titleKey(last) !== titleKey(title)) return undefined;
  const candidate = parts[parts.length - 2]!.replace(/^\d+[.\s-]*/, '').trim();
  return candidate && !isUnknownArtist(candidate) ? candidate : undefined;
}

interface AlbumGroup {
  id: string;
  title: string;
  songs: CareSong[];
}

function albumGroups(songs: readonly CareSong[]): AlbumGroup[] {
  const map = new Map<string, AlbumGroup>();
  for (const s of songs) {
    if (!s.albumId) continue;
    const g = map.get(s.albumId) ?? { id: s.albumId, title: s.album ?? '', songs: [] };
    g.songs.push(s);
    map.set(s.albumId, g);
  }
  return [...map.values()];
}

/** Share of an album's songs one artist must have to be its album artist. */
export const ALBUM_ARTIST_SHARE = 0.8;

export function findTagProblems(
  songs: readonly CareSong[],
  albums: readonly CareAlbum[] = [],
): CareFinding[] {
  const out: CareFinding[] = [];
  for (const album of albumGroups(songs)) {
    out.push(...albumArtistFinding(album), ...yearFinding(album), ...trackFinding(album));
    out.push(...spellingFinding(album));
  }
  out.push(...unknownArtistFindings(songs));
  out.push(...coverFindings(songs, albums));
  return out;
}

function albumArtistFinding(album: AlbumGroup): CareFinding[] {
  const missing = album.songs.filter((s) => isUnknownArtist(s.albumArtist));
  if (!missing.length) return [];
  const known = album.songs
    .map((s) => s.albumArtist)
    .filter((a): a is string => !isUnknownArtist(a));
  let to = majority(known);
  let source: CareSource = 'library';
  if (!to) {
    let leads = album.songs.map(primaryArtist).filter((a): a is string => !!a);
    if (!leads.length) {
      // No song names an artist: the file names may ("Artist - Title.mp3").
      leads = album.songs
        .map((s) => artistFromPath(s.path, s.title))
        .filter((a): a is string => !!a);
      source = 'path';
    }
    const top = majority(leads.map(artistKey));
    const share = top ? leads.filter((a) => artistKey(a) === top).length / album.songs.length : 0;
    if (top && share >= ALBUM_ARTIST_SHARE)
      to = majority(leads.filter((a) => artistKey(a) === top));
    else if (leads.length && new Set(leads.map(artistKey)).size > 1) to = 'Various Artists';
  }
  return [
    {
      id: findingId('missing-album-artist', [album.id]),
      kind: 'missing-album-artist',
      title: album.title,
      ...(to ? { artist: to } : {}),
      items: missing.map((s) => itemOf(s)),
      fix: to
        ? {
            kind: 'tags',
            changes: missing.map((s) => ({
              itemId: s.id,
              field: 'albumArtist' as const,
              from: s.albumArtist ?? null,
              to: to!,
            })),
          }
        : null,
      ...(to ? { source } : { need: 'artist' as const }),
    },
  ];
}

function yearFinding(album: AlbumGroup): CareFinding[] {
  const missing = album.songs.filter((s) => !s.year);
  if (!missing.length) return [];
  const to = majority(album.songs.map((s) => s.year).filter((y): y is number => !!y));
  const artist = majority(
    album.songs.map((s) => s.albumArtist ?? primaryArtist(s) ?? '').filter(Boolean),
  );
  return [
    {
      id: findingId('missing-year', [album.id]),
      kind: 'missing-year',
      title: album.title,
      ...(artist ? { artist } : {}),
      items: missing.map((s) => itemOf(s)),
      fix: to ? yearFix(missing, to) : null,
      ...(to ? { source: 'library' as const } : { need: 'year' as const }),
    },
  ];
}

export function yearFix(songs: readonly CareSong[], year: number): CareFix {
  return {
    kind: 'tags',
    changes: songs.map((s) => ({
      itemId: s.id,
      field: 'year' as const,
      from: s.year ?? null,
      to: year,
    })),
  };
}

function trackFinding(album: AlbumGroup): CareFinding[] {
  const missing = album.songs.filter((s) => !s.track);
  if (!missing.length) return [];
  const changes: TagChange[] = [];
  const taken = new Set(album.songs.filter((s) => s.track).map((s) => `${s.disc ?? 1}:${s.track}`));
  for (const s of missing) {
    const got = trackFromPath(s.path);
    if (!got) continue;
    const slot = `${got.disc ?? s.disc ?? 1}:${got.track}`;
    if (taken.has(slot)) continue;
    taken.add(slot);
    changes.push({ itemId: s.id, field: 'track', from: null, to: got.track });
    if (got.disc !== undefined && s.disc !== got.disc)
      changes.push({ itemId: s.id, field: 'disc', from: s.disc ?? null, to: got.disc });
  }
  const complete =
    new Set(changes.filter((c) => c.field === 'track').map((c) => c.itemId)).size ===
    missing.length;
  const artist = majority(
    album.songs.map((s) => s.albumArtist ?? primaryArtist(s) ?? '').filter(Boolean),
  );
  return [
    {
      id: findingId('missing-track', [album.id]),
      kind: 'missing-track',
      title: album.title,
      ...(artist ? { artist } : {}),
      items: missing.map((s) => itemOf(s)),
      fix: changes.length ? { kind: 'tags', changes } : null,
      ...(changes.length ? { source: 'path' as const } : {}),
      ...(complete ? {} : { need: 'track' as const }),
    },
  ];
}

function spellingFinding(album: AlbumGroup): CareFinding[] {
  // Each artist name on the album by its folded form; two spellings of one folded form disagree.
  const spellings = new Map<string, string[]>();
  for (const s of album.songs) {
    for (const name of [...s.artists, s.albumArtist ?? '']) {
      if (isUnknownArtist(name)) continue;
      const k = fold(name).replace(/\s+/g, '');
      spellings.set(k, [...(spellings.get(k) ?? []), name]);
    }
  }
  const changes: TagChange[] = [];
  const variants: string[] = [];
  let to: string | undefined;
  for (const names of spellings.values()) {
    if (new Set(names).size < 2) continue;
    const best = majority(names)!;
    to ??= best;
    variants.push(...new Set(names));
    for (const s of album.songs) {
      for (const a of s.artists) {
        if (a !== best && fold(a).replace(/\s+/g, '') === fold(best).replace(/\s+/g, ''))
          changes.push({ itemId: s.id, field: 'artist', from: a, to: best });
      }
      const aa = s.albumArtist;
      if (aa && aa !== best && fold(aa).replace(/\s+/g, '') === fold(best).replace(/\s+/g, ''))
        changes.push({ itemId: s.id, field: 'albumArtist', from: aa, to: best });
    }
  }
  if (!changes.length) return [];
  const ids = new Set(changes.map((c) => c.itemId));
  return [
    {
      id: findingId('artist-spelling', [album.id]),
      kind: 'artist-spelling',
      title: album.title,
      ...(to ? { artist: to } : {}),
      items: album.songs.filter((s) => ids.has(s.id)).map((s) => itemOf(s)),
      fix: { kind: 'tags', changes },
      source: 'library',
      variants,
    },
  ];
}

function unknownArtistFindings(songs: readonly CareSong[]): CareFinding[] {
  const out: CareFinding[] = [];
  for (const s of songs) {
    if (s.artists.some((a) => !isUnknownArtist(a))) continue;
    const named = s.artists.find((a) => a.trim() !== '');
    const fromPath = artistFromPath(s.path, s.title);
    out.push({
      id: findingId('unknown-artist', [s.id]),
      kind: 'unknown-artist',
      title: s.title,
      items: [itemOf(s)],
      fix: fromPath ? artistFix(s, fromPath) : null,
      ...(fromPath ? { source: 'path' as const, artist: fromPath } : { need: 'artist' as const }),
      ...(named ? { variants: [named] } : {}),
    });
  }
  return out;
}

export function artistFix(song: CareSong, artist: string): CareFix {
  const from = song.artists.find((a) => a.trim() !== '') ?? null;
  return { kind: 'tags', changes: [{ itemId: song.id, field: 'artist', from, to: artist }] };
}

function coverFindings(songs: readonly CareSong[], albums: readonly CareAlbum[]): CareFinding[] {
  const artistOf = new Map<string, string>();
  for (const s of songs) {
    const a = s.albumArtist && !isUnknownArtist(s.albumArtist) ? s.albumArtist : primaryArtist(s);
    if (s.albumId && a && !artistOf.has(s.albumId)) artistOf.set(s.albumId, a);
  }
  return albums
    .filter((a) => !a.hasCover)
    .map((a) => {
      const artist =
        a.albumArtist && !isUnknownArtist(a.albumArtist) ? a.albumArtist : artistOf.get(a.id);
      return {
        id: findingId('missing-cover', [a.id]),
        kind: 'missing-cover' as const,
        title: a.title,
        ...(artist ? { artist } : {}),
        items: [{ id: a.id, title: a.title, ...(artist ? { artist } : {}) }],
        fix: null,
        need: 'cover' as const,
      };
    });
}

/** Every check, duplicates first. Songs the admin already hid are left out by the caller. */
export function detect(
  songs: readonly CareSong[],
  albums: readonly CareAlbum[] = [],
): CareFinding[] {
  return [
    ...findDuplicateSongs(songs),
    ...findSplitAlbums(songs),
    ...findTagProblems(songs, albums),
  ];
}

// ---------------------------------------------------------------------------------------------
// Picking a lookup's answer

/** A year from a MusicBrainz date ("1999-05-01", "1999"). */
export function yearOf(date: string | undefined): number | undefined {
  const m = /^(\d{4})/.exec(date ?? '');
  const y = m ? Number(m[1]) : NaN;
  return y >= 1900 && y <= 2100 ? y : undefined;
}

/**
 * The release group that is this album: the same name and an artist in common. Undefined when none
 * is, or when two disagree on the year (no guess).
 */
export function pickAlbumYear(
  album: { title: string; artist?: string | undefined },
  groups: readonly { title: string; artists: string[]; date?: string | undefined }[],
): number | undefined {
  const want = fold(splitDisc(album.title).base);
  const artist =
    album.artist && !isUnknownArtist(album.artist) ? artistKey(album.artist) : undefined;
  // Without an artist, any album of that name would do: no guess.
  if (!artist) return undefined;
  const years = new Set<number>();
  for (const g of groups) {
    if (fold(g.title) !== want) continue;
    if (!g.artists.some((a) => artistKey(a) === artist)) continue;
    const y = yearOf(g.date);
    if (y) years.add(y);
  }
  return years.size === 1 ? [...years][0] : undefined;
}

/**
 * The artist MusicBrainz credits for a song with this title and length: only when every matching
 * recording names the same artist.
 */
export function pickArtist(
  song: { title: string; duration?: number | undefined },
  recordings: readonly {
    title: string;
    artist?: string | undefined;
    length?: number | undefined;
  }[],
): string | undefined {
  const want = titleKey(song.title);
  const names = new Map<string, string>();
  for (const r of recordings) {
    if (!r.artist || titleKey(r.title) !== want) continue;
    if (song.duration !== undefined && r.length !== undefined) {
      if (Math.abs(r.length / 1000 - song.duration) > DURATION_SLACK_S) continue;
    } else if (song.duration !== undefined || r.length !== undefined) continue;
    names.set(artistKey(r.artist), r.artist);
  }
  return names.size === 1 ? [...names.values()][0] : undefined;
}

/** A cover from Deezer's album search: the same album name and artist. */
export function pickCover(
  album: { title: string; artist?: string | undefined },
  hits: readonly { title: string; artist: string; cover?: string | undefined }[],
): string | undefined {
  const want = titleKey(splitDisc(album.title).base);
  const artist =
    album.artist && !isUnknownArtist(album.artist) ? artistKey(album.artist) : undefined;
  if (!artist) return undefined;
  return hits.find(
    (h) => isDeezerImage(h.cover) && titleKey(h.title) === want && artistKey(h.artist) === artist,
  )?.cover;
}

/**
 * Only an https image on Deezer's image host: the hub hands the address to Jellyfin, which fetches
 * it from inside the house, so an answer naming any other address is refused.
 */
export function isDeezerImage(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const u = new URL(url);
    return (
      u.protocol === 'https:' &&
      (u.hostname === 'dzcdn.net' || u.hostname.endsWith('.dzcdn.net')) &&
      !u.username &&
      !u.password &&
      !u.port
    );
  } catch {
    return false;
  }
}

/**
 * Track and disc numbers from a MusicBrainz release's tracklist, by recording id or by title, for
 * the songs that have none. Each slot is given once.
 */
export function pickTracks(
  songs: readonly CareSong[],
  media: readonly {
    tracks: { title: string; recordingId?: string | undefined; number: number }[];
  }[],
  /** Slots the album's other songs already hold, as "disc:track" (disc from 1). */
  taken: readonly string[] = [],
): TagChange[] {
  const changes: TagChange[] = [];
  const used = new Set<string>(
    taken.map((slot) => {
      const [disc, track] = slot.split(':');
      return `${Number(disc) - 1}:${track}`;
    }),
  );
  for (const s of songs) {
    for (let d = 0; d < media.length; d++) {
      const hit = media[d]!.tracks.find(
        (t) =>
          !used.has(`${d}:${t.number}`) &&
          ((s.recordingId && t.recordingId === s.recordingId) ||
            titleKey(t.title) === titleKey(s.title)),
      );
      if (!hit) continue;
      used.add(`${d}:${hit.number}`);
      changes.push({ itemId: s.id, field: 'track', from: s.track ?? null, to: hit.number });
      if (media.length > 1 && s.disc !== d + 1)
        changes.push({ itemId: s.id, field: 'disc', from: s.disc ?? null, to: d + 1 });
      break;
    }
  }
  return changes;
}
