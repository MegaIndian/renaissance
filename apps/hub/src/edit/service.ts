/**
 * Tag and metadata editing (F19, ADR 0034), admins only. Opening an item answers its fields and a
 * stamp of them; a save quotes the stamp, and the hub reads the item again, refuses when the stamp
 * no longer matches (someone changed it since), writes the whole item back with only the edited
 * fields replaced, and keeps the item as it was so Undo can put those fields back. Undo in turn
 * refuses when the item was changed again after the save. The album page's multi-song edit and the
 * cover follow the same rules. The edits live in Jellyfin's database, not in the files.
 */
import { randomUUID } from 'node:crypto';

import {
  COVER_TYPES,
  MAX_COVER_BYTES,
  albumPart,
  changedFields,
  cleanFields,
  isCoverUrl,
  mergeFields,
  planBulk,
  readFields,
  restoreFields,
  stampOf,
  viewOf,
} from '@renaissance/core/edit';
import type {
  AlbumEditView,
  BulkSet,
  CoverChoice,
  EditField,
  EditFields,
  EditKind,
  EditResult,
  EditView,
  ItemDto,
  UndoResult,
} from '@renaissance/core/edit';

import type { DeezerClient } from '../catalogue/deezer.js';
import type { MusicBrainzClient } from '../catalogue/musicbrainz.js';
import type { CacheStore } from '../db/cache.js';
import { JELLYFIN_TYPE } from './jellyfin.js';
import type { CoverImage, EditJellyfin } from './jellyfin.js';

export type EditErrorCode =
  'not_found' | 'changed' | 'invalid' | 'undo_gone' | 'undo_changed' | 'bad_cover' | 'too_big';

export class EditError extends Error {
  readonly code: EditErrorCode;
  readonly field: EditField | undefined;
  constructor(code: EditErrorCode, message?: string, field?: EditField) {
    super(message ?? code);
    this.name = 'EditError';
    this.code = code;
    this.field = field;
  }
}

/** How long a save can be undone. */
export const UNDO_TTL_MS = 7 * 24 * 60 * 60_000;
const COVERS_TTL_MS = 24 * 60 * 60_000;

interface ItemUndo {
  kind: EditKind;
  /** The item as Jellyfin answered after the write (not kept with the undo record). */
  now?: ItemDto | undefined;
  /** The item as Jellyfin had it before the save. */
  before: ItemDto;
  keys: EditField[];
  /** The stamp right after the save; a different one at Undo means someone edited since. */
  after: string;
}

type UndoRecord = { by: string; at: string } & (
  | { type: 'items'; items: ItemUndo[] }
  | { type: 'cover'; albumId: string; before: CoverImage | null; afterTag: string | null }
);

export interface BulkInput {
  albumStamp: string;
  /** Every song's stamp as the album was opened. */
  stamps: Record<string, string>;
  set: BulkSet;
  /** Every song id in the new order, to renumber the tracks. */
  order?: string[] | undefined;
}

export type CoverInput = { url: string } | { image: CoverImage };

const quote = (s: string): string => `"${s.replace(/["\\]/g, ' ').trim()}"`;
const tagOf = (dto: ItemDto): string | null =>
  ((dto['ImageTags'] as Record<string, string> | undefined)?.['Primary'] as string | undefined) ??
  null;

