import { describe, expect, it } from 'vitest';

import {
  albumRow,
  albumTracks,
  artistAlbums,
  artistRow,
  carArtists,
  carPage,
  libraryRows,
  mixArtists,
  mixRows,
  pagedRows,
  parseCarRowId,
  playlistRow,
  recentlyPlayed,
  trackRow,
} from '../src/car';
import type { CarLabel } from '../src/car';
import { album, artist, playlist, track } from './fixtures';

/** Echoes the key and its options, so a test sees which words a row asked for. */
const label: CarLabel = (key, options) => (options ? `${key} ${JSON.stringify(options)}` : key);

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

describe('carPage', () => {
  it('shows a list that fits whole, with no paging rows', () => {
    expect(carPage(range(12), 0, 12)).toEqual({
      items: range(12),
      offset: 0,
      total: 12,
      previous: null,
      next: null,
    });
    expect(carPage([], 0, 12)).toMatchObject({ items: [], next: null, previous: null });
  });

  it('pages a longer list in fixed pages of max minus two', () => {
    const first = carPage(range(25), 0, 12);
    expect(first).toMatchObject({ offset: 0, previous: null, next: 10 });
    expect(first.items).toEqual(range(10));
    const second = carPage(range(25), 10, 12);
    expect(second).toMatchObject({ offset: 10, previous: 0, next: 20 });
    const last = carPage(range(25), 20, 12);
    expect(last).toMatchObject({ offset: 20, previous: 10, next: null });
    expect(last.items).toEqual([20, 21, 22, 23, 24]);
  });

  it('never shows more rows than the car allows, paging rows included', () => {
    for (const total of [13, 24, 100, 101]) {
      for (let offset = 0; offset < total; offset += 7) {
        const page = carPage(range(total), offset, 12);
        const rows =
          page.items.length + (page.previous !== null ? 1 : 0) + (page.next !== null ? 1 : 0);
        expect(rows).toBeLessThanOrEqual(12);
        expect(page.items.length).toBeGreaterThan(0);
      }
    }
  });

  it('snaps an offset between pages or past the end to a real page', () => {
    expect(carPage(range(25), 13, 12).offset).toBe(10);
    expect(carPage(range(25), 500, 12).offset).toBe(20);
    expect(carPage(range(25), -4, 12).offset).toBe(0);
    expect(carPage(range(20), 10, 12).offset).toBe(10);
    expect(carPage(range(20), 10, 12).next).toBeNull();
  });

  it('keeps at least one item between Previous and More on a tiny limit', () => {
    const page = carPage(range(5), 1, 0);
    expect(page.items).toEqual([1]);
    expect(page).toMatchObject({ previous: 0, next: 2 });
  });

  it('every item is on exactly one page, walking More from the start', () => {
    const seen: number[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page: ReturnType<typeof carPage<number>> = carPage(range(57), offset, 9);
      seen.push(...page.items);
      offset = page.next;
    }
    expect(seen).toEqual(range(57));
  });
});

describe('pagedRows', () => {
  it('adds Previous and More rows naming the range each opens', () => {
    const page = carPage(range(25), 10, 12);
    const rows = pagedRows(page, (n, i) => ({ id: `track:${i}`, text: String(n) }), label);
    expect(rows).toHaveLength(12);
    expect(rows[0]).toMatchObject({
      id: 'page:0',
      text: 'carplay.previous',
      detail: 'carplay.range {"from":1,"to":10,"total":25}',
    });
    expect(rows[1]).toMatchObject({ id: 'track:10', text: '10' });
    expect(rows[11]).toMatchObject({
      id: 'page:20',
      text: 'carplay.more',
      detail: 'carplay.range {"from":21,"to":25,"total":25}',
    });
  });

  it('a list that fits has only its own rows', () => {
    const rows = pagedRows(carPage(['a', 'b'], 0, 12), (s) => ({ id: s, text: s }), label);
    expect(rows.map((r) => r.id)).toEqual(['a', 'b']);
  });
});

describe('rows', () => {
  it('the library tab opens artists, albums and playlists', () => {
    const rows = libraryRows(label);
    expect(rows.map((r) => r.id)).toEqual(['artists', 'albums', 'playlists']);
    expect(rows.every((r) => r.disclosure)).toBe(true);
  });

  it('names a nameless item in the user’s words and uses an icon without art', () => {
    expect(artistRow(artist('x', { name: '' }), label)).toEqual({
      id: 'artist:x',
      text: 'library.unknownArtist',
      symbol: 'music.mic',
      disclosure: true,
    });
    expect(
      albumRow(album('al', { title: '', artistName: 'Kevin', year: 2010, imageId: 'img' }), label),
    ).toEqual({
      id: 'album:al',
      text: 'library.untitled',
      detail: 'Kevin · 2010',
      imageId: 'img',
      disclosure: true,
    });
    expect(albumRow(album('al', { artistName: '' }), label).detail).toBeUndefined();
    expect(playlistRow(playlist('p', { trackCount: 3 }), label)).toMatchObject({
      id: 'playlist:p',
      detail: 'carplay.songCount {"count":3}',
      symbol: 'music.note.list',
    });
  });

  it('marks the song playing now and keeps its place in the list', () => {
    const row = trackRow(track('t', { title: 'Song', artistName: 'Kevin' }), 4, label, 't');
    expect(row).toEqual({
      id: 'track:4:t',
      text: 'Song',
      detail: 'Kevin',
      symbol: 'music.note',
      playing: true,
    });
    expect(trackRow(track('t'), 0, label, 'other').playing).toBeUndefined();
  });
});

