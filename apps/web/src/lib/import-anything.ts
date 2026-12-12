/**
 * Import from anything (F79) on the web: a picture, a pasted list or a public Spotify / Apple Music
 * link becomes a list (the hub reads pictures and links; a list the line patterns can read never
 * leaves the page), #62's matcher checks it against the library, and the songs the library lacks
 * can be requested through the hub's usual request path. Only the import page loads this module.
 */
import {
  MAX_IMAGE_BYTES,
  createImportClient,
  looksLikeLink,
  matchEntries,
  missingRequests,
  parseSongList,
} from '@renaissance/core/import-anything';
import type {
  ExtractFailure,
  ExtractRequest,
  Extraction,
  ImageType,
  ImportClient,
} from '@renaissance/core/import-anything';
import { HubClientError as HubError } from '@renaissance/core';
import { buildMatchIndex } from '@renaissance/core/playlist-import';
import type { ImportRow } from '@renaissance/core/playlist-import';
import type { TFunction } from 'i18next';

import { hubStore, requestsStore } from './hub';
import { libraryStore } from './library';
import type { ImportResult } from './playlist-import';
import { sessionStore } from './session';
import { toast } from './toast';

/** Why a source could not be read, as the page words it. */
export type AnythingError =
  | ExtractFailure
  | 'noHub'
  | 'imageType'
  | 'imageTooLarge'
  | 'unreadableText'
  | 'rateLimited'
  | 'invalid'
  | 'unauthorized'
  | 'unclearOnly'
  | 'offline';

export class AnythingImportError extends Error {
  constructor(readonly reason: AnythingError) {
    super(reason);
    this.name = 'AnythingImportError';
  }
}

/** Where the client comes from; tests swap `make`. Null while signed out or with no hub. */
export const importClientSource = {
  make(): ImportClient | null {
    const { client } = hubStore.get();
    const { session } = sessionStore.get();
    return client && session ? createImportClient({ url: client.url, token: session.token }) : null;
  },
};

const IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
/** The long edge the model reads best at; a bigger picture is scaled to it before it is sent. */
export const IMAGE_EDGE = 1568;
/** A picture at or under this size and edge is sent as it is (so a recorded fixture keeps its key). */
const SEND_AS_IS_BYTES = 1_500_000;

export function isImageFile(file: File): boolean {
  return file.type.startsWith('image/');
}

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * The picture as the hub takes it: as it is when small enough, else scaled down to `IMAGE_EDGE`
 * as a JPEG. HEIC and other types the model cannot read are refused here.
 */
export async function prepareImage(
  file: File,
): Promise<Extract<ExtractRequest, { kind: 'image' }>> {
  if (!IMAGE_TYPES.includes(file.type)) throw new AnythingImportError('imageType');
  const asIs = async () => ({
    kind: 'image' as const,
    mediaType: file.type as ImageType,
    data: await toBase64(file),
  });
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    if (file.size > MAX_IMAGE_BYTES) throw new AnythingImportError('imageTooLarge');
    return asIs();
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    if (file.size > MAX_IMAGE_BYTES) throw new AnythingImportError('imageTooLarge');
    return asIs();
  }
  const edge = Math.max(bitmap.width, bitmap.height);
  if (edge <= IMAGE_EDGE && file.size <= SEND_AS_IS_BYTES) {
    bitmap.close();
    return asIs();
  }
  const scale = Math.min(1, IMAGE_EDGE / edge);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', 0.85),
  );
  if (!blob || blob.size > MAX_IMAGE_BYTES) throw new AnythingImportError('imageTooLarge');
  return { kind: 'image', mediaType: 'image/jpeg', data: await toBase64(blob) };
}

async function viaHub(input: ExtractRequest, signal: AbortSignal): Promise<Extraction> {
  const client = importClientSource.make();
  if (!client) throw new AnythingImportError('noHub');
  let answer;
  try {
    answer = await client.extract(input, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof HubError) {
      if (error.status === 429) throw new AnythingImportError('rateLimited');
      if (error.status === 401 || error.status === 403)
        throw new AnythingImportError('unauthorized');
      if (error.status === 400 || error.status === 413) throw new AnythingImportError('invalid');
    }
    throw new AnythingImportError('offline');
  }
  const found = answer.extraction;
  if (found && found.entries.length > 0) return found;
  // Something was there, but every entry was too unclear or not in the source.
  if (found && found.unclear + found.dropped > 0) throw new AnythingImportError('unclearOnly');
  throw new AnythingImportError(answer.error ?? 'nothing');
}