export function editService(deps: {
  jellyfin: EditJellyfin;
  cache: CacheStore;
  musicBrainz: Pick<MusicBrainzClient, 'searchReleaseGroups'>;
  deezer: Pick<DeezerClient, 'searchAlbums'>;
  log?: { info(obj: Record<string, unknown>, msg: string): void };
  newId?: () => string;
  now?: () => Date;
}) {
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());
  const undoKey = (id: string): string => `edit-undo:${id}`;

  async function read(id: string, kind: EditKind): Promise<ItemDto> {
    const dto = await deps.jellyfin.item(id);
    if (!dto || dto['Type'] !== JELLYFIN_TYPE[kind]) throw new EditError('not_found');
    return dto;
  }

  function remember(record: UndoRecord): string {
    const id = newId();
    deps.cache.set(undoKey(id), record, UNDO_TTL_MS);
    return id;
  }

  function clean(kind: EditKind, fields: EditFields): EditFields {
    const result = cleanFields(kind, fields);
    if (!result.ok) throw new EditError('invalid', `check ${result.field}`, result.field);
    return result.fields;
  }

  /**
   * Writes each planned item in turn. If one fails, the ones already written are put back (best
   * effort) and the failure is passed on, so a multi-song edit is all or nothing.
   */
  async function writeAll(
    plan: { kind: EditKind; before: ItemDto; fields: EditFields; idsFrom?: ItemDto }[],
  ): Promise<ItemUndo[]> {
    const done: ItemUndo[] = [];
    try {
      for (const step of plan) {
        const keys = changedFields(readFields(step.before, step.kind), step.fields);
        if (!keys.length) continue;
        const merged = mergeFields(step.before, step.kind, step.fields, step.idsFrom);
        await deps.jellyfin.update(merged);
        // The stamp Undo checks comes from what Jellyfin kept, which may differ from what was sent
        // (it takes an existing artist's spelling): read it back, or fall back on the body.
        const now = (await deps.jellyfin.item(merged.Id).catch(() => null)) ?? undefined;
        done.push({
          kind: step.kind,
          before: step.before,
          keys,
          after: stampOf(now ?? merged, step.kind),
          now,
        });
      }
    } catch (error) {
      for (const item of done.reverse()) {
        const current = await deps.jellyfin.item(item.before.Id).catch(() => null);
        if (current)
          await deps.jellyfin
            .update(restoreFields(current, item.before, item.kind, item.keys))
            .catch(() => undefined);
      }
      throw error;
    }
    return done;
  }

  async function views(items: { id: string; kind: EditKind }[]): Promise<EditView[]> {
    const out: EditView[] = [];
    for (const { id, kind } of items) {
      // The write is done: a read that fails now leaves the item out, never the save.
      const dto = await deps.jellyfin.item(id).catch(() => null);
      if (dto) out.push(viewOf(dto, kind));
    }
    return out;
  }

  function finish(done: ItemUndo[], by: string): EditResult {
    const undoId = done.length
      ? remember({
          type: 'items',
          items: done.map(({ now: _now, ...item }) => item),
          by,
          at: now().toISOString(),
        })
      : null;
    deps.log?.info(
      { kind: 'edit', by, items: done.map((d) => ({ id: d.before.Id, fields: d.keys })) },
      'tags edited',
    );
    return {
      undoId,
      items: done.flatMap((d) => (d.now ? [viewOf(d.now, d.kind)] : [])),
    };
  }

  return {
    async open(id: string, kind: EditKind): Promise<EditView> {
      return viewOf(await read(id, kind), kind);
    },

    async openAlbum(id: string): Promise<AlbumEditView> {
      const album = await read(id, 'album');
      const songs = await deps.jellyfin.albumSongs(id);
      return { album: viewOf(album, 'album'), songs: songs.map((s) => viewOf(s, 'song')) };
    },

    async save(
      id: string,
      kind: EditKind,
      stamp: string,
      fields: EditFields,
      by: string,
    ): Promise<EditResult> {
      const wanted = clean(kind, fields);
      const before = await read(id, kind);
      if (stampOf(before, kind) !== stamp)
        throw new EditError('changed', 'the item changed since it was opened');
      return finish(await writeAll([{ kind, before, fields: wanted }]), by);
    },

    async bulk(albumId: string, input: BulkInput, by: string): Promise<EditResult> {
      const set = clean('song', input.set) as BulkSet;
      const album = await read(albumId, 'album');
      if (stampOf(album, 'album') !== input.albumStamp) throw new EditError('changed');
      const songs = await deps.jellyfin.albumSongs(albumId);
      const ids = new Set(songs.map((s) => s.Id));
      // A song added, removed or edited since the album was opened: the plan was made on another list.
      if (
        songs.length !== Object.keys(input.stamps).length ||
        songs.some((s) => input.stamps[s.Id] !== stampOf(s, 'song'))
      )
        throw new EditError('changed');
      if (
        input.order &&
        (input.order.length !== ids.size ||
          new Set(input.order).size !== ids.size ||
          input.order.some((id) => !ids.has(id)))
      )
        throw new EditError('invalid', 'the order must list every song once');
      const plan = planBulk(
        songs.map((s) => viewOf(s, 'song')),
        set,
        input.order,
      );
      const steps = [
        { kind: 'album' as const, before: album, fields: albumPart(set) },
        ...songs
          .filter((s) => plan.has(s.Id))
          .map((s) => ({ kind: 'song' as const, before: s, fields: plan.get(s.Id)! })),
      ];
      return finish(await writeAll(steps), by);
    },

    async covers(albumId: string): Promise<CoverChoice[]> {
      const album = await read(albumId, 'album');
      const title = typeof album['Name'] === 'string' ? album['Name'] : '';
      const artist = readFields(album, 'album').albumArtists?.[0] ?? '';
      if (!title) return [];
      const key = `edit-covers:${title.toLowerCase()}|${artist.toLowerCase()}`;
      const cached = deps.cache.get<CoverChoice[]>(key);
      if (cached) return cached;
      const out: CoverChoice[] = [];
      const [groups, albums] = await Promise.all([
        deps.musicBrainz
          .searchReleaseGroups(
            artist
              ? `releasegroup:${quote(title)} AND artist:${quote(artist)}`
              : `releasegroup:${quote(title)}`,
            5,
          )
          .catch(() => null),
        deps.deezer.searchAlbums(`${artist} ${title}`.trim(), 5).catch(() => undefined),
      ]);
      for (const group of groups ?? []) {
        const year = Number(group['first-release-date']?.slice(0, 4));
        out.push({
          source: 'musicbrainz',
          url: `https://coverartarchive.org/release-group/${group.id}/front-500`,
          thumb: `https://coverartarchive.org/release-group/${group.id}/front-250`,
          title: group.title,
          artist: group['artist-credit']?.map((c) => c.name).join(', ') ?? '',
          ...(Number.isInteger(year) && year > 0 ? { year } : {}),
        });
      }
      for (const hit of albums ?? []) {
        const url = hit.cover_big ?? hit.cover_medium;
        if (!url || !isCoverUrl(url)) continue;
        const year = Number(hit.release_date?.slice(0, 4));
        out.push({
          source: 'deezer',
          url,
          thumb: hit.cover_medium ?? url,
          title: hit.title,
          artist: hit.artist.name,
          ...(Number.isInteger(year) && year > 0 ? { year } : {}),
        });
      }
      // Only a full answer is kept: a source that failed is asked again next time.
      if (groups && albums) deps.cache.set(key, out, COVERS_TTL_MS);
      return out;
    },

    async setCover(
      albumId: string,
      stamp: string,
      input: CoverInput,
      by: string,
    ): Promise<EditResult> {
      if ('url' in input) {
        if (!isCoverUrl(input.url)) throw new EditError('bad_cover');
      } else {
        if (!(COVER_TYPES as readonly string[]).includes(input.image.type))
          throw new EditError('bad_cover');
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(input.image.data)) throw new EditError('bad_cover');
        if (Math.floor((input.image.data.length * 3) / 4) > MAX_COVER_BYTES)
          throw new EditError('too_big');
      }
      const album = await read(albumId, 'album');
      if (stampOf(album, 'album') !== stamp) throw new EditError('changed');
      const before = tagOf(album) ? await deps.jellyfin.cover(albumId) : null;
      if ('url' in input) await deps.jellyfin.downloadCover(albumId, input.url);
      else await deps.jellyfin.uploadCover(albumId, input.image);
      const after = await deps.jellyfin.item(albumId).catch(() => null);
      const undoId = remember({
        type: 'cover',
        albumId,
        before,
        afterTag: after ? tagOf(after) : null,
        by,
        at: now().toISOString(),
      });
      deps.log?.info(
        { kind: 'edit', by, items: [{ id: albumId, fields: ['cover'] }] },
        'cover set',
      );
      return { undoId, items: after ? [viewOf(after, 'album')] : [] };
    },

    async undo(undoId: string, by: string): Promise<UndoResult> {
      const record = deps.cache.get<UndoRecord>(undoKey(undoId));
      if (!record) throw new EditError('undo_gone');
      if (record.type === 'cover') {
        const album = await read(record.albumId, 'album');
        // A cover someone set since is theirs: Undo leaves it.
        if (tagOf(album) !== record.afterTag) throw new EditError('undo_changed');
        if (record.before) await deps.jellyfin.uploadCover(record.albumId, record.before);
        else await deps.jellyfin.deleteCover(record.albumId);
        deps.cache.delete(undoKey(undoId));
        deps.log?.info({ kind: 'edit', by, items: [record.albumId] }, 'cover edit undone');
        return { items: await views([{ id: record.albumId, kind: 'album' }]) };
      }
      // Every item is checked before any is written: Undo is all or nothing too.
      const current: ItemDto[] = [];
      for (const item of record.items) {
        const dto = await deps.jellyfin.item(item.before.Id);
        if (!dto || stampOf(dto, item.kind) !== item.after) throw new EditError('undo_changed');
        current.push(dto);
      }
      // The edited fields' old values, keeping the ids the names had before the edit.
      await writeAll(
        record.items.map((item, i) => {
          const before = readFields(item.before, item.kind);
          const fields: EditFields = {};
          for (const key of item.keys) (fields as Record<string, unknown>)[key] = before[key];
          return { kind: item.kind, before: current[i]!, fields, idsFrom: item.before };
        }),
      );
      deps.cache.delete(undoKey(undoId));
      deps.log?.info(
        { kind: 'edit', by, items: record.items.map((i) => i.before.Id) },
        'tag edit undone',
      );
      return { items: await views(record.items.map((i) => ({ id: i.before.Id, kind: i.kind }))) };
    },
  };
}
export type EditService = ReturnType<typeof editService>;
