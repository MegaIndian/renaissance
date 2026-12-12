import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { jellyfinIsrcs } from '../src/adapters/jellyfin-isrc';
import {
  CsvFormatError,
  MATCH_RULES,
  MatchCancelledError,
  buildMatchIndex,
  matchPlaylist,
  matchTrack,
  missingTracks,
  normalizeIsrc,
  normalizeText,
  normalizeTitle,
  parseCsv,
  parseExportify,
  playlistNameFromFile,
  playlistTrackIds,
  resolveRow,
  similarity,
  splitArtists,
  summarizeImport,
} from '../src/playlist-import';
import type { CsvTrack, ImportRow } from '../src/playlist-import';
import { session, track } from './fixtures';

const fixture = readFileSync(
  new URL('../../../apps/web/src/test-fixtures/exportify-sample.csv', import.meta.url),
  'utf8',
);

/** The demo Jellyfin's four songs, as the library cache holds them. */
const demo = [
  track('sneaky', {
    title: 'Sneaky Snitch',
    artistName: 'Kevin MacLeod',
    albumTitle: 'Royalty Free',
    duration: 137.1,
  }),
  track('duck', {
    title: 'Fluffing a Duck',
    artistName: 'Kevin MacLeod',
    albumTitle: 'Royalty Free',
    duration: 67.4,
  }),
  track('carefree', {
    title: 'Carefree',
    artistName: 'Kevin MacLeod',
    albumTitle: 'Royalty Free',
    duration: 205.2,
  }),
  track('monkeys', {
    title: 'Monkeys Spinning Monkeys',
    artistName: 'Kevin MacLeod',
    albumTitle: 'Royalty Free',
    duration: 125.3,
  }),
];

function source(title: string, artists: string[], extra: Partial<CsvTrack> = {}): CsvTrack {
  return { index: 0, title, artists, album: '', ...extra };
}

const immediately = () => Promise.resolve();

describe('parseCsv', () => {
  it('reads quoted fields, doubled quotes, commas and line breaks inside quotes, any line end', () => {
    const text = '﻿a,b,c\r\n"x, y","say ""hi""","two\nlines"\n1,,3\r4,5,6\n\n';
    expect(parseCsv(text)).toEqual([
      ['a', 'b', 'c'],
      ['x, y', 'say "hi"', 'two\nlines'],
      ['1', '', '3'],
      ['4', '5', '6'],
    ]);
  });

  it('takes a quote inside an unquoted field as a character, not as the start of a quoted one', () => {
    expect(parseCsv('12" Version,Artist A\nNext,B\n')).toEqual([
      ['12" Version', 'Artist A'],
      ['Next', 'B'],
    ]);
    expect(parseCsv('"a"b,c')).toEqual([['ab', 'c']]);
  });

  it('keeps a last row without a line end, and an empty last field', () => {
    expect(parseCsv('a,b\n1,')).toEqual([
      ['a', 'b'],
      ['1', ''],
    ]);
  });
});

describe('parseExportify', () => {
  it('reads the 25-row sample: titles, several artists, escaped commas, quotes, durations, ISRCs', () => {
    const { tracks, skipped } = parseExportify(fixture);
    expect(tracks).toHaveLength(25);
    expect(skipped).toBe(0);
    expect(tracks[0]).toEqual({
      index: 0,
      title: 'Sneaky Snitch',
      artists: ['Kevin MacLeod'],
      album: 'Royalty Free',
      durationMs: 137000,
      isrc: 'ZZRNS2600001',
      uri: expect.stringMatching(/^spotify:track:[0-9A-Za-z]{22}$/),
    });
    const byTitle = new Map(tracks.map((t) => [t.title, t]));
    expect(byTitle.get('Despacito - Remix')?.artists).toEqual([
      'Luis Fonsi',
      'Daddy Yankee',
      'Justin Bieber',
    ]);
    expect(byTitle.get('EARFQUAKE')?.artists).toEqual(['Tyler, The Creator']);
    expect(byTitle.get('Kesariya (From "Brahmastra")')?.album).toBe('Kesariya (From "Brahmastra")');
    expect(byTitle.get('Hello, Goodbye - Remastered 2009')).toBeDefined();
    expect(byTitle.get('Bad Guy')?.album).toBe('WHEN WE ALL FALL ASLEEP, WHERE DO WE GO?');
    expect(tracks.map((t) => t.index)).toEqual([...Array(25).keys()]);
  });

  it('takes the older Exportify columns, skips rows without a title, ignores a bad duration', () => {
    const text = [
      'Spotify ID,Track Name,Artist Name,Album Name,Track Duration (ms)',
      'x1,One,A,Alb,abc',
      'x2,,B,,1000',
      'x3,Two,C,,2000',
    ].join('\n');
    const { tracks, skipped } = parseExportify(text);
    expect(skipped).toBe(1);
    expect(tracks).toEqual([
      { index: 0, title: 'One', artists: ['A'], album: 'Alb' },
      { index: 1, title: 'Two', artists: ['C'], album: '', durationMs: 2000 },
    ]);
  });

  it('says why a file cannot be read', () => {
    expect(() => parseExportify('')).toThrow(CsvFormatError);
    expect(() => parseExportify('Track Name,Artist Name(s)\n')).toThrow(
      expect.objectContaining({ reason: 'empty' }),
    );
    expect(() => parseExportify('Name,Size\nfoo.txt,10')).toThrow(
      expect.objectContaining({ reason: 'columns' }),
    );
  });
});

