import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildMatchIndex, matchTrack, summarizeImport } from '../src/playlist-import';
import {
  IMPORT_SOURCES,
  SourceFormatError,
  channelNames,
  cleanYoutube,
  decodeText,
  detectSource,
  guessMapping,
  inspectSource,
  nameFromFile,
  parseDuration,
  parsePlist,
  readSource,
  readTable,
} from '../src/playlist-sources';
import type { ImportSource } from '../src/playlist-sources';
import { track } from './fixtures';

const bytes = (name: string): Uint8Array =>
  readFileSync(new URL(`../../../apps/web/src/test-fixtures/imports/${name}`, import.meta.url));
const fixture = (name: string): string => decodeText(bytes(name));

/** The demo Jellyfin's songs, as the library cache holds them. */
const demo = [
  track('sneaky', { title: 'Sneaky Snitch', artistName: 'Kevin MacLeod', duration: 137.1 }),
  track('duck', { title: 'Fluffing a Duck', artistName: 'Kevin MacLeod', duration: 67.4 }),
  track('carefree', { title: 'Carefree', artistName: 'Kevin MacLeod', duration: 205.2 }),
  track('monkeys', {
    title: 'Monkeys Spinning Monkeys',
    artistName: 'Kevin MacLeod',
    duration: 125.3,
  }),
];

const titles = (source: ImportSource, text: string, options = {}) =>
  readSource(text, source, options).tracks.map((t) => [t.title, t.artists.join(' + ')]);

describe('decodeText', () => {
  const text = 'Name\tArtist\rCafé\tLúa\r';
  it('reads UTF-16 LE and BE by their byte-order marks', () => {
    const le = new Uint8Array([0xff, 0xfe, ...Buffer.from(text, 'utf16le')]);
    expect(decodeText(le)).toBe(text);
    const be = Buffer.from(text, 'utf16le').swap16();
    expect(decodeText(new Uint8Array([0xfe, 0xff, ...be]))).toBe(text);
  });

  it('reads UTF-16 without a byte-order mark from its zero bytes', () => {
    expect(decodeText(new Uint8Array(Buffer.from(text, 'utf16le')))).toBe(text);
    expect(decodeText(new Uint8Array(Buffer.from(text, 'utf16le').swap16()))).toBe(text);
  });

  it('drops a UTF-8 byte-order mark and reads Windows-1252 when the bytes are not UTF-8', () => {
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...Buffer.from(text)]))).toBe(text);
    expect(decodeText(new Uint8Array(Buffer.from(text)))).toBe(text);
    expect(decodeText(new Uint8Array([0x43, 0x61, 0x66, 0xe9]))).toBe('Café');
  });

  it("reads Apple Music's UTF-16 text export with CR line ends", () => {
    const raw = bytes('apple-music-playlist.txt');
    expect([raw[0], raw[1]]).toEqual([0xff, 0xfe]);
    const decoded = fixture('apple-music-playlist.txt');
    expect(decoded.startsWith('Name\tArtist\t')).toBe(true);
    expect(decoded).not.toContain('\n');
    expect(decoded).toContain('ઝરમર');
  });
});

describe('readTable', () => {
  it('splits on the tab, semicolon or comma the first line holds most of', () => {
    expect(readTable('a\tb,c\n1\t2,3')).toEqual([
      ['a', 'b,c'],
      ['1', '2,3'],
    ]);
    expect(readTable('a;b;"c;d"\n1;2;3')).toEqual([
      ['a', 'b', 'c;d'],
      ['1', '2', '3'],
    ]);
    expect(readTable('"a;b",c\r\n1,2\r\n')).toEqual([
      ['a;b', 'c'],
      ['1', '2'],
    ]);
  });
});

