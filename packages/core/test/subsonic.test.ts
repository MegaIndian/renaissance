import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { md5 } from '../src/adapters/md5';
import {
  SubsonicAdapter,
  SubsonicError,
  decodeAuth,
  encodeAuth,
  toAlbum,
  toStatus,
  toTrack,
} from '../src/adapters/subsonic';
import { MemoryLibraryStore, syncLibrary } from '../src/library-cache';
import type { Server } from '../src/models';
import { ServerError, UnreachableError } from '../src/server-adapter';
import { anySignal, detectServerKind } from '../src/server-detect';
import { createFakeSubsonic } from './subsonic-fake';
import type { FakeSubsonicOptions } from './subsonic-fake';

const server: Server = {
  id: 'nd',
  kind: 'subsonic',
  name: 'Navidrome',
  url: 'http://nd.local:4533/',
};

async function signedIn(options: FakeSubsonicOptions = {}) {
  const fake = createFakeSubsonic(options);
  const onUnauthorized = vi.fn();
  const adapter = new SubsonicAdapter(server, {
    fetch: fake.fetch,
    salt: () => 'c19b2d',
    onUnauthorized,
  });
  const session = await adapter.signIn({ userName: 'demo', password: 'sesame' });
  return { fake, adapter, session, onUnauthorized };
}

describe('md5 for Subsonic token auth', () => {
  it('matches RFC 1321 vectors and the Subsonic API example', () => {
    expect(md5('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(md5('The quick brown fox jumps over the lazy dog')).toBe(
      '9e107d9d372bb6826bd81d3542a419d6',
    );
    // http://www.subsonic.org/pages/api.jsp: password "sesame", salt "c19b2d".
    expect(md5('sesamec19b2d')).toBe('26719a1196d2a940705a59634eb18eab');
    expect(md5('x'.repeat(200))).toHaveLength(32);
    for (const text of ['ગુજરાતી', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64)]) {
      expect(md5(text)).toBe(createHash('md5').update(text).digest('hex'));
    }
  });
});

