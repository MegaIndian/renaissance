import { describe, expect, it, vi } from 'vitest';

import {
  ExtractRequest,
  MAX_ENTRIES,
  MIN_CONFIDENCE,
  containsWords,
  createImportClient,
  entriesFromReading,
  groundEntries,
  looksLikeLink,
  matchEntries,
  missingRequests,
  parseLine,
  parseMusicLink,
  parseSongList,
} from '../src/import-anything';
import type { ImportEntry, ExtractResponse, ModelReading } from '../src/import-anything';
import { HubError } from '../src/hub-client';
import { buildMatchIndex } from '../src/playlist-import';
import { track } from './fixtures';

const demo = [
  track('sneaky', {
    title: 'Sneaky Snitch',
    artistName: 'Kevin MacLeod',
    albumTitle: 'Royalty Free',
    duration: 137.1,
    trackNumber: 2,
  }),
  track('duck', {
    title: 'Fluffing a Duck',
    artistName: 'Kevin MacLeod',
    albumTitle: 'Royalty Free',
    duration: 67.4,
    trackNumber: 1,
  }),
  track('carefree', { title: 'Carefree', artistName: 'Kevin MacLeod', duration: 205.2 }),
];
const index = buildMatchIndex(demo);

const song = (title: string, artist: string, extra: Partial<ImportEntry> = {}): ImportEntry => ({
  kind: 'song',
  title,
  artist,
  confidence: 1,
  ...extra,
});

