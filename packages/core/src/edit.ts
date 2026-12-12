/**
 * Tag and metadata editing for admins (F19): the fields an admin can change on a song, an album or
 * an artist, how they are read from a Jellyfin item and written back onto it, the stamp that tells
 * whether an item changed since it was opened, and the plans for an album's multi-song edit.
 *
 * Jellyfin's item update (`POST /Items/{id}`) replaces the item with the body it is sent, so a write
 * always starts from the whole item as Jellyfin answered it and changes only the edited fields
 * (`mergeFields`); nothing else is dropped. A subpath export (`@renaissance/core/edit`), outside the
 * barrel, so the web shell never carries it.
 */
import { z } from 'zod';

export const EditKind = z.enum(['song', 'album', 'artist']);
export type EditKind = z.infer<typeof EditKind>;

/** Every field an edit can carry; which ones a kind shows is `EDITABLE`. */
export const EditFields = z
  .object({
    title: z.string(),
    artists: z.array(z.string()),
    albumArtists: z.array(z.string()),
    album: z.string(),
    track: z.number().int().nullable(),
    disc: z.number().int().nullable(),
    year: z.number().int().nullable(),
    genres: z.array(z.string()),
  })
  .partial();
export type EditFields = z.infer<typeof EditFields>;
export type EditField = keyof EditFields;

export const EDITABLE: Record<EditKind, readonly EditField[]> = {
  song: ['title', 'artists', 'albumArtists', 'album', 'track', 'disc', 'year', 'genres'],
  album: ['title', 'albumArtists', 'year', 'genres'],
  artist: ['title', 'genres'],
};

/** An item as opened for editing: what it holds now and the stamp a save must quote. */
export const EditView = z.object({
  id: z.string().min(1),
  kind: EditKind,
  stamp: z.string().min(1),
  fields: EditFields,
  /** Albums: whether the album has a cover now. */
  hasCover: z.boolean().optional(),
});
export type EditView = z.infer<typeof EditView>;

/** An album with its songs, for the multi-song edit. */
export const AlbumEditView = z.object({ album: EditView, songs: z.array(EditView) });
export type AlbumEditView = z.infer<typeof AlbumEditView>;

/** What a save answers: the items as they read now, and the id Undo quotes. */
export const EditResult = z.object({
  /** Null when nothing changed (the save named the values the item already had). */
  undoId: z.string().min(1).nullable(),
  items: z.array(EditView),
});
export type EditResult = z.infer<typeof EditResult>;

export const UndoResult = z.object({ items: z.array(EditView) });
export type UndoResult = z.infer<typeof UndoResult>;

/** A cover to pick, from MusicBrainz (the Cover Art Archive) or Deezer. */
export const CoverChoice = z.object({
  source: z.enum(['musicbrainz', 'deezer']),
  url: z.url(),
  thumb: z.url(),
  title: z.string(),
  artist: z.string(),
  year: z.number().int().optional(),
});
export type CoverChoice = z.infer<typeof CoverChoice>;

/** The album-wide changes of a multi-song edit; absent means "leave as it is". */
export const BulkSet = z
  .object({
    albumArtists: z.array(z.string()),
    year: z.number().int().nullable(),
    genres: z.array(z.string()),
  })
  .partial();
export type BulkSet = z.infer<typeof BulkSet>;

/** Upload limit for a cover, in bytes of the image itself. */
export const MAX_COVER_BYTES = 5 * 1024 * 1024;
export const COVER_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

/** A Jellyfin item as its API answers. The update sends the whole object back. */
export interface ItemDto {
  Id: string;
  [key: string]: unknown;
}

interface NameId {
  Name: string;
  Id?: string;
}

const names = (value: unknown): string[] =>
  Array.isArray(value)
    ? value
        .map((v) =>
          typeof v === 'string' ? v : typeof v?.Name === 'string' ? (v.Name as string) : '',
        )
        .filter((v) => v.length > 0)
    : [];

const numberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** The fields of a kind as the item holds them now. */
export function readFields(dto: ItemDto, kind: EditKind): EditFields {
  const artists = names(dto['ArtistItems']).length
    ? names(dto['ArtistItems'])
    : names(dto['Artists']);
  const albumArtists = names(dto['AlbumArtists']).length
    ? names(dto['AlbumArtists'])
    : typeof dto['AlbumArtist'] === 'string' && dto['AlbumArtist']
      ? [dto['AlbumArtist']]
      : [];
  const all: Required<EditFields> = {
    title: typeof dto['Name'] === 'string' ? dto['Name'] : '',
    artists,
    albumArtists,
    album: typeof dto['Album'] === 'string' ? dto['Album'] : '',
    track: numberOrNull(dto['IndexNumber']),
    disc: numberOrNull(dto['ParentIndexNumber']),
    year: numberOrNull(dto['ProductionYear']),
    genres: names(dto['GenreItems']).length ? names(dto['GenreItems']) : names(dto['Genres']),
  };
  const out: EditFields = {};
  for (const key of EDITABLE[kind]) (out as Record<string, unknown>)[key] = all[key];
  return out;
}

