/**
 * Tag editing's reads and writes on Jellyfin (F19), with the hub's API key. An item is read with
 * every field Jellyfin's update must be sent back (the update replaces the item with its body), and
 * written through `POST /Items/{id}`. Covers go through `/Items/{id}/Images/Primary` (an upload, as
 * base64) or Jellyfin's remote download (a picked cover). Library care (F83, ADR 0023) reads and
 * writes items the same way; the two clients share this shape and merge into one at merge time.
 */
import type { ItemDto } from '@renaissance/core/edit';

import { HttpError, httpJson, mediaBrowserAuth } from '../http.js';
import type { Fetch } from '../http.js';

/**
 * The fields a read asks for: what the editor shows and what an update must send back. `Settings`
 * is the one that brings `LockData`, `LockedFields` and `ForcedSortName`; without it an update would
 * unlock a locked item and clear its forced sort name. `Genres` brings `GenreItems` with it.
 */
export const ITEM_FIELDS = [
  'ProviderIds',
  'Path',
  'Tags',
  'Genres',
  'Studios',
  'People',
  'Overview',
  'DateCreated',
  'PremiereDate',
  'ProductionLocations',
  'Taglines',
  'OriginalTitle',
  'SortName',
  'Settings',
].join(',');

export const JELLYFIN_TYPE = { song: 'Audio', album: 'MusicAlbum', artist: 'MusicArtist' } as const;

export interface CoverImage {
  type: string;
  /** The picture, base64. */
  data: string;
}

export function editJellyfin(options: {
  url: string | undefined;
  apiKey: string | undefined;
  fetch?: Fetch;
  /** Log every write instead of making it (reads still run). */
  dryRun?: boolean;
  log?: { info(obj: Record<string, unknown>, msg: string): void };
}) {
  const doFetch = options.fetch ?? fetch;
  const configured = !!options.url && !!options.apiKey;
  const auth = () => ({ authorization: mediaBrowserAuth(options.apiKey ?? '') });
  const at = (path: string, params: Record<string, string> = {}): string => {
    const url = new URL(`${options.url}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url.toString();
  };

  async function items(params: Record<string, string>): Promise<ItemDto[]> {
    const res = await httpJson<{ Items?: ItemDto[] }>(
      'jellyfin',
      at('/Items', { ...params, Fields: ITEM_FIELDS, EnableUserData: 'false' }),
      { headers: auth(), timeoutMs: 30_000 },
      doFetch,
    );
    return res.body?.Items ?? [];
  }

  async function raw(
    method: 'POST' | 'DELETE',
    path: string,
    what: Record<string, unknown>,
    init: { body?: string; type?: string; params?: Record<string, string> } = {},
  ): Promise<void> {
    if (options.dryRun) {
      options.log?.info({ dryRun: true, method, path, ...what }, 'tag editing would write');
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    let res: Response;
    try {
      res = await doFetch(at(path, init.params), {
        method,
        headers: { ...auth(), ...(init.type ? { 'content-type': init.type } : {}) },
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: controller.signal,
      });
    } catch (error) {
      throw new HttpError('jellyfin', 0, `jellyfin unreachable: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
    await res.arrayBuffer().catch(() => undefined);
    if (!res.ok)
      throw new HttpError('jellyfin', res.status, `jellyfin answered ${res.status} on ${path}`);
  }

  return {
    configured,
    /** One item with every field an update sends back; null when Jellyfin no longer has it. */
    async item(id: string): Promise<ItemDto | null> {
      return (await items({ Ids: id })).find((i) => i.Id === id) ?? null;
    },
    /** An album's songs in disc and track order. */
    albumSongs(albumId: string): Promise<ItemDto[]> {
      return items({
        ParentId: albumId,
        IncludeItemTypes: 'Audio',
        Recursive: 'true',
        SortBy: 'ParentIndexNumber,IndexNumber,SortName',
      });
    },
    /** Jellyfin's item update: the whole item as read, with the edited fields replaced. */
    async update(dto: ItemDto): Promise<void> {
      if (options.dryRun) {
        options.log?.info({ dryRun: true, item: dto.Id }, 'tag editing would write');
        return;
      }
      await httpJson(
        'jellyfin',
        at(`/Items/${encodeURIComponent(dto.Id)}`),
        { method: 'POST', headers: auth(), body: dto, okStatuses: [204], timeoutMs: 30_000 },
        doFetch,
      );
    },
    /**
     * The album's cover as it is now, to put back on Undo; null when it has none, and when it cannot
     * be read (a cover file gone from disk, no answer in time): a broken cover must stay replaceable.
     */
    async cover(id: string): Promise<CoverImage | null> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      try {
        const res = await doFetch(at(`/Items/${encodeURIComponent(id)}/Images/Primary`), {
          headers: auth(),
          signal: controller.signal,
        });
        if (!res.ok) {
          await res.arrayBuffer().catch(() => undefined);
          return null;
        }
        const bytes = Buffer.from(await res.arrayBuffer());
        return {
          type: (res.headers.get('content-type') ?? 'image/jpeg').split(';')[0]!.trim(),
          data: bytes.toString('base64'),
        };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
    /** A picture the admin chose: Jellyfin takes the image as base64 in the body. */
    uploadCover(id: string, image: CoverImage): Promise<void> {
      return raw(
        'POST',
        `/Items/${encodeURIComponent(id)}/Images/Primary`,
        { item: id },
        { body: image.data, type: image.type },
      );
    },
    /** Jellyfin downloads the picture itself and makes it the cover. */
    downloadCover(id: string, imageUrl: string): Promise<void> {
      return raw(
        'POST',
        `/Items/${encodeURIComponent(id)}/RemoteImages/Download`,
        { item: id },
        { params: { Type: 'Primary', ImageUrl: imageUrl } },
      );
    },
    deleteCover(id: string): Promise<void> {
      return raw('DELETE', `/Items/${encodeURIComponent(id)}/Images/Primary`, { item: id });
    },
  };
}
export type EditJellyfin = ReturnType<typeof editJellyfin>;