describe('SubsonicAdapter auth', () => {
  it('signs in with token and salt, keeps no password, and signs every request', async () => {
    const { fake, adapter, session } = await signedIn();
    expect(session).toMatchObject({ userId: 'demo', userName: 'demo' });
    expect(session.token).toBe('token:c19b2d:26719a1196d2a940705a59634eb18eab');
    expect(session.token).not.toContain('sesame');
    const ping = fake.state.requests.at(-1) as URL;
    expect(ping.pathname).toBe('/rest/ping.view');
    expect(Object.fromEntries(ping.searchParams)).toMatchObject({
      u: 'demo',
      t: '26719a1196d2a940705a59634eb18eab',
      s: 'c19b2d',
      v: '1.16.1',
      c: 'Renaissance',
      f: 'json',
    });
    expect(await adapter.me(session)).toEqual({ userId: 'demo', userName: 'demo' });
    await expect(adapter.signOut()).resolves.toBeUndefined();
  });

  it('a wrong password is a 401 that the sign-in screen explains, and no session watch fires', async () => {
    const fake = createFakeSubsonic();
    const onUnauthorized = vi.fn();
    const adapter = new SubsonicAdapter(server, { fetch: fake.fetch, onUnauthorized });
    const error = await adapter.signIn({ userName: 'demo', password: 'nope' }).catch((e) => e);
    expect(error).toBeInstanceOf(SubsonicError);
    expect(error).toBeInstanceOf(ServerError);
    expect(error).toMatchObject({ status: 401, code: 40 });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('a session refused later (password changed) calls onUnauthorized', async () => {
    const { adapter, session, onUnauthorized } = await signedIn();
    const stale = { ...session, token: encodeAuth({ kind: 'token', salt: 'aa', token: 'bad' }) };
    await expect(adapter.me(stale)).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it('uses the OpenSubsonic API key typed in the password field when the server offers it', async () => {
    const fake = createFakeSubsonic({ apiKey: 'key-123', tokenAuth: false });
    const adapter = new SubsonicAdapter(server, { fetch: fake.fetch });
    const session = await adapter.signIn({ userName: 'demo', password: 'key-123' });
    expect(decodeAuth(session.token)).toEqual({ kind: 'apiKey', key: 'key-123' });
    expect(adapter.authParams(session)).toEqual({ apiKey: 'key-123' });
    expect(await adapter.me(session)).toEqual({ userId: 'demo', userName: 'demo' });
    // A wrong key is the wrong-password sentence, not an unknown error.
    await expect(adapter.signIn({ userName: 'demo', password: 'nope' })).rejects.toMatchObject({
      status: 401,
    });
  });

  it('falls back to the hex password when token auth is refused and there are no API keys', async () => {
    const fake = createFakeSubsonic({ tokenAuth: false, openSubsonic: false });
    const adapter = new SubsonicAdapter(server, { fetch: fake.fetch });
    const session = await adapter.signIn({ userName: 'demo', password: 'sesame' });
    expect(decodeAuth(session.token)).toEqual({ kind: 'password', hex: '736573616d65' });
    expect(adapter.authParams(session)).toEqual({ u: 'demo', p: 'enc:736573616d65' });
  });

  it('round-trips every auth kind and refuses a Jellyfin token', () => {
    for (const auth of [
      { kind: 'token', salt: 's', token: 't' },
      { kind: 'apiKey', key: 'a:b' },
      { kind: 'password', hex: 'ff' },
    ] as const) {
      expect(decodeAuth(encodeAuth(auth))).toEqual(auth);
    }
    expect(() => decodeAuth('jellyfin-token')).toThrow();
  });

  it('only takes a subsonic server', () => {
    expect(() => new SubsonicAdapter({ ...server, kind: 'jellyfin' })).toThrow();
  });
});

describe('SubsonicAdapter errors', () => {
  it('maps Subsonic codes to the HTTP status screens explain', () => {
    expect([40, 41, 42, 44].map(toStatus)).toEqual([401, 401, 401, 401]);
    expect([50, 60].map(toStatus)).toEqual([403, 403]);
    expect(toStatus(70)).toBe(404);
    expect([10, 20, 30, 43].map(toStatus)).toEqual([400, 400, 400, 400]);
    expect(toStatus(0)).toBe(500);
  });

  it('a network failure is unreachable, a timeout says so, a non-Subsonic answer is a 502', async () => {
    const down = new SubsonicAdapter(server, {
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });
    await expect(down.signIn({ userName: 'a', password: 'b' })).rejects.toBeInstanceOf(
      UnreachableError,
    );
    await expect(down.ping()).rejects.toBeInstanceOf(UnreachableError);
    const slow = new SubsonicAdapter(server, {
      fetch: () => Promise.reject(Object.assign(new Error('t'), { name: 'TimeoutError' })),
    });
    await expect(slow.signIn({ userName: 'a', password: 'b' })).rejects.toMatchObject({
      reason: 'timeout',
    });
    const page = new SubsonicAdapter(server, {
      fetch: () => Promise.resolve(new Response('<html>', { status: 200 })),
    });
    await expect(page.signIn({ userName: 'a', password: 'b' })).rejects.toMatchObject({
      status: 502,
    });
    await expect(page.ping()).rejects.toMatchObject({ status: 502 });
    const proxy = new SubsonicAdapter(server, {
      fetch: () => Promise.resolve(new Response('{}', { status: 200 })),
    });
    await expect(proxy.signIn({ userName: 'a', password: 'b' })).rejects.toMatchObject({
      status: 502,
    });
    const gone = new SubsonicAdapter(server, {
      fetch: () => Promise.resolve(new Response('', { status: 503 })),
    });
    await expect(gone.signIn({ userName: 'a', password: 'b' })).rejects.toMatchObject({
      status: 503,
    });
  });

  it('a cancelled request is CancelledError, before and during the call', async () => {
    const { adapter, session } = await signedIn();
    const controller = new AbortController();
    controller.abort();
    await expect(
      adapter.library(session).albums({ signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'CancelledError' });
    const hanging = new SubsonicAdapter(server, {
      fetch: (_input, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('a'), { name: 'AbortError' })),
          ),
        ),
    });
    const second = new AbortController();
    const pending = hanging.library(session).albums({ signal: second.signal });
    second.abort();
    await expect(pending).rejects.toMatchObject({ name: 'CancelledError' });
  });
});

describe('SubsonicAdapter server info', () => {
  it('reads type, version and extensions without signing in', async () => {
    const fake = createFakeSubsonic({ apiKey: 'k' });
    const adapter = new SubsonicAdapter(server, { fetch: fake.fetch });
    expect(await adapter.serverInfo()).toEqual({
      type: 'navidrome',
      serverVersion: '0.53.3 (13af8ed4)',
      apiVersion: '1.16.1',
      openSubsonic: true,
      extensions: ['transcodeOffset', 'formPost', 'songLyrics', 'apiKeyAuthentication'],
    });
    expect(await adapter.ping()).toEqual({ version: '0.53.3 (13af8ed4)' });
    const plain = new SubsonicAdapter(server, {
      fetch: createFakeSubsonic({ openSubsonic: false }).fetch,
    });
    expect(await plain.ping()).toEqual({ version: '1.16.1' });
    expect((await plain.serverInfo()).extensions).toEqual([]);
  });
});

describe('SubsonicAdapter mapping (Navidrome-shaped records)', () => {
  it('maps a song: kbps to bps, suffix as codec, starred and played', () => {
    const fake = createFakeSubsonic();
    const song = fake.state.data.songs[0] as Parameters<typeof toTrack>[0];
    const track = toTrack({ ...song, starred: '2026-11-20T08:00:00Z' });
    expect(track).toMatchObject({
      id: 'tr-1',
      title: 'Gymnopedie No 1',
      albumId: 'al-1',
      albumTitle: 'Royalty Free',
      artistIds: ['ar-1'],
      artistName: 'Kevin MacLeod',
      duration: 150,
      trackNumber: 1,
      codec: 'wav',
      bitrate: 128_000,
      sampleRate: 8000,
      genres: ['Classical'],
      imageId: 'al-1',
      isFavorite: true,
      playCount: 3,
      lastPlayed: '2026-12-01T10:00:00.000Z',
    });
    // Navidrome's nanosecond dates become milliseconds.
    expect(track.dateAdded).toBe('2026-11-18T03:08:05.676Z');
    // Plain Subsonic: one artist id, a single genre string, no OpenSubsonic fields.
    expect(
      toTrack({ id: 'x', title: ' t ', artist: 'A', artistId: 'ar', genre: 'G', duration: null }),
    ).toMatchObject({
      title: 't',
      artistIds: ['ar'],
      genres: ['G'],
      duration: 0,
      isFavorite: false,
    });
    expect(toTrack({ id: 'y', created: 'not a date' }).dateAdded).toBeUndefined();
  });

  it('maps an album with title or name', () => {
    expect(toAlbum({ id: 'a', title: 'From title', artist: 'X' })).toMatchObject({
      title: 'From title',
      artistIds: [],
      artistName: 'X',
    });
  });
});

describe('SubsonicAdapter library', () => {
  it('lists artists, albums by every sort, songs, genres, and pages them', async () => {
    const { adapter, session } = await signedIn();
    const library = adapter.library(session);
    const artists = await library.artists({ start: 0, limit: 10 });
    expect(artists.items.map((a) => a.name)).toEqual(['Chad Crouch', 'Kevin MacLeod']);
    expect(artists.total).toBe(2);
    expect((await library.albumArtists({ start: 1, limit: 1 })).items).toHaveLength(1);
    expect((await library.artists({}, { order: 'desc' })).items[0]?.name).toBe('Kevin MacLeod');
    expect((await library.artists({}, { sort: 'random' })).items).toHaveLength(2);
    expect((await library.artists({}, { favorites: true })).items).toEqual([]);
    expect(await library.artist('ar-1')).toMatchObject({
      name: 'Kevin MacLeod',
      bio: 'Composer of free music.',
    });
    expect((await library.artist('ar-2')).bio).toBeUndefined();

    const byName = await library.albums({ start: 0, limit: 10 });
    expect(byName.items.map((a) => a.title)).toEqual(['Field Notes', 'Royalty Free']);
    expect(byName.total).toBe(2);
    const newest = await library.albums({ start: 0, limit: 1 }, { sort: 'dateAdded' });
    expect(newest.items.map((a) => a.id)).toEqual(['al-2']);
    // A full page leaves the total open so the pager asks again.
    expect(newest.total).toBe(2);
    expect((await library.albums({}, { sort: 'playCount' })).items.map((a) => a.id)).toEqual([
      'al-1',
    ]);
    expect((await library.albums({}, { sort: 'lastPlayed' })).items.map((a) => a.id)).toEqual([
      'al-1',
    ]);
    expect((await library.albums({}, { sort: 'year' })).items.map((a) => a.year)).toEqual([
      2018, 2010,
    ]);
    expect((await library.albums({}, { sort: 'year', order: 'asc' })).items[0]?.year).toBe(2010);
    expect((await library.albums({}, { genre: 'Ambient' })).items.map((a) => a.id)).toEqual([
      'al-2',
    ]);
    expect((await library.albums({}, { year: 2010 })).items.map((a) => a.id)).toEqual(['al-1']);
    expect((await library.albums({}, { artistId: 'ar-2' })).items.map((a) => a.id)).toEqual([
      'al-2',
    ]);
    expect((await library.albums({}, { favorites: true })).items).toEqual([]);
    expect(await library.album('al-1')).toMatchObject({ title: 'Royalty Free', trackCount: 2 });
    expect((await library.albumTracks('al-2')).map((t) => t.title)).toEqual([
      'Wing Dance',
      'Algorithms',
    ]);

    const songs = await library.tracks(
      { start: 0, limit: 3 },
      { sort: 'dateAdded', order: 'desc' },
    );
    expect(songs.items).toHaveLength(3);
    // Newest first within the page; the scan count is the total.
    expect(songs.items[0]?.albumId).toBe('al-2');
    expect(songs.total).toBe(4);
    expect((await library.tracks({ start: 3, limit: 3 })).items).toHaveLength(1);
    expect((await library.tracks({}, { albumId: 'al-1' })).items).toHaveLength(2);
    expect((await library.tracks({}, { favorites: true })).items.map((t) => t.id)).toEqual([
      'tr-1',
    ]);
    expect((await library.tracks({}, { artistId: 'ar-2' })).items.map((t) => t.id)).toEqual([
      'tr-3',
      'tr-4',
    ]);
    expect((await library.tracks({ limit: 5 }, { genre: 'Ambient' })).items).toHaveLength(2);
    expect((await library.tracks({ limit: 2 }, { sort: 'random' })).items).toHaveLength(2);
    expect(await library.track('tr-3')).toMatchObject({ codec: 'flac', bitrate: 900_000 });
    expect((await library.genres()).map((g) => g.name)).toEqual(['Ambient', 'Classical']);
    expect(await library.years()).toEqual([]);
  });

  it('walks albums for every song when an empty search finds nothing', async () => {
    const { adapter, session } = await signedIn({ searchAll: false });
    const library = adapter.library(session);
    const songs = await library.tracks({ start: 0, limit: 10 });
    expect(songs.items.map((t) => t.id).sort()).toEqual(['tr-1', 'tr-2', 'tr-3', 'tr-4']);
    expect((await library.tracks({ start: 2, limit: 10 })).items).toHaveLength(2);
    expect((await library.ids('track')).sort()).toEqual(['tr-1', 'tr-2', 'tr-3', 'tr-4']);
  });

  it('searches, lists home rows and favourites, and stands in for Instant Mix', async () => {
    const { adapter, session } = await signedIn();
    const library = adapter.library(session);
    const found = await library.search('morning');
    expect(found.playlists.map((p) => p.name)).toEqual(['Morning']);
    const wing = await library.search('wing', 5);
    expect(wing.tracks.map((t) => t.id)).toEqual(['tr-3']);
    expect((await library.latest(1)).albums.map((a) => a.id)).toEqual(['al-2']);
    expect((await library.recentlyPlayed(5)).map((t) => t.id)).toEqual(['tr-1', 'tr-2']);
    expect((await library.mostPlayed(5)).map((t) => t.id)).toEqual(['tr-1', 'tr-2']);
    expect((await library.favorites()).items.map((t) => t.id)).toEqual(['tr-1']);
    expect((await library.similarArtists('ar-1')).map((a) => a.id)).toEqual(['ar-2']);
    expect((await library.instantMix('tr-1', 2)).map((t) => t.id)).toEqual(['tr-2', 'tr-3']);
    expect((await library.userDataChangedSince('2026-01-01T00:00:00Z')).items).toHaveLength(1);
  });

  it('a server without similarity answers an empty mix and no similar artists', async () => {
    const fake = createFakeSubsonic();
    const failing: typeof fetch = (input, init) => {
      const url = new URL(String(input));
      if (/getSimilarSongs|getArtistInfo2/.test(url.pathname)) {
        return fake.fetch(url.toString().replace(/getSimilarSongs|getArtistInfo2/, 'nope'), init);
      }
      return fake.fetch(input, init);
    };
    const adapter = new SubsonicAdapter(server, { fetch: failing, salt: () => 's' });
    const session = await adapter.signIn({ userName: 'demo', password: 'sesame' });
    expect(await adapter.library(session).instantMix('tr-1')).toEqual([]);
    expect(await adapter.library(session).similarArtists('ar-1')).toEqual([]);
    expect((await adapter.library(session).artist('ar-1')).bio).toBeUndefined();
  });

  it('ids, byIds and musicByIds, skipping what the server no longer has', async () => {
    const { adapter, session } = await signedIn();
    const library = adapter.library(session);
    expect((await library.ids('track')).sort()).toEqual(['tr-1', 'tr-2', 'tr-3', 'tr-4']);
    expect(await library.ids('album')).toEqual(['al-2', 'al-1']);
    expect(await library.ids('artist')).toEqual(['ar-2', 'ar-1']);
    expect(await library.ids('playlist')).toEqual(['pl-1']);
    expect((await library.byIds('track', ['tr-2', 'gone'])).map((t) => t.id)).toEqual(['tr-2']);
    expect((await library.byIds('album', ['al-1'])).map((a) => a.id)).toEqual(['al-1']);
    const mixed = await library.musicByIds(['tr-4', 'al-2', 'nothing']);
    expect(mixed.tracks.map((t) => t.id)).toEqual(['tr-4']);
    expect(mixed.albums.map((a) => a.id)).toEqual(['al-2']);
  });

  it('a first sync fills the cache, and a delta heals a song added since', async () => {
    const { fake, adapter, session } = await signedIn();
    const store = new MemoryLibraryStore();
    const first = await syncLibrary(adapter.library(session), store, { pageSize: 2 });
    expect(first.counts).toMatchObject({ track: 4, album: 2, artist: 2, playlist: 1 });
    const album = fake.state.data.albums[0] as { id: string };
    fake.state.data.songs.push({
      ...(fake.state.data.songs[0] as (typeof fake.state.data.songs)[number]),
      id: 'tr-5',
      title: 'New one',
      albumId: album.id,
      created: '2020-01-01T00:00:00Z',
    });
    await syncLibrary(adapter.library(session), store, { pageSize: 2 });
    expect((await store.read('track')).map((t) => t.id).sort()).toEqual([
      'tr-1',
      'tr-2',
      'tr-3',
      'tr-4',
      'tr-5',
    ]);
  });
});

describe('SubsonicAdapter favourites, playlists, playback', () => {
  it('stars and unstars', async () => {
    const { fake, adapter, session } = await signedIn();
    await adapter.favorites.set(session, 'al-2', true);
    expect(fake.state.starred.has('al-2')).toBe(true);
    await adapter.favorites.set(session, 'tr-1', false);
    expect(fake.state.starred.has('tr-1')).toBe(false);
  });

  it('creates, renames, adds to, removes from, moves within and deletes a playlist', async () => {
    const { fake, adapter, session } = await signedIn();
    const made = await adapter.playlists.create(session, 'Road trip', ['tr-1', 'tr-2']);
    expect(made).toMatchObject({ name: 'Road trip', trackCount: 2 });
    // Navidrome takes the form body (formPost), so a long playlist fits.
    const create = fake.state.requests.find((u) => u.pathname.endsWith('createPlaylist.view'));
    expect(create?.search).toBe('');
    await adapter.playlists.rename(session, made.id, 'Road trip 2');
    await adapter.playlists.addTracks(session, made.id, ['tr-3', 'tr-4']);
    const library = adapter.library(session);
    let entries = await library.playlistTracks(made.id);
    expect(entries.map((e) => e.id)).toEqual(['tr-1', 'tr-2', 'tr-3', 'tr-4']);
    expect(entries[1]?.entryId).toBe('1:tr-2');
    const moved = await adapter.playlists.move(session, made.id, '3:tr-4', 0);
    expect(moved.ok).toBe(true);
    expect(moved.entries.map((e) => e.id)).toEqual(['tr-4', 'tr-1', 'tr-2', 'tr-3']);
    expect((await adapter.playlists.move(session, made.id, 'nope', 0)).ok).toBe(false);
    expect((await adapter.playlists.move(session, made.id, '0:tr-4', 0)).ok).toBe(true);
    await adapter.playlists.removeEntries(session, made.id, ['1:tr-1', '3:tr-3', 'junk']);
    entries = await library.playlistTracks(made.id);
    expect(entries.map((e) => e.id)).toEqual(['tr-4', 'tr-2']);
    await adapter.playlists.removeEntries(session, made.id, []);
    expect((await library.playlist(made.id)).name).toBe('Road trip 2');
    expect((await library.playlists({}, { sort: 'dateAdded' })).items[0]?.id).toBe(made.id);
    await adapter.playlists.remove(session, made.id);
    await expect(library.playlist(made.id)).rejects.toMatchObject({ status: 404 });
  });

  it('a plain Subsonic server gets playlist edits as query parameters', async () => {
    const { fake, adapter, session } = await signedIn({ openSubsonic: false });
    await adapter.playlists.create(session, 'Plain', ['tr-1']);
    const create = fake.state.requests.find((u) => u.pathname.endsWith('createPlaylist.view'));
    expect(create?.searchParams.getAll('songId')).toEqual(['tr-1']);
  });

  it('builds stream, download and cover URLs that carry the signature', async () => {
    const { adapter, session } = await signedIn();
    const track = toTrack({ id: 'tr-3', duration: 130, suffix: 'flac' });
    const direct = new URL(adapter.streamUrl(session, track, 'original', 'ps', true));
    expect(direct.pathname).toBe('/rest/stream.view');
    expect(Object.fromEntries(direct.searchParams)).toMatchObject({
      id: 'tr-3',
      format: 'raw',
      u: 'demo',
      s: 'c19b2d',
    });
    const capped = new URL(adapter.streamUrl(session, track, { maxBitrate: 192_000 }));
    expect(capped.searchParams.get('format')).toBe('mp3');
    expect(capped.searchParams.get('maxBitRate')).toBe('192');
    expect(capped.searchParams.get('estimateContentLength')).toBe('true');
    const transcoded = new URL(adapter.streamUrl(session, track, 'original'));
    expect(transcoded.searchParams.has('maxBitRate')).toBe(false);
    const download = new URL(adapter.downloadUrl(session, track));
    expect(download.pathname).toBe('/rest/download.view');
    const cover = new URL(adapter.imageUrl(session, 'al-1', 120));
    expect(cover.pathname).toBe('/rest/getCoverArt.view');
    expect(cover.searchParams.get('size')).toBe('120');
    expect(cover.searchParams.get('t')).toBe('26719a1196d2a940705a59634eb18eab');
    expect(new URL(adapter.imageUrl(session, 'al-1')).searchParams.get('size')).toBe('300');
  });

  it('now-playing on start, a scrobble once half the song played, nothing for a skip', async () => {
    const { fake, adapter, session } = await signedIn();
    adapter.streamUrl(session, toTrack({ id: 'tr-2', duration: 100 }), 'original');
    await adapter.reportPlayback(session, { trackId: 'tr-2', position: 0, state: 'started' });
    await adapter.reportPlayback(session, { trackId: 'tr-2', position: 20, state: 'progress' });
    await adapter.reportPlayback(session, { trackId: 'tr-2', position: 10, state: 'stopped' });
    await adapter.reportPlayback(session, { trackId: 'tr-2', position: 60, state: 'stopped' });
    // A song this adapter never streamed counts after 30 seconds.
    await adapter.reportPlayback(session, { trackId: 'tr-4', position: 31, state: 'stopped' });
    expect(fake.state.scrobbles).toEqual([
      { id: 'tr-2', submission: false },
      { id: 'tr-2', submission: true },
      { id: 'tr-4', submission: true },
    ]);
  });

  it('reads synced OpenSubsonic lyrics with the offset, classic lyrics, and none', async () => {
    const { adapter, session } = await signedIn();
    expect(await adapter.lyrics(session, 'tr-1')).toEqual({
      trackId: 'tr-1',
      synced: true,
      lines: [
        // A positive offset shows every line sooner.
        { text: 'First line', start: 0 },
        { text: 'Second line', start: 1900 },
      ],
    });
    expect(await adapter.lyrics(session, 'tr-2')).toBeNull();
    const plain = await signedIn({ openSubsonic: false });
    expect(await plain.adapter.lyrics(plain.session, 'tr-2')).toEqual({
      trackId: 'tr-2',
      synced: false,
      lines: [{ text: 'One' }, { text: 'Two' }],
    });
    expect(await plain.adapter.lyrics(plain.session, 'tr-3')).toBeNull();
    expect(await plain.adapter.lyrics(plain.session, 'missing')).toBeNull();
  });

  it('has no Quick Connect and no push channel', async () => {
    const { adapter, session } = await signedIn();
    expect(await adapter.quickConnect.enabled()).toBe(false);
    expect(await adapter.quickConnect.state('x')).toBe(false);
    await expect(adapter.quickConnect.initiate()).rejects.toMatchObject({ status: 404 });
    await expect(adapter.quickConnect.authenticate('x')).rejects.toMatchObject({ status: 404 });
    const stop = adapter.subscribe(session, { onLibraryChanged: vi.fn() });
    expect(stop()).toBeUndefined();
  });
});

describe('SubsonicAdapter edge cases from review', () => {
  it('an LDAP user on a server with API keys still signs in with the password', async () => {
    const fake = createFakeSubsonic({ apiKey: 'key-123', tokenAuth: false });
    const adapter = new SubsonicAdapter(server, { fetch: fake.fetch });
    const session = await adapter.signIn({ userName: 'demo', password: 'sesame' });
    expect(decodeAuth(session.token)).toEqual({ kind: 'password', hex: '736573616d65' });
  });

  it('stars an album by albumId on a server that keeps id for songs', async () => {
    const { fake, adapter, session } = await signedIn({ strictStar: true });
    await adapter.favorites.set(session, 'al-2', true);
    expect(fake.state.starred.has('al-2')).toBe(true);
    await adapter.favorites.set(session, 'ar-1', true);
    expect(fake.state.starred.has('ar-1')).toBe(true);
    await adapter.favorites.set(session, 'tr-2', true);
    expect(fake.state.starred.has('tr-2')).toBe(true);
    await expect(adapter.favorites.set(session, 'nothing', true)).rejects.toMatchObject({
      status: 404,
    });
  });

  it('writes a long playlist in chunks when the server takes no form body', async () => {
    const { fake, adapter, session } = await signedIn({ openSubsonic: false });
    fake.state.data.songs.push(
      ...Array.from({ length: 230 }, (_, i) => ({
        ...(fake.state.data.songs[3] as (typeof fake.state.data.songs)[number]),
        id: `tr-x${i}`,
      })),
    );
    const ids = fake.state.data.songs.map((s) => s.id);
    const made = await adapter.playlists.create(session, 'Long', ids);
    expect(made.trackCount).toBe(ids.length);
    for (const url of fake.state.requests) {
      expect(url.searchParams.getAll('songId').length).toBeLessThanOrEqual(100);
      expect(url.searchParams.getAll('songIdToAdd').length).toBeLessThanOrEqual(100);
    }
    const entries = await adapter.library(session).playlistTracks(made.id);
    const last = entries.at(-1);
    const moved = await adapter.playlists.move(session, made.id, last?.entryId ?? '', 0);
    expect(moved.ok).toBe(true);
    expect(moved.entries[0]?.id).toBe(last?.id);
    expect(moved.entries).toHaveLength(ids.length);
  });

  it('musicByIds tries an id as an album whatever error getSong gives', async () => {
    const fake = createFakeSubsonic();
    const odd: typeof fetch = (input, init) =>
      new URL(String(input)).pathname.endsWith('getSong.view') &&
      new URL(String(input)).searchParams.get('id')?.startsWith('al-')
        ? Promise.resolve(
            new Response(
              JSON.stringify({
                'subsonic-response': { status: 'failed', version: '1.16.1', error: { code: 0 } },
              }),
            ),
          )
        : fake.fetch(input, init);
    const adapter = new SubsonicAdapter(server, { fetch: odd, salt: () => 's' });
    const session = await adapter.signIn({ userName: 'demo', password: 'sesame' });
    const found = await adapter.library(session).musicByIds(['al-1', 'tr-1']);
    expect(found.albums.map((a) => a.id)).toEqual(['al-1']);
    expect(found.tracks.map((t) => t.id)).toEqual(['tr-1']);
  });

  it('a cancelled album walk is asked again, not kept', async () => {
    const { adapter, session } = await signedIn({ searchAll: false });
    const library = adapter.library(session);
    const controller = new AbortController();
    const first = library.tracks({ start: 0, limit: 10, signal: controller.signal });
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'CancelledError' });
    expect((await library.tracks({ start: 0, limit: 10 })).items).toHaveLength(4);
  });

  it('dates a scrobble by when the song started', async () => {
    const { fake, adapter, session } = await signedIn();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await adapter.reportPlayback(session, { trackId: 'tr-1', position: 0, state: 'started' });
    spy.mockReturnValue(1_400_000);
    await adapter.reportPlayback(session, { trackId: 'tr-1', position: 400, state: 'stopped' });
    const submitted = fake.state.requests.filter(
      (u) => u.pathname.endsWith('scrobble.view') && u.searchParams.get('submission') === 'true',
    );
    expect(submitted[0]?.searchParams.get('time')).toBe('1000000');
    spy.mockRestore();
  });

  it('anySignal links signals by hand where AbortSignal.any is missing', () => {
    const original = AbortSignal.any;
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
    try {
      const a = new AbortController();
      const b = new AbortController();
      const linked = anySignal(a.signal, b.signal);
      expect(linked?.aborted).toBe(false);
      b.abort();
      expect(linked?.aborted).toBe(true);
      const done = new AbortController();
      done.abort();
      expect(anySignal(done.signal, a.signal)?.aborted).toBe(true);
    } finally {
      Object.defineProperty(AbortSignal, 'any', { value: original, configurable: true });
    }
    expect(anySignal(undefined, undefined)).toBeUndefined();
  });
});

