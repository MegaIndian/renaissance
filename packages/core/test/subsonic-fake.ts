/**
 * A small stateful Subsonic/OpenSubsonic server, answering in Navidrome's shapes (recorded from
 * Navidrome 0.53 and trimmed). The adapter's unit tests call it through a fake `fetch`; the web
 * e2e serves it over HTTP (`apps/web/e2e/lib/subsonic-stub.ts`) when no Navidrome in Docker is
 * at hand. Self-contained (Node built-ins only) so Node can run it with its own type stripping.
 */
import { createHash } from 'node:crypto';

export interface FakeSubsonicOptions {
  user?: string;
  password?: string;
  /** An OpenSubsonic API key for `user`; with it, `apiKeyAuthentication` is advertised. */
  apiKey?: string;
  /** Off: answers like plain Subsonic (Gonic before OpenSubsonic), no extensions. */
  openSubsonic?: boolean;
  /** Off: token auth answers 41, as LMS or an LDAP user does. */
  tokenAuth?: boolean;
  /** Off: `search3` with an empty query finds nothing, as some servers do. */
  searchAll?: boolean;
  /** On: `star`/`unstar` take `id` for songs only, as the Subsonic spec reads (albums by `albumId`). */
  strictStar?: boolean;
  /** Extensions to advertise; default Navidrome's. */
  extensions?: string[];
}

export interface FakeAnswer {
  status: number;
  contentType: string;
  body: string | Uint8Array;
}

type Song = Record<string, unknown> & { id: string; albumId: string; title: string };
type AlbumRec = Record<string, unknown> & { id: string; name: string; artistId: string };
type PlaylistRec = { id: string; name: string; songs: string[]; created: string; owner: string };

const md5 = (text: string) => createHash('md5').update(text).digest('hex');

/** A one-second 440 Hz tone as a WAV: made here, so it is free to use anywhere. */
export function toneWav(seconds = 1, hz = 440): Uint8Array {
  const rate = 8000;
  const samples = Math.floor(rate * seconds);
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);
  const text = (offset: number, value: string) =>
    [...value].forEach((ch, i) => view.setUint8(offset + i, ch.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) {
    view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 8000), true);
  }
  return new Uint8Array(buffer);
}

/** A 1×1 PNG for cover art. */
const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  ),
  (c) => c.charCodeAt(0),
);

function seed() {
  const artists = [
    { id: 'ar-1', name: 'Kevin MacLeod', coverArt: 'ar-1', albumCount: 1 },
    { id: 'ar-2', name: 'Chad Crouch', coverArt: 'ar-2', albumCount: 1 },
  ];
  const albums: AlbumRec[] = [
    {
      id: 'al-1',
      name: 'Royalty Free',
      artist: 'Kevin MacLeod',
      artistId: 'ar-1',
      artists: [{ id: 'ar-1', name: 'Kevin MacLeod' }],
      coverArt: 'al-1',
      songCount: 2,
      duration: 300,
      playCount: 4,
      created: '2026-11-18T03:08:05.676979600Z',
      year: 2010,
      genre: 'Classical',
      genres: [{ name: 'Classical' }],
      played: '2026-12-01T10:00:00Z',
    },
    {
      id: 'al-2',
      name: 'Field Notes',
      artist: 'Chad Crouch',
      artistId: 'ar-2',
      artists: [{ id: 'ar-2', name: 'Chad Crouch' }],
      coverArt: 'al-2',
      songCount: 2,
      duration: 260,
      playCount: 0,
      created: '2026-12-02T09:00:00.000000000Z',
      year: 2018,
      genre: 'Ambient',
      genres: [{ name: 'Ambient' }],
    },
  ];
  const song = (
    id: string,
    album: AlbumRec,
    title: string,
    track: number,
    extra: Record<string, unknown> = {},
  ): Song => ({
    id,
    parent: album.id,
    isDir: false,
    title,
    album: album.name,
    albumId: album.id,
    artist: album['artist'],
    artistId: album.artistId,
    artists: album['artists'],
    displayAlbumArtist: album['artist'],
    track,
    discNumber: 1,
    year: album['year'],
    genre: album['genre'],
    genres: album['genres'],
    coverArt: album.id,
    size: 16044,
    contentType: 'audio/wav',
    suffix: 'wav',
    duration: 150,
    bitRate: 128,
    samplingRate: 8000,
    path: `${album['artist']}/${album.name}/${track} - ${title}.wav`,
    playCount: 0,
    created: album['created'],
    type: 'music',
    mediaType: 'song',
    ...extra,
  });
  const a1 = albums[0] as AlbumRec;
  const a2 = albums[1] as AlbumRec;
  const songs: Song[] = [
    song('tr-1', a1, 'Gymnopedie No 1', 1, {
      playCount: 3,
      played: '2026-12-01T10:00:00Z',
      starred: '2026-11-20T08:00:00Z',
    }),
    song('tr-2', a1, 'Impact Moderato', 2, { playCount: 1, played: '2026-11-30T10:00:00Z' }),
    song('tr-3', a2, 'Wing Dance', 1, { suffix: 'flac', contentType: 'audio/flac', bitRate: 900 }),
    song('tr-4', a2, 'Algorithms', 2),
  ];
  return { artists, albums, songs };
}