describe('detectSource', () => {
  const cases: [string, ImportSource][] = [
    ['apple-music-playlist.txt', 'appleText'],
    ['apple-music-library.xml', 'appleXml'],
    ['apple-music-playlist.xml', 'appleXml'],
    ['tunemymusic.csv', 'tuneMyMusic'],
    ['soundiiz.csv', 'soundiiz'],
    ['music-library-songs.csv', 'youtubeSongs'],
    ['road_trip-videos.csv', 'youtubePlaylist'],
    ['evening_walk.csv', 'youtubePlaylist'],
    ['youtube-titled-playlist.csv', 'youtubePlaylist'],
    ['own-columns.csv', 'generic'],
    ['title-artist.csv', 'generic'],
  ];
  it.each(cases)('names %s as %s', (name, source) => {
    expect(detectSource(fixture(name))).toBe(source);
  });

  it("names Exportify's CSV as Spotify", () => {
    const spotify = readFileSync(
      new URL('../../../apps/web/src/test-fixtures/exportify-sample.csv', import.meta.url),
      'utf8',
    );
    expect(detectSource(spotify)).toBe('spotify');
    expect(readSource(spotify, 'spotify').tracks).toHaveLength(25);
  });

  it('lists every source once', () => {
    expect(new Set(IMPORT_SOURCES).size).toBe(8);
  });
});

describe('Apple Music', () => {
  it('reads the text export: name, artist, album, length in seconds', () => {
    const result = readSource(fixture('apple-music-playlist.txt'), 'appleText');
    expect(result.tracks).toHaveLength(6);
    expect(result.tracks[0]).toEqual({
      index: 0,
      title: 'Sneaky Snitch',
      artists: ['Kevin MacLeod'],
      album: 'Royalty Free',
      durationMs: 137000,
    });
    expect(result.tracks.map((t) => t.title)).toContain('Café Mañana');
  });

  it('reads one playlist exported as XML, in its order, with its name', () => {
    const result = readSource(fixture('apple-music-playlist.xml'), 'appleXml');
    expect(result.name).toBe('Road Trip');
    expect(result.tracks.map((t) => t.title)).toEqual([
      'Fluffing a Duck',
      'Rhythm & Rain',
      'Carefree',
    ]);
    expect(result.tracks[0]?.durationMs).toBe(67400);
  });

  it('lists the playlists in Library.xml and reads the chosen one, or every song', () => {
    const text = fixture('apple-music-library.xml');
    expect(inspectSource(text, 'appleXml').playlists).toEqual([
      { name: 'Sunday Morning', count: 2 },
      { name: 'Rainy Day', count: 3 },
    ]);
    const rainy = readSource(text, 'appleXml', { playlist: 1 });
    expect(rainy.name).toBe('Rainy Day');
    expect(rainy.tracks.map((t) => t.title)).toEqual([
      'Rhythm & Rain',
      'Fluffing a Duck',
      'Sneaky Snitch',
    ]);
    // Every song, without the podcast episode.
    const all = readSource(text, 'appleXml');
    expect(all.name).toBeUndefined();
    expect(all.tracks).toHaveLength(4);
  });

  it('asks between every song and the one playlist of a whole library', () => {
    const one = fixture('apple-music-library.xml').replace(
      /<dict>\s*<key>Name<\/key><string>Rainy Day[\s\S]*?<\/array>\s*<\/dict>/,
      '',
    );
    const inspection = inspectSource(one, 'appleXml');
    expect(inspection.playlists).toEqual([{ name: 'Sunday Morning', count: 2 }]);
    expect(inspection.askPlaylist).toBe(true);
    expect(readSource(one, 'appleXml').tracks).toHaveLength(4);
    expect(readSource(one, 'appleXml', { playlist: 0 }).tracks).toHaveLength(2);
    // One playlist exported on its own is read without a question.
    expect(inspectSource(fixture('apple-music-playlist.xml'), 'appleXml').askPlaylist).toBe(false);
  });

  it('keeps a __proto__ key as a plain key', () => {
    const value = parsePlist(
      '<plist><dict><key>__proto__</key><dict><key>Tracks</key><dict/></dict></dict></plist>',
    ) as Record<string, unknown>;
    expect(Object.keys(value)).toEqual(['__proto__']);
    expect(value['Tracks']).toBeUndefined();
    expect(({} as Record<string, unknown>)['Tracks']).toBeUndefined();
  });

  it('reads a quote at the start of a tab-separated cell as text', () => {
    const text = 'Name\tArtist\tComments\rSong A\tA\t"best live take\rSong B\tB\t\r';
    expect(readSource(text, 'appleText').tracks.map((t) => t.title)).toEqual(['Song A', 'Song B']);
  });

  it('says a file is not an Apple plist', () => {
    expect(() => readSource('<?xml version="1.0"?><html></html>', 'appleXml')).toThrow(
      SourceFormatError,
    );
    expect(() => readSource('<plist><dict><key>Tracks</key>', 'appleXml')).toThrow(
      expect.objectContaining({ reason: 'xml' }),
    );
    expect(() => readSource('<plist><array></array></plist>', 'appleXml')).toThrow(
      expect.objectContaining({ reason: 'xml' }),
    );
  });

  it('parses plist values, entities and comments', () => {
    expect(
      parsePlist(
        '<?xml version="1.0"?><!-- c --><plist><dict><key>a</key><integer>3</integer>' +
          '<key>b</key><real>1.5</real><key>c</key><true/><key>d</key><false/>' +
          '<key>e</key><string>&#233;&#x1F3B5; &lt;&amp;&gt; &bogus;</string><key>f</key><array/>' +
          '<key>g</key><date>2026-12-01T10:00:00Z</date><key>h</key><string/><key>i</key><dict/>' +
          '</dict></plist>',
      ),
    ).toEqual({
      a: 3,
      b: 1.5,
      c: true,
      d: false,
      e: 'é🎵 <&> &bogus;',
      f: [],
      g: '2026-12-01T10:00:00Z',
      h: '',
      i: {},
    });
  });
});