describe('detectServerKind', () => {
  const jellyfinInfo = () =>
    new Response(JSON.stringify({ Version: '10.10.7', Id: 'x' }), { status: 200 });

  it('finds Jellyfin, then Subsonic, and prefers Jellyfin when both answer', async () => {
    const subsonic = createFakeSubsonic();
    const onlySubsonic: typeof fetch = (input, init) =>
      String(input).includes('/rest/')
        ? subsonic.fetch(input, init)
        : Promise.resolve(new Response('Not found', { status: 404 }));
    expect(await detectServerKind('http://nd.local:4533/', { fetch: onlySubsonic })).toBe(
      'subsonic',
    );
    const onlyJellyfin: typeof fetch = (input) =>
      String(input).endsWith('/System/Info/Public')
        ? Promise.resolve(jellyfinInfo())
        : Promise.reject(new TypeError('no'));
    expect(await detectServerKind('http://jf.local', { fetch: onlyJellyfin })).toBe('jellyfin');
    const both: typeof fetch = (input, init) =>
      String(input).includes('/rest/')
        ? subsonic.fetch(input, init)
        : Promise.resolve(jellyfinInfo());
    expect(await detectServerKind('http://both.local', { fetch: both })).toBe('jellyfin');
  });

  it('throws unreachable when nothing answers, and a plain error for something else', async () => {
    await expect(
      detectServerKind('http://x.local', { fetch: () => Promise.reject(new TypeError('down')) }),
    ).rejects.toBeInstanceOf(UnreachableError);
    await expect(
      detectServerKind('http://x.local', {
        timeout: 5,
        fetch: (_input, init) =>
          new Promise((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          ),
      }),
    ).rejects.toMatchObject({ reason: 'timeout' });
    await expect(
      detectServerKind('http://x.local', {
        fetch: () => Promise.resolve(new Response('<html>', { status: 200 })),
        signal: new AbortController().signal,
        timeout: 1000,
      }),
    ).rejects.toThrow(/Neither/);
  });
});