describe('normalisation', () => {
  it('strips versions, featured artists, case and accents', () => {
    expect(normalizeTitle('Carefree - Remastered 2011')).toBe('carefree');
    expect(normalizeTitle('Bohemian Rhapsody - 2011 Remaster')).toBe('bohemian rhapsody');
    expect(normalizeTitle('Levitating (feat. DaBaby)')).toBe('levitating');
    expect(normalizeTitle('Crazy in Love [ft. JAY-Z]')).toBe('crazy in love');
    expect(normalizeTitle('Halo (Remastered)')).toBe('halo');
    expect(normalizeTitle('Song feat. Someone')).toBe('song');
    expect(normalizeTitle('Señorita')).toBe('senorita');
    expect(normalizeTitle('Don’t Stop Me Now')).toBe('dont stop me now');
    expect(normalizeTitle('Rock & Roll')).toBe('rock and roll');
    // A bracket that is part of the name stays.
    expect(normalizeTitle('(I Can’t Get No) Satisfaction')).toBe('i cant get no satisfaction');
    // A remix is another recording: it keeps its name.
    expect(normalizeTitle('Despacito - Remix')).toBe('despacito remix');
  });

  it('keeps the words that name another recording: live, instrumental, acoustic, remix', () => {
    expect(normalizeTitle('Hello (Instrumental Version)')).toBe('hello instrumental version');
    expect(normalizeTitle('Hello - Acoustic Version')).toBe('hello acoustic version');
    expect(normalizeTitle('Song - Live at Wembley')).toBe('song live at wembley');
    expect(normalizeTitle('Song (Karaoke)')).toBe('song karaoke');
    expect(normalizeTitle('Song - Original Mix')).toBe('song');
    expect(normalizeTitle('Song (Single Version)')).toBe('song');
    expect(normalizeTitle('Song (Mono)')).toBe('song');
  });

  it('stays fast on hostile titles (long runs of spaces or brackets)', () => {
    const hostile = [
      `a${' '.repeat(50_000)}b`,
      '('.repeat(50_000),
      '(ft '.repeat(20_000),
      ` -${' '.repeat(50_000)}`,
    ];
    const started = performance.now();
    for (const title of hostile) {
      normalizeTitle(title);
      buildMatchIndex([track('h', { title, artistName: title })]);
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('folds Latin letters only; marks in Gujarati and Hindi are part of the word', () => {
    expect(normalizeText('Beyoncé Æon Øresund Straße')).toBe('beyonce aeon oresund strasse');
    expect(normalizeText('તારી આંખનો અફીણી')).toBe('તારી આંખનો અફીણી');
    expect(normalizeText('तुम ही हो')).toBe('तुम ही हो');
  });

  it('reads ISRCs in any common spelling and refuses anything else', () => {
    expect(normalizeIsrc('us-rc1-76-07839')).toBe('USRC17607839');
    expect(normalizeIsrc('GBAYE0601498')).toBe('GBAYE0601498');
    expect(normalizeIsrc('not an isrc')).toBeUndefined();
    expect(normalizeIsrc(undefined)).toBeUndefined();
  });

  it('splits artists on unescaped commas', () => {
    expect(splitArtists('Pritam, Arijit Singh,Amitabh Bhattacharya')).toEqual([
      'Pritam',
      'Arijit Singh',
      'Amitabh Bhattacharya',
    ]);
    expect(splitArtists('Tyler\\, The Creator, Kali Uchis')).toEqual([
      'Tyler, The Creator',
      'Kali Uchis',
    ]);
    expect(splitArtists('')).toEqual([]);
  });

  it('names the playlist after the file', () => {
    expect(playlistNameFromFile('road_trip_2026.csv')).toBe('road trip 2026');
    expect(playlistNameFromFile('Liked Songs.CSV')).toBe('Liked Songs');
  });

  it('measures title likeness from 0 to 1', () => {
    expect(similarity('night', 'night')).toBe(1);
    expect(similarity('', '')).toBe(0);
    expect(similarity('a', 'ab')).toBe(0);
    expect(similarity('night', 'nacht')).toBeCloseTo(0.25);
  });
});

describe('matching', () => {
  const index = buildMatchIndex(demo);

  it('matches the sample against the demo library: 3 matched, 1 uncertain, 21 missing', async () => {
    const rows = await matchPlaylist(parseExportify(fixture).tracks, index, { pause: immediately });
    expect(summarizeImport(rows)).toEqual({ matched: 3, uncertain: 1, missing: 21 });
    const matched = rows.filter((r) => r.status === 'matched');
    expect(matched.map((r) => [r.track.id, r.via])).toEqual([
      ['sneaky', 'exact'],
      ['carefree', 'exact'],
      ['monkeys', 'exact'],
    ]);
    const uncertain = rows.find((r) => r.status === 'uncertain');
    expect(uncertain?.source.title).toBe('Fluffing a Duck - Radio Edit');
    expect(uncertain?.status === 'uncertain' && uncertain.candidates).toEqual([
      { track: demo[1], confidence: expect.closeTo(0.93, 2) },
    ]);
  });

  it('matches by ISRC first, whatever the title says', () => {
    const isrcIndex = buildMatchIndex(demo, new Map([['duck', 'ZZ-RNS-26-00004']]));
    const row = matchTrack(
      source('Totally different name', ['Someone'], { isrc: 'ZZRNS2600004', durationMs: 1 }),
      isrcIndex,
    );
    expect(row).toMatchObject({
      status: 'matched',
      via: 'isrc',
      confidence: 1,
      track: { id: 'duck' },
    });
  });

  it('prefers the copy whose duration agrees when an ISRC names two songs', () => {
    const two = [
      track('live', { title: 'Song (Live)', artistName: 'A', duration: 300 }),
      track('studio', { title: 'Song', artistName: 'A', duration: 200 }),
    ];
    const isrcIndex = buildMatchIndex(
      two,
      new Map([
        ['live', 'USAAA0000001'],
        ['studio', 'USAAA0000001'],
      ]),
    );
    const row = matchTrack(
      source('Song', ['A'], { isrc: 'USAAA0000001', durationMs: 200_000 }),
      isrcIndex,
    );
    expect(row).toMatchObject({ status: 'matched', track: { id: 'studio' } });
  });

  it('allows 3 s of duration difference for an artist and title match, not more', () => {
    const at = (ms: number) =>
      matchTrack(source('Carefree', ['Kevin MacLeod'], { durationMs: ms }), index);
    expect(at(205_200 + 3000).status).toBe('matched');
    expect(at(205_200 - 3000).status).toBe('matched');
    expect(at(205_200 + 3500).status).toBe('uncertain');
    // Without a duration, artist and title decide.
    expect(at(Number.NaN).status).toBe('uncertain');
    expect(matchTrack(source('Carefree', ['Kevin MacLeod']), index).status).toBe('matched');
  });

  it('picks the copy with the nearest duration when the library has two', () => {
    const copies = buildMatchIndex([
      track('long', { title: 'Song', artistName: 'A', duration: 210 }),
      track('short', { title: 'Song', artistName: 'A', duration: 200 }),
    ]);
    expect(matchTrack(source('Song', ['A'], { durationMs: 201_000 }), copies)).toMatchObject({
      track: { id: 'short' },
    });
  });

  it('matches a near-identical title with the same artist automatically, as fuzzy', () => {
    const lib = buildMatchIndex([
      track('x', { title: 'Sweet Child O Mine', artistName: "Guns N' Roses", duration: 356 }),
    ]);
    const row = matchTrack(
      source("Sweet Child O' Mine (2018 Remastered Version)", ["Guns N' Roses"], {
        durationMs: 356_066,
      }),
      lib,
    );
    expect(row.status).toBe('matched');
    const typo = matchTrack(
      source('Sweet Child of Mine', ["Guns N' Roses"], { durationMs: 356_000 }),
      lib,
    );
    expect(typo).toMatchObject({ status: 'matched', via: 'fuzzy' });
    expect(typo.status === 'matched' && typo.confidence).toBeGreaterThanOrEqual(
      MATCH_RULES.autoConfidence,
    );
  });

  it('matches an artist credited in several ways (feat., semicolons, the whole cell)', () => {
    const lib = buildMatchIndex([
      track('crazy', { title: 'Crazy in Love', artistName: 'Beyoncé feat. JAY-Z', duration: 236 }),
      track('earf', { title: 'EARFQUAKE', artistName: 'Tyler, The Creator', duration: 190 }),
      track('tum', {
        title: 'Tum Hi Ho',
        artistName: 'Arijit Singh; Mithoon',
        artistCredits: [
          { id: 'ar', name: 'Arijit Singh' },
          { id: 'mi', name: 'Mithoon' },
        ],
        duration: 262,
      }),
    ]);
    expect(
      matchTrack(
        source('Crazy in Love (feat. Jay-Z)', ['Beyonce', 'JAY-Z'], { durationMs: 236_133 }),
        lib,
      ),
    ).toMatchObject({ status: 'matched', track: { id: 'crazy' } });
    // An older export split "Tyler, The Creator" in two; the whole cell still names the artist.
    expect(
      matchTrack(source('EARFQUAKE', ['Tyler', 'The Creator'], { durationMs: 190_067 }), lib),
    ).toMatchObject({ status: 'matched', track: { id: 'earf' } });
    expect(
      matchTrack(source('Tum Hi Ho', ['Mithoon', 'Arijit Singh'], { durationMs: 262_000 }), lib),
    ).toMatchObject({ status: 'matched', track: { id: 'tum' } });
  });

  it('puts the same title by another artist up for a check, with at most three candidates', () => {
    const lib = buildMatchIndex([
      track('c1', { title: 'Halo', artistName: 'Depeche Mode', duration: 270 }),
      track('c2', { title: 'Halo', artistName: 'Bon Iver', duration: 262 }),
      track('c3', { title: 'Halo', artistName: 'Starset', duration: 261 }),
      track('c4', { title: 'Halo', artistName: 'Ellie', duration: 100 }),
      track('c5', { title: 'Something Else', artistName: 'Beyoncé', duration: 261 }),
    ]);
    const row = matchTrack(source('Halo', ['Beyoncé'], { durationMs: 261_640 }), lib);
    expect(row.status).toBe('uncertain');
    if (row.status !== 'uncertain') return;
    expect(row.candidates).toHaveLength(3);
    expect(row.candidates.map((c) => c.track.id)).toEqual(['c2', 'c3', 'c1']);
    const confidences = row.candidates.map((c) => c.confidence);
    expect([...confidences].sort((a, b) => b - a)).toEqual(confidences);
    expect(Math.min(...confidences)).toBeGreaterThanOrEqual(MATCH_RULES.minConfidence);
  });

  it('never matches another recording or another part without a pick', () => {
    const lib = buildMatchIndex([
      track('inst', { title: 'Hello (Instrumental Version)', artistName: 'Adele', duration: 295 }),
      track('part2', { title: 'Interlude - Part II', artistName: 'Band', duration: 123 }),
      track('radio', { title: 'Song (Radio Mix)', artistName: 'Band', duration: 200 }),
      track('studio', { title: 'Song', artistName: 'Live Band', duration: 250 }),
    ]);
    const status = (title: string, artist: string, seconds: number) =>
      matchTrack(source(title, [artist], { durationMs: seconds * 1000 }), lib).status;
    expect(status('Hello', 'Adele', 295)).toBe('uncertain');
    expect(status('Interlude - Part I', 'Band', 121)).toBe('uncertain');
    expect(status('Song (Remix)', 'Band', 200)).toBe('uncertain');
    expect(status('Song - Live', 'Live Band', 250)).toBe('uncertain');
    expect(matchTrack(source('Hello', ['Adele']), lib).status).toBe('uncertain');
  });

  it('calls a song by the same artist with a different title missing, not uncertain', () => {
    expect(
      matchTrack(source('Hometown Glory', ['Kevin MacLeod'], { durationMs: 137_000 }), index)
        .status,
    ).toBe('missing');
    expect(matchTrack(source('Anything', []), buildMatchIndex([])).status).toBe('missing');
  });

  it('skips library songs without a title', () => {
    expect(buildMatchIndex([track('blank', { title: '  ' })]).entries).toHaveLength(0);
  });
});

describe('matchPlaylist in chunks', () => {
  it('reports progress per chunk, pauses between chunks, keeps CSV order', async () => {
    const tracks = Array.from({ length: 5 }, (_, i) => source(`Song ${i}`, ['A'], { index: i }));
    const progress: number[] = [];
    const pause = vi.fn(immediately);
    const rows = await matchPlaylist(tracks, buildMatchIndex([]), {
      chunkSize: 2,
      pause,
      onProgress: ({ done, total }) => progress.push(done / total),
    });
    expect(progress).toEqual([0, 0.4, 0.8, 1]);
    expect(pause).toHaveBeenCalledTimes(2);
    expect(rows.map((r) => r.source.index)).toEqual([0, 1, 2, 3, 4]);
  });

  it('stops when told to', async () => {
    const controller = new AbortController();
    const tracks = Array.from({ length: 10 }, (_, i) => source(`Song ${i}`, ['A'], { index: i }));
    const run = matchPlaylist(tracks, buildMatchIndex([]), {
      chunkSize: 3,
      signal: controller.signal,
      pause: () => {
        controller.abort();
        return Promise.resolve();
      },
    });
    await expect(run).rejects.toBeInstanceOf(MatchCancelledError);
  });

  it('gives the thread back with a timer when no pause is given', async () => {
    vi.useFakeTimers();
    try {
      const run = matchPlaylist(
        [source('a', ['A']), source('b', ['A'], { index: 1 })],
        buildMatchIndex([]),
        {
          chunkSize: 1,
        },
      );
      await vi.runAllTimersAsync();
      await expect(run).resolves.toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('matches 5,000 rows against 20,000 songs in chunks, quickly enough for a page', async () => {
    const artists = Array.from({ length: 400 }, (_, i) => `Artist ${i}`);
    const words = [
      'love',
      'night',
      'fire',
      'dream',
      'rain',
      'heart',
      'city',
      'gold',
      'blue',
      'road',
    ];
    const library = Array.from({ length: 20_000 }, (_, i) =>
      track(`t${i}`, {
        title: `${words[i % 10]} ${words[(i * 7) % 10]} number ${i}`,
        artistName: artists[i % 400] ?? '',
        duration: 120 + (i % 200),
      }),
    );
    const index = buildMatchIndex(library);
    const csv = Array.from({ length: 5000 }, (_, i) => {
      const n = i * 4;
      return source(
        `${words[n % 10]} ${words[(n * 7) % 10]} number ${n}`,
        [artists[n % 400] ?? ''],
        {
          index: i,
          durationMs: (120 + (n % 200)) * 1000,
        },
      );
    });
    let chunks = 0;
    const started = performance.now();
    const rows = await matchPlaylist(csv, index, {
      pause: immediately,
      onProgress: () => chunks++,
    });
    const elapsed = performance.now() - started;
    expect(summarizeImport(rows)).toEqual({ matched: 5000, uncertain: 0, missing: 0 });
    expect(chunks).toBe(26);
    expect(elapsed).toBeLessThan(5000);
  }, 30_000);
});

describe('after matching', () => {
  const index = buildMatchIndex(demo);
  const rows: ImportRow[] = [
    matchTrack(source('Carefree', ['Kevin MacLeod'], { index: 0, durationMs: 205_000 }), index),
    matchTrack(
      source('Fluffing a Duck - Radio Edit', ['Kevin MacLeod'], { index: 1, durationMs: 52_000 }),
      index,
    ),
    matchTrack(
      source('Halo', ['Beyoncé'], {
        index: 2,
        album: 'I AM...SASHA FIERCE',
        durationMs: 261_640,
        isrc: 'USSM10804554',
        uri: 'spotify:track:x',
      }),
      index,
    ),
    matchTrack(source('Sneaky Snitch', ['Kevin MacLeod'], { index: 3 }), index),
    matchTrack(source('Carefree (Remastered)', ['Kevin MacLeod'], { index: 4 }), index),
  ];

  it('confirms an uncertain row, or sends it to missing', () => {
    const uncertain = rows[1];
    if (!uncertain) throw new Error('fixture');
    expect(uncertain.status).toBe('uncertain');
    expect(resolveRow(uncertain, 'duck')).toMatchObject({
      status: 'matched',
      via: 'confirmed',
      track: { id: 'duck' },
    });
    expect(resolveRow(uncertain, null)).toEqual({
      status: 'missing',
      source: uncertain.source,
      rejected: true,
    });
    // An id that was never a candidate changes nothing.
    expect(resolveRow(uncertain, 'sneaky')).toBe(uncertain);
    const matched = rows[0];
    if (!matched) throw new Error('fixture');
    expect(resolveRow(matched, 'carefree')).toMatchObject({ status: 'matched', via: 'confirmed' });
    const missing = rows[2];
    if (!missing) throw new Error('fixture');
    expect(resolveRow(missing, 'duck')).toBe(missing);
  });

  it('lists the playlist in CSV order, each song once', () => {
    expect(playlistTrackIds(rows)).toEqual(['carefree', 'sneaky']);
    const confirmed = rows.map((r) => (r.status === 'uncertain' ? resolveRow(r, 'duck') : r));
    expect(playlistTrackIds(confirmed)).toEqual(['carefree', 'duck', 'sneaky']);
  });

  it('hands the missing rows over in the shape a request needs', () => {
    expect(missingTracks(rows)).toEqual([
      {
        index: 2,
        title: 'Halo',
        artist: 'Beyoncé',
        album: 'I AM...SASHA FIERCE',
        durationMs: 261_640,
        isrc: 'USSM10804554',
        spotifyUri: 'spotify:track:x',
      },
    ]);
    const rejected = rows.map((r) => (r.status === 'uncertain' ? resolveRow(r, null) : r));
    expect(missingTracks(rejected).map((m) => m.title)).toEqual([
      'Fluffing a Duck - Radio Edit',
      'Halo',
    ]);
  });
});

describe('jellyfinIsrcs', () => {
  const adapter = {
    server: { ...session.server },
    authorizationHeader: (t?: string) => `MediaBrowser Token="${t}"`,
  };

  it('pages through the songs and keeps the ones tagged with an ISRC', async () => {
    const calls: URL[] = [];
    const pages = [
      {
        Items: [
          { Id: 'a', ProviderIds: { ISRC: 'us-rc1-76-07839', MusicBrainzTrack: 'x' } },
          { Id: 'b', ProviderIds: { MusicBrainzTrack: 'y' } },
        ],
        TotalRecordCount: 3,
      },
      {
        Items: [{ Id: 'c', ProviderIds: { Isrc: 'GBAYE0601498' } }, { Id: 'd' }],
        TotalRecordCount: 3,
      },
    ];
    const fetchImpl = vi.fn((input: URL | string, init?: RequestInit) => {
      calls.push(new URL(String(input)));
      expect(new Headers(init?.headers).get('Authorization')).toBe('MediaBrowser Token="tok"');
      return Promise.resolve(new Response(JSON.stringify(pages[calls.length - 1] ?? {})));
    });
    const isrcs = await jellyfinIsrcs(adapter, session, {
      fetch: fetchImpl as typeof fetch,
      pageSize: 2,
    });
    expect([...isrcs]).toEqual([
      ['a', 'USRC17607839'],
      ['c', 'GBAYE0601498'],
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.pathname).toBe('/Items');
    expect(calls[0]?.searchParams.get('Fields')).toBe('ProviderIds');
    expect(calls[1]?.searchParams.get('StartIndex')).toBe('2');
  });

  it('reads in a stable order and keeps paging when the server leaves out the total', async () => {
    const calls: URL[] = [];
    const pages = [
      { Items: [{ Id: 'a', ProviderIds: { ISRC: 'USRC17607839' } }, { Id: 'b' }] },
      { Items: [{ Id: 'c', ProviderIds: { ISRC: 'GBAYE0601498' } }] },
    ];
    const fetchImpl = vi.fn((input: URL | string) => {
      calls.push(new URL(String(input)));
      return Promise.resolve(new Response(JSON.stringify(pages[calls.length - 1] ?? {})));
    });
    const isrcs = await jellyfinIsrcs(adapter, session, {
      fetch: fetchImpl as typeof fetch,
      pageSize: 2,
    });
    expect(isrcs.size).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.searchParams.get('SortBy')).toBe('SortName,DateCreated');
  });

  it('gives what it has when the server fails', async () => {
    const failing = vi.fn(() => Promise.resolve(new Response('nope', { status: 500 })));
    expect((await jellyfinIsrcs(adapter, session, { fetch: failing as typeof fetch })).size).toBe(
      0,
    );
    const throwing = vi.fn(() => Promise.reject(new Error('offline')));
    const controller = new AbortController();
    expect(
      (
        await jellyfinIsrcs(adapter, session, {
          fetch: throwing as typeof fetch,
          signal: controller.signal,
        })
      ).size,
    ).toBe(0);
  });
});