/** FNV-1a, 32 bits, as hex: short, stable, and the same in every runtime. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * What the editable fields hold, as a short stamp. A save quotes the stamp it opened with; a
 * different stamp now means someone changed the item since, and the save is refused.
 */
export function stampOf(dto: ItemDto, kind: EditKind): string {
  const fields = readFields(dto, kind);
  return fnv1a(JSON.stringify(EDITABLE[kind].map((key) => [key, fields[key] ?? null])));
}

export function viewOf(dto: ItemDto, kind: EditKind): EditView {
  const view: EditView = {
    id: dto.Id,
    kind,
    stamp: stampOf(dto, kind),
    fields: readFields(dto, kind),
  };
  if (kind === 'album') {
    const tags = dto['ImageTags'] as Record<string, unknown> | null | undefined;
    view.hasCover = !!tags?.['Primary'];
  }
  return view;
}

/** Names onto Jellyfin's name-and-id list, keeping the id of every name it already had. */
function nameItems(sources: unknown[], list: string[]): NameId[] {
  const known = new Map<string, NameId>();
  for (const previous of sources) {
    if (!Array.isArray(previous)) continue;
    for (const item of previous as NameId[]) {
      if (item?.Id && typeof item.Name === 'string' && !known.has(item.Name.toLowerCase()))
        known.set(item.Name.toLowerCase(), item);
    }
  }
  return list.map((name) => {
    const had = known.get(name.toLowerCase());
    return had?.Id && had.Name === name ? { Name: name, Id: had.Id } : { Name: name };
  });
}

function sameList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  return (a ?? []).length === (b ?? []).length && (a ?? []).every((v, i) => v === b?.[i]);
}

/** The fields whose values differ, among the ones `after` carries. */
export function changedFields(before: EditFields, after: EditFields): EditField[] {
  return (Object.keys(after) as EditField[]).filter((key) => {
    const a = before[key];
    const b = after[key];
    if (Array.isArray(a) || Array.isArray(b))
      return !sameList(a as string[] | undefined, b as string[]);
    return (a ?? null) !== (b ?? null);
  });
}

/**
 * The item with the edited fields replaced and every other field as Jellyfin gave it. Only the
 * fields the kind allows and the edit changes are touched; the plain and the name-and-id copies of
 * a list (`Artists` and `ArtistItems`, `AlbumArtist` and `AlbumArtists`, `Genres` and
 * `GenreItems`) are kept in step, keeping each known name's id.
 */
export function mergeFields(
  dto: ItemDto,
  kind: EditKind,
  fields: EditFields,
  /** Another copy of the item whose names' ids are also kept (Undo: the item before the edit). */
  idsFrom?: ItemDto,
): ItemDto {
  const ids = (key: string): unknown[] => [dto[key], idsFrom?.[key]];
  const allowed = new Set(EDITABLE[kind]);
  const wanted: EditFields = {};
  for (const key of Object.keys(fields) as EditField[]) {
    if (allowed.has(key)) (wanted as Record<string, unknown>)[key] = fields[key];
  }
  const changed = changedFields(readFields(dto, kind), wanted);
  const out: ItemDto = { ...dto };
  for (const key of changed) {
    switch (key) {
      case 'title':
        out['Name'] = wanted.title ?? '';
        break;
      case 'album':
        out['Album'] = wanted.album ?? '';
        break;
      case 'track':
        out['IndexNumber'] = wanted.track ?? null;
        break;
      case 'disc':
        out['ParentIndexNumber'] = wanted.disc ?? null;
        break;
      case 'year': {
        const year = wanted.year ?? null;
        out['ProductionYear'] = year;
        // A release date in another year would win over the year on the next read.
        const premiere = dto['PremiereDate'];
        if (typeof premiere === 'string' && premiere.slice(0, 4) !== String(year)) {
          out['PremiereDate'] =
            year === null ? null : `${String(year).padStart(4, '0')}-01-01T00:00:00.0000000Z`;
        }
        break;
      }
      case 'artists': {
        const list = wanted.artists ?? [];
        out['Artists'] = [...list];
        out['ArtistItems'] = nameItems(ids('ArtistItems'), list);
        break;
      }
      case 'albumArtists': {
        const list = wanted.albumArtists ?? [];
        out['AlbumArtists'] = nameItems(ids('AlbumArtists'), list);
        out['AlbumArtist'] = list[0] ?? null;
        break;
      }
      case 'genres': {
        const list = wanted.genres ?? [];
        out['Genres'] = [...list];
        out['GenreItems'] = nameItems(ids('GenreItems'), list);
        break;
      }
    }
  }
  return out;
}

