#!/usr/bin/env node
/**
 * A stand-in Jellyfin for trying library care (F83) without touching a real library. It answers the
 * calls the hub's care job makes (items, the item update, remote cover download, cover removal,
 * users and their policies) and `GET /Users/Me` for the hub's sign-in check, from memory, seeded
 * with duplicates, a split album and bad tags. Every write changes memory only and is printed. As in
 * Jellyfin, the lock fields come back only when `Fields` has `Settings`, and an update without them
 * unlocks the item and clears its forced sort name. Sorry is locked, with a forced sort name.
 *
 *   node docker/demo/care-standin.mjs            # http://127.0.0.1:8791, API key "standin"
 *   node docker/demo/care-standin.mjs 8800       # another port
 *
 * Point the hub at it: JELLYFIN_URL=http://127.0.0.1:8791 JELLYFIN_API_KEY=standin. Any other token
 * the hub sees is a user: "member" is a member, anything else an admin, so the web app signed in to
 * any Jellyfin reaches /care through this hub as an admin.
 */
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export const STANDIN_KEY = 'standin';
export const DEFAULT_PORT = 8791;

/** The seeded library: one of everything library care looks for. */
export function seed() {
  const song = (id, over) => ({
    Id: id,
    Type: 'Audio',
    Artists: ['Adele'],
    ArtistItems: [{ Name: 'Adele', Id: 'artist-adele' }],
    AlbumArtist: 'Adele',
    AlbumArtists: [{ Name: 'Adele', Id: 'artist-adele' }],
    Tags: [],
    Genres: ['Pop'],
    LockData: false,
    LockedFields: [],
    ProviderIds: {},
    RunTimeTicks: 2_000_000_000,
    MediaSources: [
      {
        Container: 'flac',
        Bitrate: 900_000,
        MediaStreams: [{ Type: 'Audio', Codec: 'flac', BitRate: 900_000 }],
      },
    ],
    ...over,
  });
  const mp3 = (kbps) => [
    {
      Container: 'mp3',
      Bitrate: kbps * 1000,
      MediaStreams: [{ Type: 'Audio', Codec: 'mp3', BitRate: kbps * 1000 }],
    },
  ];
  const beyonce = {
    Artists: ['Beyoncé'],
    ArtistItems: [{ Name: 'Beyoncé', Id: 'artist-beyonce' }],
    AlbumArtist: 'Beyoncé',
    AlbumArtists: [{ Name: 'Beyoncé', Id: 'artist-beyonce' }],
  };
  const items = [
    // Halo twice: the FLAC is kept, the MP3 from Downloads is the extra copy.
    song('halo-flac', {
      ...beyonce,
      Name: 'Halo',
      Album: 'I Am... Sasha Fierce',
      AlbumId: 'album-sasha',
      ProductionYear: 2008,
      IndexNumber: 3,
      RunTimeTicks: 2_610_000_000,
      Path: '/music/Beyoncé/I Am... Sasha Fierce/03 - Halo.flac',
    }),
    song('halo-mp3', {
      ...beyonce,
      Name: 'Halo',
      Album: 'Downloads',
      AlbumId: 'album-downloads',
      ProductionYear: 2008,
      IndexNumber: 1,
      RunTimeTicks: 2_618_000_000,
      MediaSources: mp3(192),
      Path: '/music/Downloads/Beyoncé - Halo.mp3',
    }),
    // Lemonade split in two: one song's album artist is spelled with the feature.
    ...['Pray You Catch Me', 'Hold Up', "Don't Hurt Yourself"].map((title, i) =>
      song(`lemonade-${i + 1}`, {
        ...beyonce,
        Name: title,
        Album: 'Lemonade',
        AlbumId: 'album-lemonade',
        ProductionYear: 2016,
        IndexNumber: i + 1,
        RunTimeTicks: (200 + i * 20) * 10_000_000,
        Path: `/music/Beyoncé/Lemonade/0${i + 1} - ${title}.flac`,
      }),
    ),
    song('lemonade-4', {
      ...beyonce,
      Name: 'Sorry',
      Album: 'Lemonade',
      AlbumId: 'album-lemonade-2',
      AlbumArtist: 'Beyonce feat. Jack White',
      AlbumArtists: [{ Name: 'Beyonce feat. Jack White' }],
      ProductionYear: 2016,
      IndexNumber: 4,
      RunTimeTicks: 2_330_000_000,
      LockData: true,
      LockedFields: ['Name'],
      ForcedSortName: 'Lemonade 04',
      Path: '/music/Beyoncé/Lemonade/04 - Sorry.flac',
    }),
    // 21: no year on any song and no cover; MusicBrainz and Deezer know both.
    ...['Rolling in the Deep', 'Rumour Has It'].map((title, i) =>
      song(`twentyone-${i + 1}`, {
        Name: title,
        Album: '21',
        AlbumId: 'album-21',
        IndexNumber: i + 1,
        RunTimeTicks: (228 + i * 3) * 10_000_000,
        Path: `/music/Adele/21/0${i + 1} - ${title}.flac`,
      }),
    ),
    // 25: no track numbers, but the file names have them.
    ...['Hello', 'Send My Love (To Your New Lover)'].map((title, i) =>
      song(`twentyfive-${i + 1}`, {
        Name: title,
        Album: '25',
        AlbumId: 'album-25',
        ProductionYear: 2015,
        RunTimeTicks: (295 + i * 4) * 10_000_000,
        Path: `/music/Adele/25/0${i + 1} - ${title}.flac`,
      }),
    ),
    // No artist; the file name says who.
    song('unknown', {
      Name: 'Skyfall',
      Artists: ['Unknown Artist'],
      ArtistItems: [{ Name: 'Unknown Artist' }],
      AlbumArtist: 'Unknown Artist',
      AlbumArtists: [{ Name: 'Unknown Artist' }],
      Album: 'Singles',
      AlbumId: 'album-singles',
      ProductionYear: 2012,
      IndexNumber: 1,
      RunTimeTicks: 2_860_000_000,
      Path: '/music/Downloads/Adele - Skyfall.mp3',
      MediaSources: mp3(256),
    }),
    // Albums.
    ...[
      ['album-sasha', 'I Am... Sasha Fierce', 'Beyoncé', true],
      ['album-downloads', 'Downloads', 'Beyoncé', true],
      ['album-lemonade', 'Lemonade', 'Beyoncé', true],
      ['album-lemonade-2', 'Lemonade', 'Beyonce feat. Jack White', true],
      ['album-21', '21', 'Adele', false],
      ['album-25', '25', 'Adele', true],
      ['album-singles', 'Singles', 'Unknown Artist', true],
    ].map(([Id, Name, artist, cover]) => ({
      Id,
      Name,
      Type: 'MusicAlbum',
      AlbumArtist: artist,
      AlbumArtists: [{ Name: artist }],
      ImageTags: cover ? { Primary: `img-${Id}` } : {},
    })),
  ];
  const users = ['Sahil', 'Mom'].map((Name, i) => ({
    Id: `standin-user-${i}`,
    Name,
    Policy: {
      IsAdministrator: i === 0,
      BlockedTags: [],
      AuthenticationProviderId: 'Default',
      PasswordResetProviderId: 'Default',
    },
  }));
  return { items: new Map(items.map((i) => [i.Id, i])), users };
}

