/**
 * Tag and metadata editing (F19) through the hub, admins only. Loaded with the editor's chunk,
 * never the shell. The hub reads and writes Jellyfin and keeps what each save replaced; this side
 * asks, puts the saved items into the library cache at once, and words the answers with an Undo.
 */
import {
  AlbumEditView,
  CoverChoice,
  EditResult,
  EditView,
  UndoResult,
} from '@renaissance/core/edit';
import type {
  BulkSet,
  EditFields,
  EditKind,
  EditResult as EditResultT,
  EditView as EditViewT,
} from '@renaissance/core/edit';
import type { CacheItem } from '@renaissance/core';
import type { QueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';

import { hubStore, hubUrl } from './hub';
import { broadcastLibraryChange, patchItems } from './library';
import { sessionStore } from './session';
import { toast } from './toast';

/** A refused call: the hub's code (`changed`, `invalid`, ...), `admins` (403) or `away`. */
export class EditCallError extends Error {
  readonly status: number;
  readonly code: string;
  readonly field: string | undefined;
  constructor(status: number, code: string, field?: string) {
    super(code);
    this.name = 'EditCallError';
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

async function call<T>(
  schema: { parse(value: unknown): T },
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<T> {
  const token = sessionStore.get().session?.token;
  if (!token) throw new EditCallError(401, 'away');
  const base = hubStore.get().client?.url ?? hubUrl();
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new EditCallError(0, 'away');
  }
  if (!res.ok) {
    let code = res.status === 403 ? 'admins' : 'failed';
    let field: string | undefined;
    try {
      const answer = (await res.json()) as { error?: unknown; field?: unknown };
      if (res.status !== 403 && typeof answer.error === 'string') code = answer.error;
      if (typeof answer.field === 'string') field = answer.field;
    } catch {
      /* not JSON: the status decides */
    }
    throw new EditCallError(res.status, code, field);
  }
  return schema.parse(await res.json());
}

const id = (value: string): string => encodeURIComponent(value);

export const editApi = {
  open: (kind: EditKind, itemId: string) =>
    call(EditView, 'GET', `/edit/items/${id(itemId)}?kind=${kind}`),
  save: (view: EditViewT, fields: EditFields) =>
    call(EditResult, 'POST', `/edit/items/${id(view.id)}`, {
      kind: view.kind,
      stamp: view.stamp,
      fields,
    }),
  album: (albumId: string) => call(AlbumEditView, 'GET', `/edit/albums/${id(albumId)}`),
  bulk: (
    albumId: string,
    input: { albumStamp: string; stamps: Record<string, string>; set: BulkSet; order?: string[] },
  ) => call(EditResult, 'POST', `/edit/albums/${id(albumId)}/songs`, input),
  covers: (albumId: string) =>
    call(CoverChoice.array(), 'GET', `/edit/albums/${id(albumId)}/covers`),
  cover: (
    albumId: string,
    stamp: string,
    input: { url: string } | { image: { type: string; data: string } },
  ) => call(EditResult, 'POST', `/edit/albums/${id(albumId)}/cover`, { stamp, ...input }),
  undo: (undoId: string) => call(UndoResult, 'POST', `/edit/undo/${id(undoId)}`),
};

/** A picked file as the hub takes it: its type and the bytes as base64. */
export async function readImage(file: Blob): Promise<{ type: string; data: string }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return { type: file.type, data: btoa(binary) };
}

/**
 * The saved items into the library cache at once (the delta refresh would bring them later):
 * songs and albums read again from the server, an artist's new name patched in. The screens' own
 * server reads are refreshed too, and a new cover is fetched past the browser's cache.
 */
export async function showEdited(
  items: EditViewT[],
  queryClient: QueryClient,
  options: { cover?: boolean } = {},
): Promise<void> {
  const { adapter, session } = sessionStore.get();
  const music = items.filter((i) => i.kind !== 'artist').map((i) => i.id);
  if (adapter && session && music.length) {
    try {
      const fresh = await adapter.library(session).musicByIds(music);
      const byId = new Map<string, CacheItem>(
        [...fresh.tracks, ...fresh.albums].map((item) => [item.id, item]),
      );
      const swap = (item: CacheItem): CacheItem => byId.get(item.id) ?? item;
      patchItems('track', swap, { broadcast: false });
      patchItems('album', swap, { broadcast: false });
    } catch {
      /* the next refresh brings them */
    }
    if (options.cover) {
      for (const albumId of music) {
        for (const width of [72, 96, 300, 600]) {
          void fetch(adapter.imageUrl(session, albumId, width), {
            cache: 'reload',
            mode: 'no-cors',
          }).catch(() => undefined);
        }
      }
    }
  }
  for (const artist of items.filter((i) => i.kind === 'artist')) {
    const name = artist.fields.title;
    if (name === undefined) continue;
    patchItems(
      'artist',
      (item) =>
        'name' in item &&
        (item.id === artist.id || ('ids' in item && item.ids?.includes(artist.id)))
          ? { ...item, name }
          : item,
      { broadcast: false },
    );
  }
  broadcastLibraryChange();
  for (const key of ['album', 'albumTracks', 'artist']) {
    void queryClient.invalidateQueries({ queryKey: [key] });
  }
}

/** What a refused call means, in the editor's words. */
export function errorText(error: unknown, t: TFunction): string {
  const code = error instanceof EditCallError ? error.code : 'failed';
  switch (code) {
    case 'changed':
      return t('edit.changed');
    case 'admins':
      return t('edit.adminsOnly');
    case 'invalid':
      return t('edit.invalid');
    case 'not_found':
      return t('edit.gone');
    case 'too_big':
      return t('edit.coverTooBig');
    case 'bad_cover':
      return t('edit.coverRefused');
    case 'away':
    case 'jellyfin_not_configured':
      return t('edit.away');
    default:
      return t('error.failed');
  }
}

/** Says what a save did, with an Undo that puts the old values back. */
export function announce(
  result: EditResultT,
  message: string,
  t: TFunction,
  queryClient: QueryClient,
  options: { cover?: boolean } = {},
): void {
  const undoId = result.undoId;
  if (!undoId) {
    toast(t('edit.nothingChanged'));
    return;
  }
  toast(message, {
    undo: () =>
      void editApi.undo(undoId).then(
        async (undone) => {
          await showEdited(undone.items, queryClient, options);
          toast(t('edit.undone'));
        },
        (error: unknown) => {
          const code = error instanceof EditCallError ? error.code : '';
          toast(
            code === 'undo_changed'
              ? t('edit.undoChanged')
              : code === 'undo_gone'
                ? t('edit.undoGone')
                : t('error.failed'),
            { tone: 'danger' },
          );
        },
      ),
  });
}