describe('parseLine', () => {
  it('reads "Artist - Title" as swappable, with numbering and a duration taken off', () => {
    expect(parseLine('03. Kevin MacLeod - Carefree (3:25)')).toEqual({
      kind: 'song',
      title: 'Carefree',
      artist: 'Kevin MacLeod',
      confidence: 1,
      durationMs: 205_000,
      swappable: true,
    });
    expect(parseLine('• Daft Punk – One More Time')).toMatchObject({
      title: 'One More Time',
      artist: 'Daft Punk',
    });
  });

  it('reads "Title by Artist" at the last " by ", and a tab-separated pair', () => {
    expect(parseLine('Stand by Me by Ben E. King')).toMatchObject({
      title: 'Stand by Me',
      artist: 'Ben E. King',
    });
    expect(parseLine('Sneaky Snitch\tKevin MacLeod')).toMatchObject({
      title: 'Sneaky Snitch',
      artist: 'Kevin MacLeod',
      swappable: true,
    });
  });

  it('reads a dash before " by ", so a title holding "by" stays whole', () => {
    expect(parseLine('Ben E. King - Stand by Me')).toMatchObject({
      title: 'Stand by Me',
      artist: 'Ben E. King',
      swappable: true,
    });
  });

  it('strips quotes and leaves lines with no pattern alone', () => {
    expect(parseLine('"Carefree" by Kevin MacLeod')).toMatchObject({ title: 'Carefree' });
    expect(parseLine('just some words')).toBeNull();
    expect(parseLine('  - ')).toBeNull();
    expect(parseLine('x'.repeat(500) + ' - y')).toBeNull();
  });

  it('runs in linear time on a hostile line', () => {
    const start = performance.now();
    parseLine(`${'1'.repeat(5000)}:${'0'.repeat(5000)} - ${' '.repeat(20_000)}x`);
    parseLine(`${'('.repeat(10_000)}1:00${')'.repeat(10_000)}`);
    parseLine(`a by ${'"'.repeat(20_000)}x`);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('parseSongList', () => {
  it('takes a first line that is not a song as the name', () => {
    const list = parseSongList(
      'Road trip:\n1. Kevin MacLeod - Carefree\n2. Kevin MacLeod - Sneaky Snitch\n\n',
    );
    expect(list).toMatchObject({ ok: true, name: 'Road trip', unclear: 0 });
    expect(list.entries.map((e) => e.title)).toEqual(['Carefree', 'Sneaky Snitch']);
  });

  it('fails when most lines are not songs, so the model can try', () => {
    const list = parseSongList(
      'for the drive: carefree and sneaky snitch (both kevin macleod)\nthen that duck one',
    );
    expect(list.ok).toBe(false);
    expect(parseSongList('').ok).toBe(false);
  });

  it('counts unread lines and caps the list', () => {
    const list = parseSongList('A - B\nC - D\nE - F\nnot a song\nnope');
    expect(list).toMatchObject({ ok: true, unclear: 2 });
    const long = Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => `A${i} - B${i}`).join('\n');
    const capped = parseSongList(long);
    expect(capped.entries).toHaveLength(MAX_ENTRIES);
    expect(capped.unclear).toBe(5);
  });
});

describe('the no-invention check', () => {
  it('matches whole words in order', () => {
    expect(containsWords('get me Fireman by Lil Wayne', 'lil wayne')).toBe(true);
    expect(containsWords('upbeat', 'up')).toBe(false);
    expect(containsWords('anything', '  ')).toBe(false);
  });

  it('drops entries whose title, artist or album the source never names', () => {
    const source = 'Carefree and Sneaky Snitch, both Kevin MacLeod';
    const { kept, dropped } = groundEntries(
      [
        song('Carefree', 'Kevin MacLeod'),
        song('Sneaky Snitch', ''),
        song('Wake Me Up', 'Avicii'),
        song('Carefree', 'Kevin MacLeod', { album: 'Royalty Free' }),
      ],
      source,
    );
    expect(kept.map((e) => e.title)).toEqual(['Carefree', 'Sneaky Snitch']);
    expect(dropped).toBe(2);
  });

  it("checks a picture's entries against their own seen words", () => {
    const { kept, dropped } = groundEntries(
      [
        song('Carefree', 'Kevin MacLeod', { seen: 'Carefree · Kevin MacLeod' }),
        song('Levitating', 'Dua Lipa', { seen: 'Levitating' }),
        song('Ghost', 'Nobody'),
      ],
      'seen',
    );
    expect(kept.map((e) => e.title)).toEqual(['Carefree']);
    expect(dropped).toBe(2);
  });

  it('trims and clamps an overlong or out-of-range reading instead of throwing it away', () => {
    const read = entriesFromReading(
      {
        name: 'n'.repeat(300),
        entries: [
          {
            kind: 'song',
            title: 'Carefree',
            artist: 'Kevin MacLeod',
            album: null,
            confidence: 1.2,
            seen: `Carefree Kevin MacLeod ${'x'.repeat(400)}`,
          },
        ],
      },
      'seen',
    )!;
    expect(read.name).toHaveLength(200);
    expect(read.entries[0]).toMatchObject({ confidence: 1 });
    expect(read.entries[0]!.seen).toHaveLength(300);
  });

  it('turns a model reading into entries: invalid is null, unsure is unclear, invented is dropped', () => {
    expect(entriesFromReading({ entries: 'no' }, 'seen')).toBeNull();
    const reading: ModelReading = {
      name: ' Road trip ',
      entries: [
        {
          kind: 'song',
          title: 'Carefree',
          artist: 'Kevin MacLeod',
          album: 'Royalty Free',
          confidence: 0.95,
          seen: 'Carefree — Kevin MacLeod · Royalty Free',
        },
        {
          kind: 'song',
          title: 'Blurry',
          artist: '',
          album: null,
          confidence: MIN_CONFIDENCE - 0.1,
          seen: 'Blurry',
        },
        {
          kind: 'album',
          title: 'Discovery',
          artist: 'Daft Punk',
          album: null,
          confidence: 0.9,
          seen: 'DISCOVERY',
        },
        { kind: 'song', title: '  ', artist: '', album: null, confidence: 1, seen: '' },
      ],
    };
    expect(entriesFromReading(reading, 'seen')).toEqual({
      name: 'Road trip',
      entries: [
        {
          kind: 'song',
          title: 'Carefree',
          artist: 'Kevin MacLeod',
          album: 'Royalty Free',
          confidence: 0.95,
          seen: 'Carefree — Kevin MacLeod · Royalty Free',
        },
      ],
      unclear: 1,
      dropped: 1,
    });
  });
});

describe('parseMusicLink', () => {
  it('reads Spotify links and URIs, with or without intl and query', () => {
    const id = '2noRn2Aes5aoNVsU6iWThc';
    expect(parseMusicLink(`https://open.spotify.com/album/${id}?si=abc`)).toEqual({
      service: 'spotify',
      kind: 'album',
      id,
    });
    expect(parseMusicLink(`https://open.spotify.com/intl-de/playlist/${id}`)).toMatchObject({
      kind: 'playlist',
    });
    expect(parseMusicLink(`spotify:playlist:${id}`)).toMatchObject({ kind: 'playlist' });
    expect(parseMusicLink(`https://open.spotify.com/embed/album/${id}`)).toMatchObject({
      kind: 'album',
    });
  });

  it('reads Apple Music album and playlist pages, a song inside an album as the album', () => {
    expect(
      parseMusicLink('https://music.apple.com/us/album/discovery/697194953?i=697195462'),
    ).toEqual({ service: 'apple', kind: 'album', id: '697194953', storefront: 'us' });
    expect(
      parseMusicLink(
        'https://music.apple.com/gb/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb',
      ),
    ).toEqual({
      service: 'apple',
      kind: 'playlist',
      id: 'pl.f4d106fed2bd41149aaacabb233eb5eb',
      storefront: 'gb',
    });
  });

  it('refuses every other host, kind, id shape, credentials and ports', () => {
    for (const bad of [
      'https://open.spotify.com/track/2noRn2Aes5aoNVsU6iWThc',
      'https://open.spotify.com/album/short',
      'https://open.spotify.com.evil.example/album/2noRn2Aes5aoNVsU6iWThc',
      'https://user:pw@open.spotify.com/album/2noRn2Aes5aoNVsU6iWThc',
      'https://open.spotify.com:8443/album/2noRn2Aes5aoNVsU6iWThc',
      'https://spotify.link/abc',
      'https://music.apple.com/us/artist/daft-punk/5468295',
      'https://music.apple.com/album/697194953',
      'http://169.254.169.254/latest/meta-data',
      'file:///etc/passwd',
      'not a link',
    ])
      expect(parseMusicLink(bad), bad).toBeNull();
  });

  it('tells a link from a pasted list', () => {
    expect(looksLikeLink(' https://open.spotify.com/album/x ')).toBe(true);
    expect(looksLikeLink('Kevin MacLeod - Carefree')).toBe(false);
  });
});

describe('matchEntries', () => {
  it('tries both sides of an "A - B" line and keeps the one the library agrees with', () => {
    const { rows } = matchEntries(
      [
        song('Kevin MacLeod', 'Carefree', { swappable: true }),
        song('Carefree', 'Kevin MacLeod'),
        song('Levitating', 'Dua Lipa', { swappable: true }),
      ],
      index,
    );
    expect(rows.map((r) => r.status)).toEqual(['matched', 'matched', 'missing']);
    expect(rows.map((r) => r.source.index)).toEqual([0, 1, 2]);
    expect(rows[0]!.status === 'matched' && rows[0]!.track.id).toBe('carefree');
  });

  it('expands an album the library has, in track order, and keeps one it lacks as an album', () => {
    const { rows, albums } = matchEntries(
      [
        { kind: 'album', title: 'Royalty Free', artist: 'Kevin MacLeod', confidence: 0.9 },
        { kind: 'album', title: 'Discovery', artist: 'Daft Punk', confidence: 0.9 },
      ],
      index,
    );
    expect(rows.map((r) => (r.status === 'matched' ? r.track.id : r.status))).toEqual([
      'duck',
      'sneaky',
      'missing',
    ]);
    expect([...albums]).toEqual([2]);
    expect(missingRequests(rows, albums)).toEqual([
      { index: 2, request: { kind: 'album', title: 'Discovery', artist: 'Daft Punk' } },
    ]);
  });

  it('asks for missing songs with what the list knew, and skips one with no artist', () => {
    const { rows } = matchEntries(
      [
        song('Levitating', 'Dua Lipa', { album: 'Future Nostalgia', durationMs: 203_000 }),
        song('Something', ''),
      ],
      index,
    );
    expect(missingRequests(rows)).toEqual([
      {
        index: 0,
        request: {
          kind: 'track',
          title: 'Levitating',
          artist: 'Dua Lipa',
          album: 'Future Nostalgia',
          duration: 203,
        },
      },
    ]);
  });
});

describe('the shapes', () => {
  it('accepts an image, text or link request and refuses anything else', () => {
    expect(
      ExtractRequest.safeParse({ kind: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' })
        .success,
    ).toBe(true);
    expect(
      ExtractRequest.safeParse({ kind: 'image', mediaType: 'image/svg+xml', data: 'AAAA' }).success,
    ).toBe(false);
    expect(
      ExtractRequest.safeParse({ kind: 'image', mediaType: 'image/png', data: 'not base64!' })
        .success,
    ).toBe(false);
    expect(ExtractRequest.safeParse({ kind: 'text', text: '   ' }).success).toBe(false);
    expect(ExtractRequest.safeParse({ kind: 'file', path: '/etc' }).success).toBe(false);
  });
});

describe('createImportClient', () => {
  it('posts to /import/extract with the token and validates the answer', async () => {
    const answer: ExtractResponse = { model: 'off', error: 'off' };
    const fetch = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200 }));
    const client = createImportClient({ url: 'http://hub/', token: 't', fetch });
    await expect(client.extract({ kind: 'text', text: 'x' })).resolves.toEqual(answer);
    expect(fetch).toHaveBeenCalledWith(
      'http://hub/import/extract',
      expect.objectContaining({
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      }),
    );
  });

  it('rejects with the hub code, or bad_answer for a shape it does not know', async () => {
    const failing = createImportClient({
      url: 'http://hub',
      fetch: async () => new Response('{"error":"rate_limited"}', { status: 429 }),
    });
    await expect(failing.extract({ kind: 'text', text: 'x' })).rejects.toMatchObject({
      code: 'rate_limited',
      status: 429,
    });
    const odd = createImportClient({
      url: 'http://hub',
      fetch: async () => new Response('{"nope":1}', { status: 200 }),
    });
    await expect(odd.extract({ kind: 'text', text: 'x' })).rejects.toBeInstanceOf(HubError);
  });
});