/** What Jellyfin returns only under `Fields=Settings`. */
const SETTINGS_FIELDS = ['LockData', 'LockedFields', 'ForcedSortName'];

/** An item as Jellyfin answers a read: the lock fields only when `Settings` was asked for. */
function asRead(item, fields) {
  const copy = structuredClone(item);
  if (!(fields ?? '').split(',').includes('Settings'))
    for (const key of SETTINGS_FIELDS) delete copy[key];
  return copy;
}

/** The request handler, over a seeded state; `log` hears every write. */
export function createCareStandin(log = () => undefined) {
  const state = seed();
  const tokenOf = (req) => {
    const auth = req.headers.authorization ?? '';
    const m = /Token="([^"]+)"/.exec(auth) ?? /^Bearer (.+)$/.exec(auth);
    return m?.[1] ?? req.headers['x-emby-token'];
  };
  const send = (res, status, body) => {
    res.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const readBody = (req) =>
    new Promise((resolve) => {
      let text = '';
      req.on('data', (c) => (text += c));
      req.on('end', () => resolve(text ? JSON.parse(text) : undefined));
    });

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://standin');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (method === 'GET' && path === '/System/Info/Public')
      return send(res, 200, { ServerName: 'Care stand-in', Version: '10.10.7', Id: 'standin' });
    const token = tokenOf(req);
    if (!token) return send(res, 401);
    if (method === 'GET' && path === '/Users/Me') {
      if (token === STANDIN_KEY) return send(res, 400);
      const admin = token !== 'member';
      return send(res, 200, {
        Id: admin ? 'standin-user-0' : 'standin-user-1',
        Name: admin ? 'Sahil' : 'Mom',
        Policy: { IsAdministrator: admin },
      });
    }
    // Everything else is the hub's API key.
    if (token !== STANDIN_KEY) return send(res, 401);
    if (method === 'GET' && path === '/Items') {
      const ids = url.searchParams.get('Ids');
      const all = ids
        ? ids
            .split(',')
            .map((id) => state.items.get(id))
            .filter(Boolean)
        : [...state.items.values()].filter(
            (i) => i.Type === url.searchParams.get('IncludeItemTypes'),
          );
      const start = Number(url.searchParams.get('StartIndex') ?? 0);
      const limit = Number(url.searchParams.get('Limit') ?? 1000);
      const fields = url.searchParams.get('Fields');
      return send(res, 200, {
        Items: all.slice(start, start + limit).map((i) => asRead(i, fields)),
        TotalRecordCount: all.length,
      });
    }
    let m = /^\/Items\/([^/]+)$/.exec(path);
    if (method === 'POST' && m) {
      const id = decodeURIComponent(m[1]);
      const current = state.items.get(id);
      if (!current) return send(res, 404);
      const dto = await readBody(req);
      // What Jellyfin's update keeps: artists from ArtistItems, album artists from AlbumArtists,
      // and the lock as the body says it, so a body without it unlocks the item.
      const next = {
        ...current,
        ...dto,
        Artists: (dto.ArtistItems ?? []).map((a) => a.Name),
        AlbumArtist: dto.AlbumArtists?.[0]?.Name ?? null,
        LockData: dto.LockData === true,
        LockedFields: dto.LockedFields ?? [],
      };
      if (!dto.ForcedSortName) delete next.ForcedSortName;
      state.items.set(id, next);
      log(`update ${id}`);
      return send(res, 204);
    }
    m = /^\/Items\/([^/]+)\/RemoteImages\/Download$/.exec(path);
    if (method === 'POST' && m) {
      const album = state.items.get(decodeURIComponent(m[1]));
      const image = url.searchParams.get('ImageUrl');
      if (!album || !image) return send(res, 400);
      album.ImageTags = { ...album.ImageTags, Primary: 'downloaded' };
      log(`cover ${album.Id} from ${image}`);
      return send(res, 204);
    }
    m = /^\/Items\/([^/]+)\/Images\/Primary$/.exec(path);
    if (method === 'DELETE' && m) {
      const album = state.items.get(decodeURIComponent(m[1]));
      if (album?.ImageTags) delete album.ImageTags.Primary;
      log(`cover removed ${decodeURIComponent(m[1])}`);
      return send(res, 204);
    }
    if (method === 'GET' && path === '/Users') return send(res, 200, state.users);
    m = /^\/Users\/([^/]+)\/Policy$/.exec(path);
    if (method === 'POST' && m) {
      const user = state.users.find((u) => u.Id === decodeURIComponent(m[1]));
      if (!user) return send(res, 404);
      user.Policy = await readBody(req);
      log(`policy ${user.Name}: blocked tags ${JSON.stringify(user.Policy.BlockedTags)}`);
      return send(res, 204);
    }
    return send(res, 404, { error: 'not in the stand-in' });
  }

  return { state, handle };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.argv[2] ?? DEFAULT_PORT);
  const { handle } = createCareStandin((line) => console.log(line));
  createServer((req, res) => void handle(req, res)).listen(port, '127.0.0.1', () => {
    console.log(`Care stand-in Jellyfin on http://127.0.0.1:${port} (API key "${STANDIN_KEY}")`);
  });
}