describe('TuneMyMusic and Soundiiz', () => {
  it('reads TuneMyMusic with a byte-order mark and CRLF, every playlist or one', () => {
    const text = fixture('tunemymusic.csv');
    expect(text.charCodeAt(0)).not.toBe(0xfeff);
    expect(inspectSource(text, 'tuneMyMusic').playlists).toEqual([
      { name: 'Road Trip', count: 3 },
      { name: 'Focus', count: 2 },
    ]);
    expect(readSource(text, 'tuneMyMusic').tracks).toHaveLength(5);
    const focus = readSource(text, 'tuneMyMusic', { playlist: 1 });
    expect(focus.name).toBe('Focus');
    expect(focus.tracks.map((t) => t.title)).toEqual(['Monkeys Spinning Monkeys', 'Glass Harbour']);
    const road = readSource(text, 'tuneMyMusic', { playlist: 0 }).tracks;
    expect(road[0]?.isrc).toBe('ZZRNS2600001');
    expect(road[2]?.artists).toEqual(['The Imaginary Band, Guest Singer']);
  });

  it('reads Soundiiz', () => {
    const result = readSource(fixture('soundiiz.csv'), 'soundiiz');
    expect(result.tracks.map((t) => t.title)).toEqual([
      'Fluffing a Duck',
      'Carefree',
      'Glass Harbour',
    ]);
    expect(result.tracks[0]?.isrc).toBe('ZZRNS2600004');
    expect(inspectSource(fixture('soundiiz.csv'), 'soundiiz').playlists).toEqual([]);
  });

  it('names the playlist after the one the file holds', () => {
    const text =
      'Track name,Artist name,Album,Playlist name\nA,B,,Evening Walk\nC,D,,Evening Walk\n';
    expect(inspectSource(text, 'tuneMyMusic')).toMatchObject({ playlists: [], askPlaylist: false });
    expect(readSource(text, 'tuneMyMusic').name).toBe('Evening Walk');
  });
});

