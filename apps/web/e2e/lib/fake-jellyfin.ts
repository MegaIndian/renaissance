import type { Page, Route } from '@playwright/test';

/**
 * A small Jellyfin stand-in served through Playwright's request routing, so the signed-in screens
 * (Library, album, artist, playlist, queue, Now playing) can be audited in CI, where the demo server
 * is out of reach. Two artists, two albums, five songs, one playlist and a few seconds of
 * silence as the audio. Only the fields the app's schemas read are sent.
 */
export const FAKE_SERVER = 'https://music.test';

/** The user and token the e2e hub accepts (`apps/hub/scripts/e2e-hub.mjs`), so Discover and Requests load. */
const user = { Id: 'u-e2e', Name: 'Sahil' };
const artists = [
  { Id: 'ar1', Name: 'Kevin MacLeod', Type: 'MusicArtist' },
  { Id: 'ar2', Name: 'Lee Rosevere', Type: 'MusicArtist' },
];
const albums = [
  {
    Id: 'al1',
    Name: 'Monkeys and Other Things',
    Type: 'MusicAlbum',
    ProductionYear: 2014,
    AlbumArtist: 'Kevin MacLeod',
    AlbumArtists: [artists[0]!],
    ArtistItems: [artists[0]!],
    Genres: ['Comedy'],
    ChildCount: 3,
    DateCreated: '2026-01-02T00:00:00Z',
  },
  {
    Id: 'al2',
    Name: 'Music for Podcasts',
    Type: 'MusicAlbum',
    ProductionYear: 2016,
    AlbumArtist: 'Lee Rosevere',
    AlbumArtists: [artists[1]!],
    ArtistItems: [artists[1]!],
    Genres: ['Ambient'],
    ChildCount: 2,
    DateCreated: '2026-01-03T00:00:00Z',
  },
];
const song = (id: string, name: string, album: (typeof albums)[number], index: number) => ({
  Id: id,
  Name: name,
  Type: 'Audio',
  Container: 'wav',
  RunTimeTicks: 30 * 10_000_000,
  IndexNumber: index,
  ParentIndexNumber: 1,
  AlbumId: album.Id,
  Album: album.Name,
  AlbumArtist: album.AlbumArtist,
  AlbumArtists: album.AlbumArtists,
  Artists: [album.AlbumArtist],
  ArtistItems: album.ArtistItems,
  Genres: album.Genres,
  ProductionYear: album.ProductionYear,
  DateCreated: album.DateCreated,
  DateLastSaved: album.DateCreated,
  UserData: { IsFavorite: index === 1, PlayCount: index, Played: true },
  MediaStreams: [{ Type: 'Audio', Codec: 'pcm_u8', BitRate: 64_000, SampleRate: 8000 }],
});
const songs = [
  song('t1', 'Monkeys Spinning Monkeys', albums[0]!, 1),
  song('t2', 'Fluffing a Duck', albums[0]!, 2),
  song('t3', 'Sneaky Snitch', albums[0]!, 3),
  song('t4', 'Thinking It Over', albums[1]!, 1),
  song('t5', 'Under Suspicion', albums[1]!, 2),
];
const playlists = [
  { Id: 'pl1', Name: 'Kitchen', Type: 'Playlist', ChildCount: 2, DateCreated: '2026-02-01Z' },
];

/** A few seconds of 8 kHz mono 8-bit silence: enough for the player to start and show the song. */
function silentWav(seconds = 30): Buffer {
  const rate = 8000;
  const data = rate * seconds;
  const buffer = Buffer.alloc(44 + data, 128);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + data, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate, 28);
  buffer.writeUInt16LE(1, 32);
  buffer.writeUInt16LE(8, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(data, 40);
  return buffer;
}

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
};

function json(route: Route, body: unknown): Promise<void> {
  return route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: cors,
    body: JSON.stringify(body),
  });
}

function page<T>(items: T[], params: URLSearchParams) {
  const start = Number(params.get('StartIndex') ?? 0);
  const limit = Number(params.get('Limit') ?? items.length);
  return { Items: items.slice(start, start + limit), TotalRecordCount: items.length };
}

interface Item {
  Id: string;
  Name: string;
  Type: string;
  AlbumId?: string;
  ArtistItems?: { Id: string }[];
  UserData?: { IsFavorite: boolean };
}

function itemsFor(params: URLSearchParams): Item[] {
  const all: Item[] = [...songs, ...albums, ...playlists, ...artists];
  const ids = params.get('Ids')?.split(',');
  const types = params.get('IncludeItemTypes')?.split(',');
  let found = ids
    ? all.filter((item) => ids.includes(item.Id))
    : all.filter((item) => !types || types.includes(item.Type));
  const parent = params.get('ParentId');
  if (parent) found = songs.filter((s) => s.AlbumId === parent);
  const artist = params.get('ArtistIds') ?? params.get('AlbumArtistIds');
  if (artist) found = found.filter((item) => (item.ArtistItems ?? []).some((a) => a.Id === artist));
  if (params.get('Filters') === 'IsFavorite')
    found = found.filter((item) => item.UserData?.IsFavorite);
  const term = params.get('searchTerm')?.toLowerCase();
  if (term) found = found.filter((item) => item.Name.toLowerCase().includes(term));
  return found;
}

