/**
 * The ISRCs a Jellyfin library knows, for the playlist import (F58). Jellyfin keeps one in a song's
 * provider ids when the file is tagged with it. Read only when an import runs, not by the library
 * sync: the sync would carry every song's provider ids on every refresh for a key most libraries
 * never have.
 */
import { normalizeIsrc } from '../playlist-import';
import type { Session } from '../server-adapter';
import type { JellyfinAdapter } from './jellyfin';

export interface IsrcOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Songs per request. */
  pageSize?: number;
}

interface ItemsPage {
  Items?: { Id?: unknown; ProviderIds?: unknown }[];
  TotalRecordCount?: unknown;
}

function isrcOf(providerIds: unknown): string | undefined {
  if (!providerIds || typeof providerIds !== 'object') return undefined;
  for (const [key, value] of Object.entries(providerIds)) {
    if (key.toLowerCase() === 'isrc' && typeof value === 'string') return normalizeIsrc(value);
  }
  return undefined;
}

/**
 * Song id to ISRC for every song that has one. Any failure (an older server, a timeout) gives what
 * was read so far: the import then matches by artist and title alone. `fetch` is the caller's, so
 * the app's own handling of a revoked token (sign out on 401) applies here too.
 */
export async function jellyfinIsrcs(
  adapter: Pick<JellyfinAdapter, 'server' | 'authorizationHeader'>,
  session: Session,
  { fetch: fetchImpl = fetch, signal, pageSize = 2000 }: IsrcOptions = {},
): Promise<Map<string, string>> {
  const isrcs = new Map<string, string>();
  try {
    for (let start = 0; ; start += pageSize) {
      const url = new URL(`${adapter.server.url}/Items`);
      const params: Record<string, string> = {
        userId: session.userId,
        IncludeItemTypes: 'Audio',
        Recursive: 'true',
        Fields: 'ProviderIds',
        // A stable order, so pages neither overlap nor skip songs.
        SortBy: 'SortName,DateCreated',
        SortOrder: 'Ascending',
        EnableUserData: 'false',
        EnableImages: 'false',
        StartIndex: String(start),
        Limit: String(pageSize),
      };
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      const init: RequestInit = {
        headers: {
          Accept: 'application/json',
          Authorization: adapter.authorizationHeader(session.token),
        },
      };
      if (signal) init.signal = signal;
      const response = await fetchImpl(url, init);
      if (!response.ok) break;
      const page = (await response.json()) as ItemsPage;
      const items = Array.isArray(page.Items) ? page.Items : [];
      for (const item of items) {
        const isrc = isrcOf(item.ProviderIds);
        if (isrc && typeof item.Id === 'string') isrcs.set(item.Id, isrc);
      }
      if (items.length < pageSize) break;
      if (typeof page.TotalRecordCount === 'number' && start + pageSize >= page.TotalRecordCount) {
        break;
      }
    }
  } catch {
    /* matched by artist and title alone */
  }
  return isrcs;
}