export function createFakeSubsonic(options: FakeSubsonicOptions = {}) {
  const user = options.user ?? 'demo';
  const password = options.password ?? 'sesame';
  const openSubsonic = options.openSubsonic ?? true;
  const extensions = openSubsonic
    ? (options.extensions ?? [
        'transcodeOffset',
        'formPost',
        'songLyrics',
        ...(options.apiKey ? ['apiKeyAuthentication'] : []),
      ])
    : [];
  const data = seed();
  const starred = new Map<string, string>([['tr-1', '2026-11-20T08:00:00Z']]);
  const playlists: PlaylistRec[] = [
    {
      id: 'pl-1',
      name: 'Morning',
      songs: ['tr-1', 'tr-3'],
      created: '2026-11-25T07:00:00Z',
      owner: user,
    },
  ];
  let nextPlaylist = 2;
  const scrobbles: { id: string; submission: boolean }[] = [];
  const requests: URL[] = [];

  const head = () => ({
    status: 'ok',
    version: '1.16.1',
    ...(openSubsonic
      ? { type: 'navidrome', serverVersion: '0.53.3 (13af8ed4)', openSubsonic }
      : {}),
  });
  const json = (status: number, body: Record<string, unknown>): FakeAnswer => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify({ 'subsonic-response': body }),
  });
  const ok = (extra: Record<string, unknown> = {}) => json(200, { ...head(), ...extra });
  const fail = (code: number, message: string) =>
    json(200, { ...head(), status: 'failed', error: { code, message } });

  const withStar = <T extends { id: string }>(item: T) => {
    const when = starred.get(item.id);
    const { starred: _drop, ...rest } = item as T & { starred?: unknown };
    return when ? { ...rest, starred: when } : rest;
  };
  const songById = (id: string) => data.songs.find((s) => s.id === id);
  const albumWithSongs = (album: AlbumRec) => ({
    ...withStar(album),
    song: data.songs.filter((s) => s.albumId === album.id).map(withStar),
  });
  const playlistOut = (p: PlaylistRec, entries: boolean) => ({
    id: p.id,
    name: p.name,
    songCount: p.songs.length,
    duration: p.songs.length * 150,
    public: false,
    owner: p.owner,
    created: p.created,
    changed: p.created,
    coverArt: `pl-${p.id}`,
    ...(entries
      ? {
          entry: p.songs
            .map((id) => songById(id))
            .filter((s) => !!s)
            .map((s) => withStar(s as Song)),
        }
      : {}),
  });

  function authenticate(params: URLSearchParams): FakeAnswer | null {
    const key = params.get('apiKey');
    const u = params.get('u');
    if (key !== null) {
      if (!options.apiKey) return fail(42, 'Authentication mechanism not supported');
      if (u !== null) return fail(43, 'Multiple conflicting authentication mechanisms provided');
      return key === options.apiKey ? null : fail(44, 'Invalid API key');
    }
    if (u === null) return fail(10, 'Required parameter is missing: u');
    const t = params.get('t');
    const s = params.get('s');
    const p = params.get('p');
    if (t !== null && s !== null) {
      if (options.tokenAuth === false) return fail(41, 'Token authentication not supported');
      return u === user && t === md5(password + s) ? null : fail(40, 'Wrong username or password');
    }
    if (p !== null) {
      const plain = p.startsWith('enc:') ? Buffer.from(p.slice(4), 'hex').toString('utf8') : p;
      return u === user && plain === password ? null : fail(40, 'Wrong username or password');
    }
    return fail(10, 'Required parameter is missing: t');
  }

  function handle(url: URL, body?: string): FakeAnswer {
    requests.push(url);
    const params = new URLSearchParams(url.search);
    if (body) for (const [k, v] of new URLSearchParams(body)) params.append(k, v);
    const endpoint = url.pathname.replace(/^.*\/rest\//, '').replace(/\.view$/, '');
    if (endpoint === 'getOpenSubsonicExtensions') {
      return ok({ openSubsonicExtensions: extensions.map((name) => ({ name, versions: [1] })) });
    }
    const refused = authenticate(params);
    if (refused) return refused;
    const id = params.get('id') ?? '';
    const num = (name: string, fallback: number) => Number(params.get(name) ?? fallback);
    switch (endpoint) {
      case 'ping':
        return ok();
      case 'tokenInfo':
        return ok({ tokenInfo: { username: user } });
      case 'getScanStatus':
        return ok({ scanStatus: { scanning: false, count: data.songs.length, folderCount: 2 } });
      case 'getArtists':
        return ok({
          artists: {
            ignoredArticles: 'The',
            index: [
              {
                name: 'C',
                artist: data.artists.filter((a) => a.name.startsWith('C')).map(withStar),
              },
              {
                name: 'K',
                artist: data.artists.filter((a) => a.name.startsWith('K')).map(withStar),
              },
            ],
          },
        });
      case 'getArtist': {
        const artist = data.artists.find((a) => a.id === id);
        if (!artist) return fail(70, 'Artist not found');
        return ok({
          artist: {
            ...withStar(artist),
            album: data.albums.filter((a) => a.artistId === id).map(withStar),
          },
        });
      }
      case 'getArtistInfo2':
        return ok({
          artistInfo2: {
            biography: id === 'ar-1' ? 'Composer of free music. ' : '',
            similarArtist: data.artists.filter((a) => a.id !== id),
          },
        });
      case 'getAlbum': {
        const album = data.albums.find((a) => a.id === id);
        return album ? ok({ album: albumWithSongs(album) }) : fail(70, 'Album not found');
      }
      case 'getSong': {
        const song = songById(id);
        return song ? ok({ song: withStar(song) }) : fail(70, 'Song not found');
      }
      case 'getAlbumList2': {
        const type = params.get('type');
        let list = [...data.albums];
        if (type === 'alphabeticalByName') list.sort((a, b) => a.name.localeCompare(b.name));
        else if (type === 'newest')
          list.sort((a, b) => String(b['created']).localeCompare(String(a['created'])));
        else if (type === 'recent') list = list.filter((a) => a['played']);
        else if (type === 'frequent') list = list.filter((a) => Number(a['playCount']) > 0);
        else if (type === 'starred') list = list.filter((a) => starred.has(a.id));
        else if (type === 'byGenre') list = list.filter((a) => a['genre'] === params.get('genre'));
        else if (type === 'byYear') {
          const from = num('fromYear', 0);
          const to = num('toYear', 9999);
          list = list.filter((a) => {
            const y = Number(a['year']);
            return y >= Math.min(from, to) && y <= Math.max(from, to);
          });
          list.sort((a, b) =>
            from > to
              ? Number(b['year']) - Number(a['year'])
              : Number(a['year']) - Number(b['year']),
          );
        } else if (type !== 'random') return fail(10, 'Required parameter is missing: type');
        const offset = num('offset', 0);
        const size = Math.min(num('size', 10), 500);
        return ok({ albumList2: { album: list.slice(offset, offset + size).map(withStar) } });
      }
      case 'search3': {
        const query = (params.get('query') ?? '').replace(/"/g, '').toLowerCase();
        const all = query === '';
        if (all && options.searchAll === false) return ok({ searchResult3: {} });
        const match = (text: unknown) => all || String(text).toLowerCase().includes(query);
        const page = <T>(list: T[], count: string, offset: string) =>
          list.slice(num(offset, 0), num(offset, 0) + num(count, 20));
        return ok({
          searchResult3: {
            artist: page(
              data.artists.filter((a) => match(a.name)),
              'artistCount',
              'artistOffset',
            ).map(withStar),
            album: page(
              data.albums.filter((a) => match(a.name)),
              'albumCount',
              'albumOffset',
            ).map(withStar),
            song: page(
              data.songs.filter((s) => match(s.title)),
              'songCount',
              'songOffset',
            ).map(withStar),
          },
        });
      }
      case 'getStarred2':
        return ok({
          starred2: {
            artist: data.artists.filter((a) => starred.has(a.id)).map(withStar),
            album: data.albums.filter((a) => starred.has(a.id)).map(withStar),
            song: data.songs.filter((s) => starred.has(s.id)).map(withStar),
          },
        });
      case 'star':
      case 'unstar': {
        const known = (each: string, list: { id: string }[]) => list.some((x) => x.id === each);
        if (options.strictStar) {
          const ok =
            params.getAll('id').every((each) => known(each, data.songs)) &&
            params.getAll('albumId').every((each) => known(each, data.albums)) &&
            params.getAll('artistId').every((each) => known(each, data.artists));
          if (!ok) return fail(70, 'Not found');
        }
        const ids = [
          ...params.getAll('id'),
          ...params.getAll('albumId'),
          ...params.getAll('artistId'),
        ];
        for (const each of ids) {
          if (endpoint === 'star') starred.set(each, new Date().toISOString());
          else starred.delete(each);
        }
        return ok();
      }
      case 'getGenres':
        return ok({
          genres: {
            genre: [
              { value: 'Classical', songCount: 2, albumCount: 1 },
              { value: 'Ambient', songCount: 2, albumCount: 1 },
            ],
          },
        });
      case 'getSongsByGenre': {
        const list = data.songs.filter((s) => s['genre'] === params.get('genre'));
        const offset = num('offset', 0);
        return ok({
          songsByGenre: { song: list.slice(offset, offset + num('count', 10)).map(withStar) },
        });
      }
      case 'getRandomSongs':
        return ok({ randomSongs: { song: data.songs.slice(0, num('size', 10)).map(withStar) } });
      case 'getSimilarSongs':
        return ok({
          similarSongs: { song: data.songs.filter((s) => s.id !== id).slice(0, num('count', 50)) },
        });
      case 'getPlaylists':
        return ok({ playlists: { playlist: playlists.map((p) => playlistOut(p, false)) } });
      case 'getPlaylist': {
        const p = playlists.find((x) => x.id === id);
        return p ? ok({ playlist: playlistOut(p, true) }) : fail(70, 'Playlist not found');
      }
      case 'createPlaylist': {
        const existing = params.get('playlistId');
        const songs = params.getAll('songId');
        if (existing) {
          const p = playlists.find((x) => x.id === existing);
          if (!p) return fail(70, 'Playlist not found');
          p.songs = songs;
          return ok({ playlist: playlistOut(p, true) });
        }
        const name = params.get('name');
        if (!name) return fail(10, 'Required parameter is missing: name');
        const p: PlaylistRec = {
          id: `pl-${nextPlaylist++}`,
          name,
          songs,
          created: new Date().toISOString(),
          owner: user,
        };
        playlists.push(p);
        return ok({ playlist: playlistOut(p, true) });
      }
      case 'updatePlaylist': {
        const p = playlists.find((x) => x.id === params.get('playlistId'));
        if (!p) return fail(70, 'Playlist not found');
        const name = params.get('name');
        if (name) p.name = name;
        const remove = new Set(params.getAll('songIndexToRemove').map(Number));
        p.songs = p.songs.filter((_, i) => !remove.has(i));
        p.songs.push(...params.getAll('songIdToAdd'));
        return ok();
      }
      case 'deletePlaylist': {
        const index = playlists.findIndex((x) => x.id === id);
        if (index < 0) return fail(70, 'Playlist not found');
        playlists.splice(index, 1);
        return ok();
      }
      case 'scrobble': {
        const submission = params.get('submission') !== 'false';
        scrobbles.push({ id, submission });
        const song = songById(id);
        if (song && submission) {
          song['playCount'] = Number(song['playCount'] ?? 0) + 1;
          song['played'] = new Date().toISOString();
        }
        return ok();
      }
      case 'getLyricsBySongId':
        return ok({
          lyricsList: {
            structuredLyrics:
              id === 'tr-1'
                ? [
                    {
                      displayArtist: 'Kevin MacLeod',
                      displayTitle: 'Gymnopedie No 1',
                      lang: 'xxx',
                      synced: true,
                      offset: 100,
                      line: [
                        { start: 0, value: 'First line' },
                        { start: 2000, value: 'Second line' },
                      ],
                    },
                  ]
                : [],
          },
        });
      case 'getLyrics':
        return ok({
          lyrics: {
            artist: params.get('artist'),
            title: params.get('title'),
            value: params.get('title') === 'Impact Moderato' ? 'One\nTwo' : '',
          },
        });
      case 'getCoverArt':
        return { status: 200, contentType: 'image/png', body: PNG };
      case 'stream':
      case 'download':
        return songById(id)
          ? { status: 200, contentType: 'audio/wav', body: toneWav(20) }
          : fail(70, 'Song not found');
      default:
        return fail(0, `Unknown endpoint ${endpoint}`);
    }
  }

  /** A `fetch` that answers from this server, for the adapter's tests. */
  const fetchFake: typeof fetch = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const answer = handle(url, body);
    return new Response(answer.body as ConstructorParameters<typeof Response>[0], {
      status: answer.status,
      headers: { 'Content-Type': answer.contentType },
    });
  };

  return { handle, fetch: fetchFake, state: { data, starred, playlists, scrobbles, requests } };
}