describe('parseCarRowId', () => {
  it('reads back every id a row can carry', () => {
    expect(parseCarRowId('artists')).toEqual({ kind: 'artists' });
    expect(parseCarRowId('shuffleAll')).toEqual({ kind: 'shuffleAll' });
    expect(parseCarRowId('album:abc:def')).toEqual({ kind: 'album', id: 'abc:def' });
    expect(parseCarRowId('mix:a1')).toEqual({ kind: 'mix', id: 'a1' });
    expect(parseCarRowId('track:3:t:x')).toEqual({ kind: 'track', index: 3, id: 't:x' });
    expect(parseCarRowId('page:20')).toEqual({ kind: 'page', offset: 20 });
  });

  it('rejects ids no row makes', () => {
    for (const id of [
      '',
      'album:',
      'track:3',
      'track:x:t',
      'track:-1:t',
      'track:1:',
      'page:1.5',
      'artists:1',
      'song:1',
    ]) {
      expect(parseCarRowId(id)).toBeNull();
    }
  });
});

describe('library lists', () => {
  const kevin = artist('a1', { name: 'Kevin MacLeod', ids: ['a1', 'a1b'] });
  const other = artist('a2', { name: 'Other' });

  it('uses album artists when the server has them, by name', () => {
    const list = carArtists({ artists: [other, kevin], albumArtists: [] });
    expect(list.map((a) => a.id)).toEqual(['a1', 'a2']);
    expect(carArtists({ artists: [kevin], albumArtists: [other] }).map((a) => a.id)).toEqual([
      'a2',
    ]);
  });

  it('an artist’s own albums come newest first, then albums they appear on', () => {
    const albums = [
      album('old', { artistIds: ['a1'], year: 2001 }),
      album('new', { artistIds: ['a1b'], year: 2020 }),
      album('guest', { artistIds: ['a2'], artistName: 'Other', title: 'Guest' }),
      album('none', { artistIds: ['a2'], artistName: 'Other' }),
    ];
    const tracks = [
      track('t', { albumId: 'guest', artistIds: ['a1'], artistName: 'Kevin MacLeod' }),
    ];
    expect(artistAlbums(kevin, albums, tracks).map((a) => a.id)).toEqual(['new', 'old', 'guest']);
  });

  it('an album’s songs in disc and track order', () => {
    const tracks = [
      track('b', { albumId: 'x', discNumber: 1, trackNumber: 2 }),
      track('c', { albumId: 'x', discNumber: 2, trackNumber: 1 }),
      track('a', { albumId: 'x', discNumber: 1, trackNumber: 1 }),
      track('z', { albumId: 'y' }),
    ];
    expect(albumTracks('x', tracks).map((t) => t.id)).toEqual(['a', 'b', 'c']);
  });

  it('recently played is newest first and leaves out songs never played', () => {
    const tracks = [
      track('a', { lastPlayed: '2026-12-01T00:00:00.000Z' }),
      track('b'),
      track('c', { lastPlayed: '2026-12-05T00:00:00.000Z' }),
    ];
    expect(recentlyPlayed(tracks, 5).map((t) => t.id)).toEqual(['c', 'a']);
    expect(recentlyPlayed(tracks, 1).map((t) => t.id)).toEqual(['c']);
  });
});

describe('mixes', () => {
  const kevin = artist('a1', { name: 'Kevin MacLeod' });
  const other = artist('a2', { name: 'Other' });
  const fav = artist('a3', { name: 'Fav', isFavorite: true });
  const snapshot = {
    artists: [kevin, other, fav],
    albumArtists: [artist('a1x', { name: 'kevin macleod' })],
    tracks: [
      track('t1', { artistIds: ['a2'], artistName: 'Other', playCount: 9 }),
      track('t2', {
        artistIds: ['a1'],
        artistName: 'Kevin MacLeod',
        lastPlayed: '2026-12-01T00:00:00.000Z',
      }),
      track('t3', { artistIds: ['a1'], artistName: 'Kevin MacLeod', playCount: 2 }),
    ],
  };

  it('seeds from the lately heard, then the most played, then favourites, each artist once', () => {
    expect(mixArtists(snapshot, 5).map((a) => a.id)).toEqual(['a1', 'a2', 'a3']);
    expect(mixArtists(snapshot, 1).map((a) => a.id)).toEqual(['a1']);
  });

  it('offers Shuffle all only with songs, then a mix per artist', () => {
    const rows = mixRows([kevin], label, true);
    expect(rows.map((r) => r.id)).toEqual(['shuffleAll', 'mix:a1']);
    expect(rows[1]?.text).toBe('carplay.mixFor {"name":"Kevin MacLeod"}');
    expect(mixRows([], label, false)).toEqual([]);
  });
});