/** The previous values of `keys` written back onto the item as it is now (Undo). */
export function restoreFields(
  current: ItemDto,
  previous: ItemDto,
  kind: EditKind,
  keys: readonly EditField[],
): ItemDto {
  const before = readFields(previous, kind);
  const pick: EditFields = {};
  for (const key of keys) {
    if (key in before) (pick as Record<string, unknown>)[key] = before[key];
  }
  return mergeFields(current, kind, pick, previous);
}

export type CleanResult = { ok: true; fields: EditFields } | { ok: false; field: EditField };

const tidy = (s: string): string => s.replace(/\s+/g, ' ').trim();

function tidyList(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const value = tidy(raw);
    if (!value || seen.has(value.toLowerCase())) continue;
    seen.add(value.toLowerCase());
    out.push(value);
  }
  return out;
}

const LIMITS = { track: [1, 9999], disc: [1, 999], year: [1000, 2999] } as const;

/**
 * An edit as typed, tidied (spaces collapsed, empty and repeated names dropped) and checked: a
 * title is required, and track, disc and year must be whole numbers in range or empty. The first
 * field that fails is named. Fields the kind does not edit are dropped.
 */
export function cleanFields(kind: EditKind, input: EditFields): CleanResult {
  const out: EditFields = {};
  for (const key of EDITABLE[kind]) {
    if (!(key in input)) continue;
    const value = input[key];
    switch (key) {
      case 'title':
      case 'album': {
        const text = tidy(typeof value === 'string' ? value : '');
        if (key === 'title' && !text) return { ok: false, field: key };
        out[key] = text;
        break;
      }
      case 'artists':
      case 'albumArtists':
      case 'genres':
        out[key] = tidyList(Array.isArray(value) ? (value as string[]) : []);
        break;
      case 'track':
      case 'disc':
      case 'year': {
        if (value === null || value === undefined) {
          out[key] = null;
          break;
        }
        const [min, max] = LIMITS[key];
        if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
          return { ok: false, field: key };
        out[key] = value;
        break;
      }
    }
  }
  return { ok: true, fields: out };
}

/** A number typed in a field: empty is null, anything not a whole number is NaN (refused). */
export function parseNumber(text: string): number | null {
  const value = text.trim();
  if (!value) return null;
  return /^\d{1,4}$/.test(value) ? Number(value) : Number.NaN;
}

/**
 * Track numbers for an album's songs in the order given: 1, 2, 3 within each disc, discs kept as
 * the songs carry them (a song without a disc counts as disc 1).
 */
export function renumber(
  songs: readonly { id: string; disc?: number | null }[],
): Map<string, number> {
  const next = new Map<number, number>();
  const out = new Map<string, number>();
  for (const song of songs) {
    const disc = song.disc ?? 1;
    const n = (next.get(disc) ?? 0) + 1;
    next.set(disc, n);
    out.set(song.id, n);
  }
  return out;
}

/**
 * Each song's edit in a multi-song edit: the album-wide values, and the new track number when the
 * songs are renumbered (`order` lists every song id in the new order). Songs the plan leaves as
 * they are get no entry.
 */
export function planBulk(
  songs: readonly EditView[],
  set: BulkSet,
  order?: readonly string[],
): Map<string, EditFields> {
  const numbers = order
    ? renumber(
        order
          .map((id) => songs.find((s) => s.id === id))
          .filter((s): s is EditView => !!s)
          .map((s) => ({ id: s.id, disc: s.fields.disc ?? null })),
      )
    : undefined;
  const plan = new Map<string, EditFields>();
  for (const song of songs) {
    const wanted: EditFields = {};
    if (set.albumArtists) wanted.albumArtists = set.albumArtists;
    if (set.year !== undefined) wanted.year = set.year;
    if (set.genres) wanted.genres = set.genres;
    const track = numbers?.get(song.id);
    if (track !== undefined) wanted.track = track;
    const changed = changedFields(song.fields, wanted);
    if (!changed.length) continue;
    const fields: EditFields = {};
    for (const key of changed) (fields as Record<string, unknown>)[key] = wanted[key];
    plan.set(song.id, fields);
  }
  return plan;
}

/** The album-level part of a multi-song edit: what the album item itself takes. */
export function albumPart(set: BulkSet): EditFields {
  const out: EditFields = {};
  if (set.albumArtists) out.albumArtists = set.albumArtists;
  if (set.year !== undefined) out.year = set.year;
  if (set.genres) out.genres = set.genres;
  return out;
}

/**
 * Hosts a picked cover may come from: the Cover Art Archive (and the Internet Archive it redirects
 * to) and Deezer's image servers. Jellyfin fetches the picture itself, so nothing else is passed on.
 */
export function isCoverUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port)
    return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'coverartarchive.org' ||
    host === 'archive.org' ||
    host.endsWith('.archive.org') ||
    host === 'cdn-images.dzcdn.net' ||
    host === 'e-cdns-images.dzcdn.net' ||
    host === 'cdns-images.dzcdn.net'
  );
}
