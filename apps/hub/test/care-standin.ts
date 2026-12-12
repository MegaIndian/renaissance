/**
 * A stand-in Jellyfin for library care (F83): the item, image and user-policy endpoints the care
 * job reads and writes, held in memory, answering the way Jellyfin 10.10 does. The update keeps what
 * Jellyfin keeps: the artists from `ArtistItems`, the album artists from `AlbumArtists`. The lock
 * fields come back only when `Fields` has `Settings`, and an update without them unlocks the item
 * and clears its forced sort name, as Jellyfin's does.
 */
import type { JellyfinDto } from '../src/care/jellyfin.js';

/** What Jellyfin returns only under `Fields=Settings`. */
const SETTINGS_FIELDS = ['LockData', 'LockedFields', 'ForcedSortName'] as const;

/** An item as Jellyfin answers a read: the lock fields only when `Settings` was asked for. */
function asRead(dto: JellyfinDto, fields: string | null): JellyfinDto {
  const copy = structuredClone(dto);
  if (!(fields ?? '').split(',').includes('Settings'))
    for (const key of SETTINGS_FIELDS) delete copy[key];
  return copy;
}

export const STANDIN_URL = 'http://jf.care';
export const STANDIN_KEY = 'care-key';

export interface StandinSong {
  id: string;
  title: string;
  artists?: string[];
  albumArtist?: string;
  album?: string;
  albumId?: string;
  year?: number;
  track?: number;
  disc?: number;
  seconds?: number;
  codec?: string;
  kbps?: number;
  recordingId?: string;
  releaseId?: string;
  path?: string;
}

export function careStandin(seed: {
  songs: StandinSong[];
  albums?: { id: string; title: string; albumArtist?: string; cover?: boolean }[];
  users?: string[];
}) {
  const items = new Map<string, JellyfinDto>();
  for (const s of seed.songs) {
    const dto: JellyfinDto = {
      Id: s.id,
      Name: s.title,
      Type: 'Audio',
      Artists: s.artists ?? [],
      ArtistItems: (s.artists ?? []).map((n, i) => ({ Name: n, Id: `ar-${s.id}-${i}` })),
      AlbumArtist: s.albumArtist ?? null,
      AlbumArtists: s.albumArtist ? [{ Name: s.albumArtist, Id: `aa-${s.albumArtist}` }] : [],
      Album: s.album ?? null,
      AlbumId: s.albumId ?? null,
      ProductionYear: s.year ?? null,
      IndexNumber: s.track ?? null,
      ParentIndexNumber: s.disc ?? null,
      RunTimeTicks: (s.seconds ?? 200) * 10_000_000,
      ProviderIds: {
        ...(s.recordingId ? { MusicBrainzRecording: s.recordingId } : {}),
        ...(s.releaseId ? { MusicBrainzAlbum: s.releaseId } : {}),
      },
      Path: s.path ?? `/music/${s.id}.${s.codec ?? 'mp3'}`,
      Tags: [],
      Genres: ['Pop'],
      LockData: false,
      LockedFields: [],
      MediaSources: [
        {
          Container: s.codec ?? 'mp3',
          Bitrate: (s.kbps ?? 320) * 1000,
          MediaStreams: [
            { Type: 'Audio', Codec: s.codec ?? 'mp3', BitRate: (s.kbps ?? 320) * 1000 },
          ],
        },
      ],
    };
    items.set(s.id, dto);
  }
  for (const a of seed.albums ?? []) {
    items.set(a.id, {
      Id: a.id,
      Name: a.title,
      Type: 'MusicAlbum',
      AlbumArtist: a.albumArtist ?? null,
      AlbumArtists: a.albumArtist ? [{ Name: a.albumArtist }] : [],
      ImageTags: a.cover === false ? {} : { Primary: `img-${a.id}` },
    });
  }
  const users = (seed.users ?? ['admin', 'mom']).map((name, i) => ({
    Id: `user-${i}`,
    Name: name,
    Policy: {
      IsAdministrator: i === 0,
      BlockedTags: [] as string[],
      AuthenticationProviderId: 'Default',
      PasswordResetProviderId: 'Default',
    },
  }));
  const writes: { method: string; path: string; body?: unknown }[] = [];
  /** Item ids whose next update fails with 500, once each. */
  const failNext = new Set<string>();
  let down = false;

  const json = (body: unknown, status = 200) =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
    );
    if (url.origin !== STANDIN_URL) return json({ error: 'not here' }, 404);
    if (down) throw new TypeError('fetch failed');
    const auth = (init.headers as Record<string, string> | undefined)?.authorization ?? '';
    if (!auth.includes(`Token="${STANDIN_KEY}"`)) return json(undefined, 401);
    const method = init.method ?? 'GET';
    const path = url.pathname;
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    if (method !== 'GET') writes.push({ method, path, ...(body !== undefined ? { body } : {}) });

    if (method === 'GET' && path === '/Items') {
      const fields = url.searchParams.get('Fields');
      const ids = url.searchParams.get('Ids');
      if (ids) {
        const found = ids
          .split(',')
          .map((id) => items.get(id))
          .filter((d): d is JellyfinDto => !!d)
          .map((d) => asRead(d, fields));
        return json({ Items: found, TotalRecordCount: found.length });
      }
      const type = url.searchParams.get('IncludeItemTypes');
      const all = [...items.values()].filter((d) => d.Type === type);
      const start = Number(url.searchParams.get('StartIndex') ?? 0);
      const limit = Number(url.searchParams.get('Limit') ?? 1000);
      return json({
        Items: all.slice(start, start + limit).map((d) => asRead(d, fields)),
        TotalRecordCount: all.length,
      });
    }
    const update = /^\/Items\/([^/]+)$/.exec(path);
    if (method === 'POST' && update) {
      const id = decodeURIComponent(update[1]!);
      const current = items.get(id);
      if (!current) return json(undefined, 404);
      if (failNext.delete(id)) return json({ error: 'boom' }, 500);
      const dto = body as JellyfinDto;
      // What Jellyfin's UpdateItem keeps: names from ArtistItems and AlbumArtists, not Artists.
      const artists = (dto.ArtistItems ?? []).map((a) => a.Name);
      const albumArtists = (dto.AlbumArtists ?? []).map((a) => a.Name);
      // And the lock: what the body says, so a body without it unlocks the item.
      const next: JellyfinDto = {
        ...current,
        ...dto,
        Artists: artists,
        ArtistItems: dto.ArtistItems ?? [],
        AlbumArtists: dto.AlbumArtists ?? [],
        AlbumArtist: albumArtists[0] ?? null,
        LockData: dto['LockData'] === true,
        LockedFields: (dto['LockedFields'] as string[] | undefined) ?? [],
      };
      if (!dto['ForcedSortName']) delete next['ForcedSortName'];
      items.set(id, next);
      return json(undefined, 204);
    }
    const download = /^\/Items\/([^/]+)\/RemoteImages\/Download$/.exec(path);
    if (method === 'POST' && download) {
      const album = items.get(decodeURIComponent(download[1]!));
      if (!album || !url.searchParams.get('ImageUrl')) return json(undefined, 400);
      album.ImageTags = { ...(album.ImageTags ?? {}), Primary: 'downloaded' };
      return json(undefined, 204);
    }
    const image = /^\/Items\/([^/]+)\/Images\/Primary$/.exec(path);
    if (method === 'DELETE' && image) {
      const album = items.get(decodeURIComponent(image[1]!));
      if (album?.ImageTags) delete album.ImageTags['Primary'];
      return json(undefined, 204);
    }
    if (method === 'GET' && path === '/Users') return json(structuredClone(users));
    const policy = /^\/Users\/([^/]+)\/Policy$/.exec(path);
    if (method === 'POST' && policy) {
      const user = users.find((u) => u.Id === decodeURIComponent(policy[1]!));
      if (!user) return json(undefined, 404);
      user.Policy = body as (typeof users)[number]['Policy'];
      return json(undefined, 204);
    }
    return json({ error: 'no stand-in route' }, 404);
  }) as unknown as typeof fetch;

  return {
    fetch: fetchImpl,
    items,
    users,
    writes,
    failNext,
    setDown(value: boolean) {
      down = value;
    },
    /** Edit an item behind the app's back (another tool, the admin in Jellyfin). */
    edit(id: string, patch: Partial<JellyfinDto>) {
      items.set(id, { ...items.get(id)!, ...patch });
    },
  };
}

