/**
 * Library care's reads and writes on Jellyfin (F83), with the hub's API key. Reads list every song
 * and album with what the checks need; writes go through Jellyfin's item update API
 * (`POST /Items/{id}` with the item as Jellyfin answered it, the changed fields replaced), its remote
 * image download for covers, and the hidden tag for an extra copy. Nothing here deletes a file.
 */
import type { CareAlbum, CareSong } from '@renaissance/core/care';

import { httpJson, mediaBrowserAuth } from '../http.js';
import type { Fetch } from '../http.js';

/**
 * The tag an extra copy carries once hidden. Every Jellyfin user gets it in their blocked tags, so
 * Jellyfin itself leaves the copy out of every library view and app (not only Renaissance).
 */
export const HIDDEN_TAG = 'Renaissance: hidden copy';
export const TICKS_PER_SECOND = 10_000_000;
export const CARE_PAGE = 1_000;

/**
 * The fields a care read asks for: what the checks read and what an update must send back.
 * `Settings` is the one that brings `LockData`, `LockedFields` and `ForcedSortName`; Jellyfin
 * ignores those names in `Fields`, and an update sent back without them unlocks a locked item and
 * clears its forced sort name.
 */
export const ITEM_FIELDS = [
  'ProviderIds',
  'Path',
  'MediaSources',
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

interface NameId {
  Name: string;
  Id?: string;
}

/** A Jellyfin item as its API answers; the update sends the whole object back. */
export interface JellyfinDto {
  Id: string;
  Name: string;
  Type?: string;
  Album?: string | null;
  AlbumId?: string | null;
  AlbumArtist?: string | null;
  AlbumArtists?: NameId[] | null;
  Artists?: string[] | null;
  ArtistItems?: NameId[] | null;
  ProductionYear?: number | null;
  IndexNumber?: number | null;
  ParentIndexNumber?: number | null;
  RunTimeTicks?: number | null;
  ProviderIds?: Record<string, string> | null;
  Path?: string | null;
  Tags?: string[] | null;
  ImageTags?: Record<string, string> | null;
  MediaSources?:
    | {
        Container?: string | null;
        Bitrate?: number | null;
        MediaStreams?:
          | {
              Type?: string;
              Codec?: string | null;
              BitRate?: number | null;
              SampleRate?: number | null;
              BitDepth?: number | null;
            }[]
          | null;
      }[]
    | null;
  [key: string]: unknown;
}

interface JellyfinUserRecord {
  Id: string;
  Name: string;
  Policy?: { BlockedTags?: string[] | null; [key: string]: unknown } | null;
}

const present = <T>(v: T | null | undefined): v is T => v !== null && v !== undefined;

/** A song as the care checks read it, and whether the admin already hid it. */
export function toCareSong(dto: JellyfinDto): CareSong & { hidden: boolean } {
  const artists = dto.Artists?.length
    ? dto.Artists
    : (dto.ArtistItems ?? []).map((a) => a.Name).filter(Boolean);
  const albumArtist = dto.AlbumArtist ?? dto.AlbumArtists?.[0]?.Name ?? undefined;
  const source = dto.MediaSources?.[0];
  const stream = source?.MediaStreams?.find((s) => s.Type === 'Audio');
  const ids = dto.ProviderIds ?? {};
  const song: CareSong & { hidden: boolean } = {
    id: dto.Id,
    title: dto.Name,
    artists: [...artists],
    hidden: (dto.Tags ?? []).includes(HIDDEN_TAG),
  };
  if (albumArtist) song.albumArtist = albumArtist;
  if (dto.Album) song.album = dto.Album;
  if (dto.AlbumId) song.albumId = dto.AlbumId;
  if (dto.ProductionYear) song.year = dto.ProductionYear;
  if (dto.IndexNumber) song.track = dto.IndexNumber;
  if (dto.ParentIndexNumber) song.disc = dto.ParentIndexNumber;
  if (dto.RunTimeTicks) song.duration = dto.RunTimeTicks / TICKS_PER_SECOND;
  const codec = stream?.Codec ?? source?.Container;
  if (codec) song.codec = codec.toLowerCase();
  const bitrate = stream?.BitRate ?? source?.Bitrate;
  if (bitrate) song.bitrate = bitrate;
  if (stream?.SampleRate) song.sampleRate = stream.SampleRate;
  if (stream?.BitDepth) song.bitDepth = stream.BitDepth;
  const recording = ids['MusicBrainzRecording'] ?? ids['MusicBrainzTrack'];
  if (recording) song.recordingId = recording;
  if (ids['MusicBrainzAlbum']) song.releaseId = ids['MusicBrainzAlbum'];
  if (dto.Path) song.path = dto.Path;
  return song;
}

export function toCareAlbum(dto: JellyfinDto): CareAlbum {
  const album: CareAlbum = { id: dto.Id, title: dto.Name, hasCover: !!dto.ImageTags?.['Primary'] };
  const artist = dto.AlbumArtist ?? dto.AlbumArtists?.[0]?.Name;
  if (artist) album.albumArtist = artist;
  return album;
}

export function careJellyfin(options: {
  url: string | undefined;
  apiKey: string | undefined;
  fetch?: Fetch;
  /** Log every write instead of making it (reads still run). */
  dryRun?: boolean;
  log?: { info(obj: Record<string, unknown>, msg: string): void };
}) {
  const doFetch = options.fetch ?? fetch;
  const configured = present(options.url) && present(options.apiKey);
  const auth = () => ({ authorization: mediaBrowserAuth(options.apiKey!) });

  async function get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const url = new URL(`${options.url}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await httpJson<T>(
      'jellyfin',
      url.toString(),
      { headers: auth(), timeoutMs: 30_000 },
      doFetch,
    );
    return res.body;
  }

  async function write(
    method: 'POST' | 'DELETE',
    path: string,
    what: Record<string, unknown>,
    body?: unknown,
    params: Record<string, string> = {},
  ): Promise<void> {
    if (options.dryRun) {
      options.log?.info({ dryRun: true, method, path, ...what }, 'library care would write');
      return;
    }
    const url = new URL(`${options.url}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    await httpJson(
      'jellyfin',
      url.toString(),
      {
        method,
        headers: auth(),
        ...(body !== undefined ? { body } : {}),
        okStatuses: [204],
        timeoutMs: 30_000,
      },
      doFetch,
    );
  }

  async function paged(type: 'Audio' | 'MusicAlbum', fields: string): Promise<JellyfinDto[]> {
    const out: JellyfinDto[] = [];
    for (let start = 0; ; start += CARE_PAGE) {
      const body = await get<{ Items?: JellyfinDto[]; TotalRecordCount?: number }>('/Items', {
        Recursive: 'true',
        IncludeItemTypes: type,
        Fields: fields,
        EnableUserData: 'false',
        StartIndex: String(start),
        Limit: String(CARE_PAGE),
      });
      const page = body?.Items ?? [];
      out.push(...page);
      const total = body?.TotalRecordCount;
      // Stop on the count only when Jellyfin gave one; otherwise on a short page.
      if (page.length < CARE_PAGE || (typeof total === 'number' && out.length >= total)) return out;
    }
  }

  return {
    configured,
    /** Every song, with the hidden ones marked. */
    async songs(): Promise<(CareSong & { hidden: boolean })[]> {
      return (await paged('Audio', 'ProviderIds,Path,MediaSources,Tags')).map(toCareSong);
    },
    async albums(): Promise<CareAlbum[]> {
      return (await paged('MusicAlbum', 'ProviderIds')).map(toCareAlbum);
    },
    /** One item with every field an update must send back; null when Jellyfin no longer has it. */
    async item(id: string): Promise<JellyfinDto | null> {
      const body = await get<{ Items?: JellyfinDto[] }>('/Items', {
        Ids: id,
        Fields: ITEM_FIELDS,
        EnableUserData: 'false',
      });
      return body?.Items?.find((i) => i.Id === id) ?? null;
    },
    /** Jellyfin's item update: the item as read, with the fields the fix changes. */
    update(dto: JellyfinDto): Promise<void> {
      return write('POST', `/Items/${encodeURIComponent(dto.Id)}`, { item: dto.Id }, dto);
    },
    /** Jellyfin downloads the image itself and makes it the album's cover. */
    downloadCover(albumId: string, imageUrl: string): Promise<void> {
      return write(
        'POST',
        `/Items/${encodeURIComponent(albumId)}/RemoteImages/Download`,
        { item: albumId },
        undefined,
        { Type: 'Primary', ImageUrl: imageUrl },
      );
    },
    deleteCover(albumId: string): Promise<void> {
      return write('DELETE', `/Items/${encodeURIComponent(albumId)}/Images/Primary`, {
        item: albumId,
      });
    },
    /**
     * Adds the hidden tag to every user's blocked tags, so a hidden copy leaves every library view.
     * Returns how many users changed; a user who already blocks it is left alone.
     */
    async blockHiddenTag(): Promise<number> {
      const users = await get<JellyfinUserRecord[]>('/Users');
      let changed = 0;
      for (const user of users ?? []) {
        if (!user.Policy) continue;
        const blocked = user.Policy.BlockedTags ?? [];
        if (blocked.includes(HIDDEN_TAG)) continue;
        await write(
          'POST',
          `/Users/${encodeURIComponent(user.Id)}/Policy`,
          { user: user.Id },
          { ...user.Policy, BlockedTags: [...blocked, HIDDEN_TAG] },
        );
        changed += 1;
      }
      return changed;
    },
  };
}
export type CareJellyfin = ReturnType<typeof careJellyfin>;