/** Route every request to the fake server; unknown paths answer an empty page. */
export async function serveFakeJellyfin(page_: Page): Promise<void> {
  const wav = silentWav();
  await page_.routeWebSocket(/music\.test\/socket/, () => undefined);
  // Deezer's art and previews from the e2e hub are decoration: answer them with nothing.
  await page_.route('https://cdn.e2e/**', (route) => route.fulfill({ status: 404 }));
  await page_.route(`${FAKE_SERVER}/**`, async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS')
      return route.fulfill({ status: 204, headers: cors, body: '' });
    const url = new URL(request.url());
    const path = url.pathname;
    const params = url.searchParams;
    if (path === '/System/Info/Public')
      return json(route, { Version: '10.10.7', ServerName: 'Fake', Id: 'fake' });
    if (path === '/Users/AuthenticateByName')
      return json(route, { User: user, AccessToken: 'e2e-token' });
    if (path === '/Users/Me') return json(route, user);
    if (path === '/QuickConnect/Enabled') return json(route, false);
    if (path.startsWith('/Sessions'))
      return route.fulfill({ status: 204, headers: cors, body: '' });
    if (path.endsWith('/Images/Primary'))
      return route.fulfill({ status: 404, headers: cors, body: '' });
    if (/^\/Audio\/[^/]+\/(universal|stream)/.test(path)) {
      // Byte ranges, as a real server answers them, so the player can seek.
      const range = /bytes=(\d+)-(\d*)/.exec(request.headers()['range'] ?? '');
      if (!range)
        return route.fulfill({
          status: 200,
          contentType: 'audio/wav',
          headers: { ...cors, 'accept-ranges': 'bytes' },
          body: wav,
        });
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
      return route.fulfill({
        status: 206,
        contentType: 'audio/wav',
        headers: {
          ...cors,
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${wav.length}`,
        },
        body: wav.subarray(start, end + 1),
      });
    }
    if (path === '/Artists' || path === '/Artists/AlbumArtists')
      return json(route, page(params.get('Ids') ? itemsFor(params) : artists, params));
    if (/^\/Artists\/[^/]+\/Similar$/.test(path) || /\/InstantMix$/.test(path))
      return json(route, page(songs, params));
    if (path === '/MusicGenres')
      return json(
        route,
        page(
          [
            { Id: 'g1', Name: 'Ambient' },
            { Id: 'g2', Name: 'Comedy' },
          ],
          params,
        ),
      );
    if (path === '/Years')
      return json(
        route,
        page(
          [
            { Id: 'y1', Name: '2014' },
            { Id: 'y2', Name: '2016' },
          ],
          params,
        ),
      );
    if (/^\/Users\/[^/]+\/Items\/Latest$/.test(path))
      return json(route, params.get('IncludeItemTypes') === 'Audio' ? songs.slice(0, 3) : albums);
    const one = /^\/Users\/[^/]+\/Items\/([^/]+)$/.exec(path);
    if (one) {
      const id = decodeURIComponent(one[1]!);
      const found = [...songs, ...albums, ...playlists, ...artists].find((i) => i.Id === id);
      return found ? json(route, found) : route.fulfill({ status: 404, headers: cors, body: '' });
    }
    const listItems = /^\/Playlists\/([^/]+)\/Items$/.exec(path);
    if (listItems && request.method() === 'GET')
      return json(
        route,
        page(
          songs.slice(0, 2).map((s, i) => ({ ...s, PlaylistItemId: `e${i}` })),
          params,
        ),
      );
    if (path === '/Items') return json(route, page(itemsFor(params), params));
    if (request.method() !== 'GET') return route.fulfill({ status: 204, headers: cors, body: '' });
    return json(route, { Items: [], TotalRecordCount: 0 });
  });
}

/** Sign in through the form against the fake server and wait for Home. */
export async function signInFake(p: Page, query = ''): Promise<void> {
  await serveFakeJellyfin(p);
  await p.goto(`/sign-in?lang=en${query ? `&${query}` : ''}`);
  await p.getByRole('textbox', { name: 'Server address' }).fill(FAKE_SERVER);
  await p.getByRole('textbox', { name: 'User name' }).fill('mom');
  await p.getByLabel('Password').fill('pw');
  await p.getByRole('button', { name: 'Sign in' }).click();
  await p.waitForURL((u) => u.pathname === '/');
}