describe('YouTube Music (Takeout)', () => {
  const songs = fixture('music-library-songs.csv');

  it('reads the library songs file, joining artist columns and dropping video noise', () => {
    expect(titles('youtubeSongs', songs)).toEqual([
      ['Sneaky Snitch', 'Kevin MacLeod'],
      ['Carefree', 'Kevin MacLeod'],
      ['Monkeys Spinning Monkeys', 'Kevin MacLeod + The Incompetech Strings'],
      // A song's own " - " stays: these are titles, not "Artist - Title" video names.
      ['Paper Lanterns - Live at the Fixture Hall', 'The Imaginary Band'],
      ['Glass Harbour', 'Northwind Choir'],
    ]);
  });

  it('names the video ids of a playlist from the songs file, and counts the ones it cannot', () => {
    const text = fixture('road_trip-videos.csv');
    expect(() => readSource(text, 'youtubePlaylist')).toThrow(
      expect.objectContaining({ reason: 'videoIds' }),
    );
    const result = readSource(text, 'youtubePlaylist', { songs });
    expect(result.tracks.map((t) => [t.index, t.title])).toEqual([
      [0, 'Glass Harbour'],
      [1, 'Sneaky Snitch'],
      [2, 'Carefree'],
    ]);
    expect(result.unnamed).toBe(1);
  });

  it('reads the older playlist file with its details block and title', () => {
    const result = readSource(fixture('evening_walk.csv'), 'youtubePlaylist', { songs });
    expect(result.name).toBe('Evening Walk');
    expect(result.tracks.map((t) => t.title)).toEqual([
      'Monkeys Spinning Monkeys',
      'Sneaky Snitch',
    ]);
  });

  it('returns no songs, with the count, when the songs file names none of the videos', () => {
    const result = readSource(fixture('road_trip-videos.csv'), 'youtubePlaylist', {
      songs: 'Video ID,Song Title\nnothing,Here\n',
    });
    expect(result.tracks).toEqual([]);
    expect(result.unnamed).toBe(4);
  });

  it('reads a playlist with titles and channels on its own', () => {
    expect(titles('youtubePlaylist', fixture('youtube-titled-playlist.csv'))).toEqual([
      ['Sneaky Snitch', 'Kevin MacLeod'],
      ['Carefree', 'Kevin MacLeod'],
      ['Paper Lanterns (Live)', 'The Imaginary Band'],
      ['Glass Harbour', 'Northwind Choir'],
    ]);
  });

  it('cleans channels and titles', () => {
    expect(channelNames('Kevin MacLeod - Topic')).toEqual(['Kevin MacLeod']);
    expect(channelNames('TaylorSwiftVEVO')).toEqual(['Taylor Swift', 'TaylorSwift']);
    expect(channelNames('McFlyVEVO')).toEqual(['Mc Fly', 'McFly']);
    expect(channelNames('AdeleVEVO')).toEqual(['Adele']);
    expect(channelNames('Some Band VEVO')).toEqual(['Some Band']);
    expect(channelNames('VEVO')).toEqual(['VEVO']);
    expect(channelNames('  ')).toEqual([]);
    // A version after the dash keeps the title whole on the artist's channel.
    expect(cleanYoutube('Hello - Live at the BBC', ['AdeleVEVO'])).toEqual({
      title: 'Hello - Live at the BBC',
      artists: ['Adele'],
    });
    expect(cleanYoutube('Hello - Live at the BBC', ['Adele'])).toEqual({
      title: 'Hello - Live at the BBC',
      artists: ['Adele'],
    });
    // Unless the left side is the channel's own artist, or the channel is a label's.
    expect(cleanYoutube('Adele - Hello (Live)', ['AdeleVEVO'])).toEqual({
      title: 'Hello (Live)',
      artists: ['Adele'],
    });
    expect(cleanYoutube('Adele - Hello', ['XL Recordings']).artists).toEqual(['Adele']);
    expect(cleanYoutube('Song (Official Audio) [4K]', ['A'])).toEqual({
      title: 'Song',
      artists: ['A'],
    });
    expect(cleanYoutube('Song (feat. B) (Lyric Video)', ['A']).title).toBe('Song (feat. B)');
    expect(cleanYoutube('Song (Acoustic Session Visualizer)', ['A']).title).toBe('Song (Acoustic)');
    expect(cleanYoutube('Song // Official', ['A']).title).toBe('Song');
    expect(cleanYoutube('Song - Remastered', ['A - Topic'])).toEqual({
      title: 'Song - Remastered',
      artists: ['A'],
    });
    expect(cleanYoutube('Song - Remastered', ['A'], false).title).toBe('Song - Remastered');
  });

  it('runs in linear time on a hostile title', () => {
    const hostile = `${'( '.repeat(20_000)}x${' - '.repeat(20_000)}`;
    const started = performance.now();
    cleanYoutube(hostile, ['A']);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('generic CSV and the column step', () => {
  it('guesses the columns from usual names', () => {
    expect(guessMapping(['Title', 'Artist', 'Album', 'Duration'])).toEqual({
      title: 0,
      artist: 1,
      album: 2,
      duration: 3,
    });
    expect(guessMapping(['Tune', 'Who', 'Disc', 'Mins'])).toEqual({
      title: -1,
      artist: -1,
      album: -1,
      duration: -1,
    });
  });

  it('reads a title, artist, album, duration CSV by itself', () => {
    const result = readSource(fixture('title-artist.csv'), 'generic');
    expect(result.tracks[0]).toMatchObject({
      title: 'Monkeys Spinning Monkeys',
      durationMs: 125000,
    });
  });

  it('asks for columns it cannot guess, then reads the ones named', () => {
    const text = fixture('own-columns.csv');
    const inspection = inspectSource(text, 'generic');
    expect(inspection.header).toEqual(['Tune', 'Who', 'Disc', 'Mins']);
    expect(inspection.sample).toHaveLength(3);
    expect(() => readSource(text, 'generic')).toThrow(
      expect.objectContaining({ reason: 'columns' }),
    );
    const result = readSource(text, 'generic', {
      mapping: { title: 0, artist: 1, album: 2, duration: 3 },
    });
    expect(result.tracks.map((t) => [t.title, t.durationMs])).toEqual([
      ['Sneaky Snitch', 137000],
      ['Carefree', 205000],
      ['Lighthouse Waltz', 242000],
    ]);
    // A wrong pick reads, and the matcher finds nothing.
    const swapped = readSource(text, 'generic', {
      mapping: { title: 1, artist: 0, album: -1, duration: -1 },
    });
    expect(swapped.tracks[0]).toEqual({
      index: 0,
      title: 'Kevin MacLeod',
      artists: ['Sneaky Snitch'],
      album: '',
    });
  });

  it('counts rows without a title and says when nothing is left', () => {
    const result = readSource('title,artist\n,A\nSong,B; C\n', 'generic');
    expect(result.skipped).toBe(1);
    expect(result.tracks[0]?.artists).toEqual(['B', 'C']);
    expect(() => readSource('title,artist\n,A\n', 'generic')).toThrow(
      expect.objectContaining({ reason: 'empty' }),
    );
    expect(() => readSource('', 'generic')).toThrow(expect.objectContaining({ reason: 'empty' }));
    expect(() => readSource('Name,Size\nfoo,1\n', 'spotify')).toThrow(
      expect.objectContaining({ reason: 'columns' }),
    );
  });

  it('reads lengths as m:ss, h:mm:ss, seconds or milliseconds', () => {
    expect(parseDuration('3:45')).toBe(225000);
    expect(parseDuration('1:02:03')).toBe(3723000);
    expect(parseDuration('225')).toBe(225000);
    expect(parseDuration('225,5')).toBe(225500);
    expect(parseDuration('225000')).toBe(225000);
    expect(parseDuration('')).toBeUndefined();
    expect(parseDuration('0:00')).toBeUndefined();
    expect(parseDuration('soon')).toBeUndefined();
  });

  it('names a playlist from its file', () => {
    expect(nameFromFile('road_trip-videos.csv')).toBe('road trip');
    expect(nameFromFile('Sunday  Morning.txt')).toBe('Sunday Morning');
    expect(nameFromFile('Library.xml')).toBe('Library');
  });
});

describe('every format through the unchanged matcher', () => {
  const index = buildMatchIndex(demo);
  const match = (source: ImportSource, text: string, options = {}) =>
    summarizeImport(readSource(text, source, options).tracks.map((t) => matchTrack(t, index)));

  it.each([
    ['appleText', 'apple-music-playlist.txt', {}, { matched: 3, uncertain: 0, missing: 3 }],
    ['appleXml', 'apple-music-playlist.xml', {}, { matched: 2, uncertain: 0, missing: 1 }],
    ['tuneMyMusic', 'tunemymusic.csv', {}, { matched: 3, uncertain: 0, missing: 2 }],
    ['soundiiz', 'soundiiz.csv', {}, { matched: 2, uncertain: 0, missing: 1 }],
    ['youtubeSongs', 'music-library-songs.csv', {}, { matched: 3, uncertain: 0, missing: 2 }],
    [
      'youtubePlaylist',
      'youtube-titled-playlist.csv',
      {},
      { matched: 2, uncertain: 0, missing: 2 },
    ],
    ['generic', 'title-artist.csv', {}, { matched: 1, uncertain: 0, missing: 1 }],
  ] as const)('%s (%s)', (source, name, options, summary) => {
    expect(match(source, fixture(name), options)).toEqual(summary);
  });
});
