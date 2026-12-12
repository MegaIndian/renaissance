/**
 * Library lookups with the hub's own API key (F86 "already here") and with the caller's token
 * (the Ask bar's instant layer, so results are what that user may see).
 */
import type { InstantResults, LibraryHit } from '@renaissance/core';

import { httpJson, mediaBrowserAuth } from '../http.js';
import type { Fetch } from '../http.js';
import { cleanTitle } from '../fetch/clean.js';
import { normalize, tokenOverlap } from '../text.js';

export interface JellyfinItem {
  Id: string;
  Name: string;
  Type: 'Audio' | 'MusicAlbum' | 'MusicArtist' | string;
  Artists?: string[];
  AlbumArtist?: string;
  AlbumArtists?: { Name: string; Id: string }[];
  Album?: string;
  AlbumId?: string;
  RunTimeTicks?: number;
  ProviderIds?: Record<string, string>;
  ImageTags?: Record<string, string>;
  Path?: string;
}

/** Whether anyone in the house has made a song theirs (Discover's clean-up keeps it if so). */
export interface ItemUsage {
  played: boolean;
  favourite: boolean;
  inPlaylist: boolean;
}

interface ItemsResult {
  Items: JellyfinItem[];
  TotalRecordCount: number;
}

export const TICKS_PER_SECOND = 10_000_000;
/** Songs per page when the tagger lists the whole library. */
export const ALL_TRACKS_PAGE = 1_000;

export function toHit(item: JellyfinItem): LibraryHit {
  const kind =
    item.Type === 'MusicAlbum' ? 'album' : item.Type === 'MusicArtist' ? 'artist' : 'track';
  const hit: LibraryHit = { id: item.Id, kind, title: item.Name };
  const artist = item.Artists?.[0] ?? item.AlbumArtist ?? item.AlbumArtists?.[0]?.Name;
  if (artist) hit.artist = artist;
  if (item.Album) hit.album = item.Album;
  if (item.RunTimeTicks) hit.duration = Math.round(item.RunTimeTicks / TICKS_PER_SECOND);
  if (item.ImageTags?.Primary) hit.imageId = item.Id;
  else if (item.AlbumId) hit.imageId = item.AlbumId;
  return hit;
}

export interface LibraryMatch {
  item: JellyfinItem;
  hit: LibraryHit;
}

/** Same title and the artist named: how the hub decides a request is already on the server. */
export function matchesTrack(
  item: JellyfinItem,
  title: string,
  artist: string,
  recordingId?: string,
): boolean {
  if (recordingId && item.ProviderIds?.MusicBrainzTrack === recordingId) return true;
  // "Crazy In Love (feat. JAŸ-Z)" in the file is the catalogue's "Crazy in Love": the featured
  // artist and edition tags are not part of the title.
  if (normalize(item.Name) !== normalize(title) && cleanTitle(item.Name) !== cleanTitle(title))
    return false;
  const names = [...(item.Artists ?? []), item.AlbumArtist ?? ''].filter(Boolean);
  return names.some((n) => tokenOverlap(artist, n) >= 0.6 || tokenOverlap(n, artist) >= 0.6);
}

export function matchesAlbum(
  item: JellyfinItem,
  title: string,
  artist: string,
  releaseGroupId?: string,
): boolean {
  if (releaseGroupId && item.ProviderIds?.MusicBrainzReleaseGroup === releaseGroupId) return true;
  if (normalize(item.Name) !== normalize(title)) return false;
  const names = [item.AlbumArtist ?? '', ...(item.AlbumArtists ?? []).map((a) => a.Name)].filter(
    Boolean,
  );
  return names.some((n) => tokenOverlap(artist, n) >= 0.6 || tokenOverlap(n, artist) >= 0.6);
}