/**
 * One source as a list: a picture through the hub; a link through the hub; a pasted list through
 * the line patterns, and through the hub's model only when they cannot read it.
 */
export async function readSource(
  source: { file: File } | { text: string },
  signal: AbortSignal,
): Promise<Extraction> {
  if ('file' in source) return viaHub(await prepareImage(source.file), signal);
  const text = source.text.trim();
  if (!text) throw new AnythingImportError('nothing');
  if (looksLikeLink(text)) return viaHub({ kind: 'link', url: text }, signal);
  const parsed = parseSongList(text);
  if (parsed.ok)
    return {
      origin: 'text',
      via: 'parse',
      entries: parsed.entries,
      unclear: parsed.unclear,
      dropped: 0,
      ...(parsed.name ? { name: parsed.name } : {}),
    };
  if (!importClientSource.make()) throw new AnythingImportError('unreadableText');
  return viaHub({ kind: 'text', text: text.slice(0, 20_000) }, signal);
}

/** The list against the library, as the review screen shows it. */
export function matchExtraction(extraction: Extraction): ImportResult {
  const index = buildMatchIndex(libraryStore.get().snapshot.tracks);
  const { rows, albums } = matchEntries(extraction.entries, index);
  return {
    name: extraction.name ?? '',
    rows,
    skipped: 0,
    origin: extraction.origin,
    ...(extraction.service ? { service: extraction.service } : {}),
    albums,
    unclear: extraction.unclear,
    dropped: extraction.dropped,
  };
}

/** Requests one tap may make; a longer list asks for the first ones and says so. */
export const MAX_REQUESTS = 50;

/** How many missing rows can be requested (they need a title and an artist). */
export function requestableCount(rows: readonly ImportRow[], albums?: ReadonlySet<number>): number {
  return missingRequests(rows, albums).length;
}

/**
 * Asks the hub for every missing song (or album), one request each through `POST /requests`, as
 * the search box's Add does. One toast says how many, with an Undo that cancels the new ones.
 */
export async function requestMissing(
  rows: readonly ImportRow[],
  albums: ReadonlySet<number> | undefined,
  t: TFunction,
): Promise<{ requested: number; failed: number }> {
  const { client } = hubStore.get();
  if (!client) {
    toast(t('import.request.noHub'), { tone: 'danger' });
    return { requested: 0, failed: 0 };
  }
  const wanted = missingRequests(rows, albums).slice(0, MAX_REQUESTS);
  const created: string[] = [];
  let requested = 0;
  let already = 0;
  let failed = 0;
  for (const { request } of wanted) {
    try {
      const result = await client.createRequest(request);
      if ('alreadyHere' in result) already += 1;
      else if ('alreadyRequested' in result) {
        already += 1;
        requestsStore.set((current) => new Map(current).set(result.request.id, result.request));
      } else {
        requested += 1;
        created.push(result.id);
        requestsStore.set((current) => new Map(current).set(result.id, result));
      }
    } catch (error) {
      failed += 1;
      // A full minute or a hub that went away: the rest would fail the same way.
      if (!(error instanceof HubError) || error.status === 429) break;
    }
  }
  const message = [
    requested || !already ? t('import.request.done', { count: requested }) : '',
    already ? t('import.request.already', { count: already }) : '',
    failed ? t('import.request.failed', { count: failed }) : '',
  ]
    .filter(Boolean)
    .join(' ');
  toast(message, {
    tone: requested + already === 0 ? 'danger' : 'info',
    ...(created.length
      ? {
          undo: () =>
            void (async () => {
              let cancelled = 0;
              for (const id of created) {
                try {
                  const back = await client.cancelRequest(id);
                  requestsStore.set((current) => new Map(current).set(back.id, back));
                  cancelled += 1;
                } catch {
                  /* already downloading: counted as kept */
                }
              }
              toast(t('import.request.undone', { count: cancelled }));
            })(),
        }
      : {}),
  });
  return { requested: requested + already, failed };
}