/** A library with one of everything care looks for, the way HOW TO TRY seeds it. */
export function seededLibrary(): StandinSong[] {
  return [
    // The same recording twice: FLAC kept, the MP3 hidden.
    {
      id: 'dup-flac',
      title: 'Halo',
      artists: ['Beyoncé'],
      albumArtist: 'Beyoncé',
      album: 'I Am... Sasha Fierce',
      albumId: 'al-sasha',
      year: 2008,
      track: 1,
      seconds: 261,
      codec: 'flac',
      kbps: 1000,
      recordingId: 'rec-halo',
      path: '/music/Beyoncé/I Am... Sasha Fierce/01 - Halo.flac',
    },
    {
      id: 'dup-mp3',
      title: 'Halo',
      artists: ['Beyoncé'],
      albumArtist: 'Beyoncé',
      album: 'I Am... Sasha Fierce',
      albumId: 'al-sasha',
      year: 2008,
      track: 2,
      seconds: 262,
      codec: 'mp3',
      kbps: 192,
      path: '/music/Downloads/Beyoncé - Halo.mp3',
    },
    // Lemonade split in two by the album artist on one song.
    ...[1, 2, 3].map((n) => ({
      id: `lem-${n}`,
      title: `Lemonade ${n}`,
      artists: ['Beyoncé'],
      albumArtist: 'Beyoncé',
      album: 'Lemonade',
      albumId: 'al-lem',
      year: 2016,
      track: n,
      seconds: 200 + n * 10,
    })),
    {
      id: 'lem-4',
      title: 'Lemonade 4',
      artists: ['Beyoncé'],
      albumArtist: 'Beyonce feat. Jack White',
      album: 'Lemonade',
      albumId: 'al-lem2',
      year: 2016,
      track: 4,
      seconds: 290,
    },
    // No year anywhere on the album: MusicBrainz knows it.
    ...[1, 2].map((n) => ({
      id: `ny-${n}`,
      title: `Year ${n}`,
      artists: ['Adele'],
      albumArtist: 'Adele',
      album: '21',
      albumId: 'al-21',
      track: n,
      seconds: 180 + n * 7,
    })),
    // No track numbers, but the file names have them.
    ...[1, 2].map((n) => ({
      id: `nt-${n}`,
      title: `Numbered ${n}`,
      artists: ['Adele'],
      albumArtist: 'Adele',
      album: '25',
      albumId: 'al-25',
      year: 2015,
      seconds: 150 + n * 11,
      path: `/music/Adele/25/0${n} - Numbered ${n}.flac`,
    })),
    // Unknown artist; the file name says who.
    {
      id: 'unk',
      title: 'Hello',
      artists: ['Unknown Artist'],
      albumArtist: 'Unknown Artist',
      seconds: 295,
      path: '/music/Downloads/Adele - Hello.mp3',
    },
  ];
}