export function jellyfinLibrary(options: {
  url: string | undefined;
  apiKey: string | undefined;
  fetch?: Fetch;
  /** Log the library refresh instead of asking for it (reads still run). */
  dryRun?: boolean;
  log?: { info(obj: Record<string, unknown>, msg: string): void };
}) {
  const doFetch = options.fetch ?? fetch;
  const configured = options.url !== undefined && options.apiKey !== undefined;

  async function items(token: string, params: Record<string, string>): Promise<JellyfinItem[]> {
    const url = new URL(`${options.url}/Items`);
    url.searchParams.set('Recursive', 'true');
    url.searchParams.set('Fields', 'ProviderIds,Path');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await httpJson<ItemsResult>(
      'jellyfin',
      url.toString(),
      { headers: { authorization: mediaBrowserAuth(token) }, timeoutMs: 8_000 },
      doFetch,
    );
    return res.body?.Items ?? [];
  }

  const adminGet = async <T>(path: string, params: Record<string, string> = {}): Promise<T> => {
    const url = new URL(`${options.url}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await httpJson<T>(
      'jellyfin',
      url.toString(),
      { headers: { authorization: mediaBrowserAuth(options.apiKey!) }, timeoutMs: 15_000 },
      doFetch,
    );
    return res.body;
  };

  return {
    configured,
    /**
     * Every song on the server with its MusicBrainz ids and genres (mood tags, F77), 1,000 a page
     * until the server's total is reached.
     */
    async allTracks(): Promise<(JellyfinItem & { Genres?: string[] })[]> {
      const out: (JellyfinItem & { Genres?: string[] })[] = [];
      for (let start = 0; ; start += ALL_TRACKS_PAGE) {
        const body = await adminGet<{
          Items?: (JellyfinItem & { Genres?: string[] })[];
          TotalRecordCount?: number;
        }>('/Items', {
          Recursive: 'true',
          IncludeItemTypes: 'Audio',
          Fields: 'ProviderIds,Genres',
          EnableImages: 'false',
          EnableUserData: 'false',
          StartIndex: String(start),
          Limit: String(ALL_TRACKS_PAGE),
        });
        const page = body?.Items ?? [];
        out.push(...page);
        if (page.length < ALL_TRACKS_PAGE || out.length >= (body?.TotalRecordCount ?? 0))
          return out;
      }
    },
    /**
     * Has anyone in the house played or favourited this song, or put it in a playlist? Every user
     * and every playlist is read; any failure throws, so the caller keeps the song.
     */
    async usage(itemId: string): Promise<ItemUsage> {
      const users = await adminGet<{ Id: string }[]>('/Users');
      const out: ItemUsage = { played: false, favourite: false, inPlaylist: false };
      for (const user of users) {
        const item = await adminGet<{
          UserData?: { PlayCount?: number; IsFavorite?: boolean; Played?: boolean };
        }>(`/Users/${user.Id}/Items/${itemId}`);
        if ((item.UserData?.PlayCount ?? 0) > 0 || item.UserData?.Played) out.played = true;
        if (item.UserData?.IsFavorite) out.favourite = true;
      }
      const lists = await adminGet<ItemsResult>('/Items', {
        IncludeItemTypes: 'Playlist',
        Recursive: 'true',
      });
      for (const list of lists.Items ?? []) {
        const inside = await adminGet<ItemsResult>(`/Playlists/${list.Id}/Items`, {
          ...(users[0] ? { userId: users[0].Id } : {}),
        });
        if ((inside.Items ?? []).some((i) => i.Id === itemId)) out.inPlaylist = true;
      }
      return out;
    },
    /** Is this song or album already on the server? Uses the hub's key: the whole library counts. */
    async find(input: {
      kind: 'track' | 'album';
      title: string;
      artist: string;
      recordingId?: string;
      releaseGroupId?: string;
    }): Promise<LibraryMatch | undefined> {
      if (!configured || !options.apiKey) return undefined;
      const found = await items(options.apiKey, {
        SearchTerm: input.title,
        IncludeItemTypes: input.kind === 'track' ? 'Audio' : 'MusicAlbum',
        Limit: '25',
      });
      const item = found.find((i) =>
        input.kind === 'track'
          ? matchesTrack(i, input.title, input.artist, input.recordingId)
          : matchesAlbum(i, input.title, input.artist, input.releaseGroupId),
      );
      return item ? { item, hit: toHit(item) } : undefined;
    },
    /**
     * Puts a song at the end of a profile's playlist (F62), with the hub's key acting for the
     * playlist's owner. `added` when it went in or was already there, `gone` when Jellyfin no longer
     * has the playlist (deleted, or not this profile's), so the caller stops trying. Throws when
     * Jellyfin does not answer.
     *
     * At the end, not in CSV order: Jellyfin's move and remove calls act only as the signed-in user,
     * and the hub's API key is no user, so it can add for the owner but cannot reorder.
     */
    async addToPlaylist(
      playlistId: string,
      itemId: string,
      userId: string,
    ): Promise<'added' | 'gone'> {
      if (!configured || !options.apiKey) throw new Error('Jellyfin is not configured');
      const auth = { authorization: mediaBrowserAuth(options.apiKey) };
      const base = `${options.url}/Playlists/${encodeURIComponent(playlistId)}/Items`;
      const listUrl = new URL(base);
      listUrl.searchParams.set('userId', userId);
      listUrl.searchParams.set('EnableImages', 'false');
      listUrl.searchParams.set('EnableUserData', 'false');
      const inside = await httpJson<ItemsResult | undefined>(
        'jellyfin',
        listUrl.toString(),
        { headers: auth, timeoutMs: 15_000, okStatuses: [400, 403, 404] },
        doFetch,
      );
      if (inside.status !== 200) return 'gone';
      if ((inside.body?.Items ?? []).some((i) => i.Id === itemId)) return 'added';
      if (options.dryRun) {
        options.log?.info({ dryRun: true, playlistId, itemId }, 'would add to the playlist');
        return 'added';
      }
      const addUrl = new URL(base);
      addUrl.searchParams.set('ids', itemId);
      addUrl.searchParams.set('userId', userId);
      const added = await httpJson(
        'jellyfin',
        addUrl.toString(),
        { method: 'POST', headers: auth, timeoutMs: 15_000, okStatuses: [204, 403, 404] },
        doFetch,
      );
      return added.status === 403 || added.status === 404 ? 'gone' : 'added';
    },
    /** The instant layer: what the caller may see, by their own token. */
    async search(token: string, text: string, limit = 8): Promise<InstantResults> {
      const empty: InstantResults = { tracks: [], albums: [], artists: [] };
      if (!options.url) return empty;
      const found = await items(token, {
        SearchTerm: text,
        IncludeItemTypes: 'Audio,MusicAlbum,MusicArtist',
        Limit: String(limit * 3),
      });
      const out: InstantResults = { tracks: [], albums: [], artists: [] };
      for (const item of found) {
        const hit = toHit(item);
        const list =
          hit.kind === 'track' ? out.tracks : hit.kind === 'album' ? out.albums : out.artists;
        if (list.length < limit) list.push(hit);
      }
      return out;
    },
    /**
     * Every track by the named artists the caller may see (one call, names pipe-separated), so a
     * typeahead row can be marked "in your library" when the typed words were the artist, not a
     * title the search would have found.
     */
    async tracksByArtists(
      token: string,
      names: readonly string[],
      limit = 200,
    ): Promise<LibraryHit[]> {
      if (!options.url || names.length === 0) return [];
      const found = await items(token, {
        Artists: names.join('|'),
        IncludeItemTypes: 'Audio',
        Limit: String(limit),
      });
      return found.map(toHit);
    },
    /**
     * Ask Jellyfin to look for new files after an import: only the music libraries, so a song is
     * listed in seconds instead of waiting on a scan of every film and show. Falls back to the whole
     * library when Jellyfin lists no music library.
     */
    async refresh(): Promise<boolean> {
      if (!configured || !options.apiKey) return false;
      if (options.dryRun) {
        options.log?.info({ dryRun: true }, 'would refresh the Jellyfin music libraries');
        return true;
      }
      const auth = { authorization: mediaBrowserAuth(options.apiKey) };
      const folders = await httpJson<{ ItemId?: string; CollectionType?: string }[]>(
        'jellyfin',
        `${options.url}/Library/VirtualFolders`,
        { headers: auth, timeoutMs: 8_000 },
        doFetch,
      ).catch(() => undefined);
      const music = (folders?.body ?? []).filter((f) => f.CollectionType === 'music' && f.ItemId);
      if (music.length === 0) {
        await httpJson(
          'jellyfin',
          `${options.url}/Library/Refresh`,
          { method: 'POST', headers: auth, okStatuses: [204] },
          doFetch,
        );
        return true;
      }
      for (const folder of music) {
        const url = new URL(`${options.url}/Items/${folder.ItemId!}/Refresh`);
        url.searchParams.set('Recursive', 'true');
        url.searchParams.set('MetadataRefreshMode', 'Default');
        url.searchParams.set('ImageRefreshMode', 'Default');
        url.searchParams.set('ReplaceAllMetadata', 'false');
        url.searchParams.set('ReplaceAllImages', 'false');
        await httpJson(
          'jellyfin',
          url.toString(),
          { method: 'POST', headers: auth, okStatuses: [204] },
          doFetch,
        );
      }
      return true;
    },
  };
}
export type JellyfinLibrary = ReturnType<typeof jellyfinLibrary>;
