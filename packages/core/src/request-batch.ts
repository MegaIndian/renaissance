/**
 * An import's missing songs asked for in one tap (F62): the batch `POST /requests/batch` takes, its
 * answer row by row, and the builder from `missingTracks` with the rows the person left out. Its own
 * entry point (`@renaissance/core/request-batch`): only the import page and the hub load it, so the
 * app's first load does not carry it.
 */
import { z } from 'zod';

import { CollectionItem, HUB_MAX_TEXT, MusicRequest, NewRequest } from './hub';
import { HubError } from './hub-client';
import type { MissingTrack } from './playlist-import';
import { trimTrailingSlashes } from './url';

/** Songs per call; a longer list goes in several calls, in CSV order. */
export const MAX_REQUEST_BATCH = 100;

/** Where a batch came from: a Spotify import, by the playlist it made. */
export const RequestSource = z.object({
  kind: z.literal('import'),
  /** The playlist's name, as the Requests tab shows it ("From import: <name>"). */
  name: z.string().trim().min(1).max(HUB_MAX_TEXT),
  /** The playlist the import made; each song is added to it when it is Ready. */
  playlistId: z
    .string()
    .regex(/^[\w-]{1,64}$/)
    .optional(),
});
export type RequestSource = z.infer<typeof RequestSource>;

/** One song of a batch: an import asks for songs, never albums. */
export const BatchItem = NewRequest.extend({ kind: z.literal('track') });
export type BatchItem = z.infer<typeof BatchItem>;

export const RequestBatch = z.object({
  source: RequestSource,
  items: z.array(BatchItem).min(1).max(MAX_REQUEST_BATCH),
});
export type RequestBatch = z.infer<typeof RequestBatch>;

/** What happened to one song of a batch, in the order they were sent. */
export const RequestBatchResult = z.discriminatedUnion('kind', [
  /** A new request. */
  z.object({ kind: z.literal('requested'), request: MusicRequest }),
  /** Someone in the house (this profile included) already asked: this profile now watches it. */
  z.object({ kind: z.literal('onItsWay'), request: MusicRequest }),
  /** The server has it after all: nothing to fetch, and it went into the playlist at once. */
  z.object({ kind: z.literal('already'), item: CollectionItem }),
]);
export type RequestBatchResult = z.infer<typeof RequestBatchResult>;

export const RequestBatchAnswer = z.object({ results: z.array(RequestBatchResult) });
export type RequestBatchAnswer = z.infer<typeof RequestBatchAnswer>;

/** A missing row as the request it becomes, with its place in the CSV. */
export interface MissingRequest {
  index: number;
  request: BatchItem;
  /** Later rows naming the same song (CSV indexes): they follow this row's request. */
  also?: number[];
}

const clip = (value: string): string => value.trim().slice(0, HUB_MAX_TEXT).trim();

/**
 * The missing rows as requests, in CSV order, without the ones the person unticked (by CSV index).
 * A row with no artist cannot be looked for and is left out. A later row naming the same song (same
 * ISRC, or same title and artist) is not sent again: its index goes in the first row's `also`.
 */
export function missingRequests(
  missing: readonly MissingTrack[],
  optedOut: ReadonlySet<number> = new Set(),
): MissingRequest[] {
  const out: MissingRequest[] = [];
  const seen = new Map<string, MissingRequest>();
  for (const track of missing) {
    if (optedOut.has(track.index)) continue;
    const title = clip(track.title);
    const artist = clip(track.artist);
    if (!title || !artist) continue;
    const key = track.isrc ?? `${title.toLowerCase()}\n${artist.toLowerCase()}`;
    const first = seen.get(key);
    if (first) {
      (first.also ??= []).push(track.index);
      continue;
    }
    const request: BatchItem = { kind: 'track', title, artist };
    const album = track.album ? clip(track.album) : '';
    if (album) request.album = album;
    if (track.durationMs !== undefined && track.durationMs > 0)
      request.duration = track.durationMs / 1000;
    if (track.isrc) request.isrc = track.isrc;
    const row: MissingRequest = { index: track.index, request };
    seen.set(key, row);
    out.push(row);
  }
  return out;
}

/** The list cut into calls of at most `size`, in order. */
export function batches<T>(items: readonly T[], size = MAX_REQUEST_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** `POST /requests/batch` with the caller's Jellyfin token; a refusal throws the hub client's `HubError`. */
export async function sendRequestBatch(
  hub: { url: string; token: string; fetch?: typeof fetch },
  batch: RequestBatch,
  signal?: AbortSignal,
): Promise<RequestBatchAnswer> {
  const init: RequestInit = {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${hub.token}`,
    },
    body: JSON.stringify(batch),
  };
  if (signal) init.signal = signal;
  const res = await (hub.fetch ?? fetch)(`${trimTrailingSlashes(hub.url)}/requests/batch`, init);
  if (!res.ok) {
    let code = 'http_error';
    let message: string | undefined;
    try {
      const parsed = (await res.json()) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === 'string') code = parsed.error;
      if (typeof parsed.message === 'string') message = parsed.message;
    } catch {
      /* a body that is not JSON keeps the generic code */
    }
    throw new HubError(res.status, code, message);
  }
  return RequestBatchAnswer.parse(await res.json());
}
