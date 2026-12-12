import { describe, expect, it } from 'vitest';

import {
  LRCLIB_MAX_MATCHES,
  LyricsMatch,
  OnlineLyricsAnswer,
  durationMatches,
  lrclibGetParams,
  lrclibSearchParams,
  lyricsFileName,
  matchToLyrics,
  rankLrclib,
  sameSong,
  titleKey,
} from '../src/lrclib';
import type { LrclibRecord, LrclibSong } from '../src/lrclib';

const song: LrclibSong = {
  title: 'Carefree',
  artist: 'Kevin MacLeod',
  album: 'Royalty Free',
  duration: 201.4,
};

function record(id: number, extra: Partial<LrclibRecord> = {}): LrclibRecord {
  return {
    id,
    trackName: 'Carefree',
    artistName: 'Kevin MacLeod',
    albumName: 'Royalty Free',
    duration: 201,
    instrumental: false,
    plainLyrics: 'la la\nla',
    syncedLyrics: '[00:01.00]la la\n[00:03.50]la',
    ...extra,
  };
}

describe('LrcLib queries', () => {
  it('asks /api/get with the rounded length and an empty album when the song has none', () => {
    expect(lrclibGetParams(song)).toEqual({
      track_name: 'Carefree',
      artist_name: 'Kevin MacLeod',
      album_name: 'Royalty Free',
      duration: '201',
    });
  });

  it('skips the exact lookup without an album, which LrcLib matches on', () => {
    expect(lrclibGetParams({ ...song, album: undefined })).toBeNull();
    expect(lrclibGetParams({ ...song, album: ' ' })).toBeNull();
  });

  it('skips the exact lookup without a length or an artist', () => {
    expect(lrclibGetParams({ ...song, duration: undefined })).toBeNull();
    expect(lrclibGetParams({ ...song, duration: 0 })).toBeNull();
    expect(lrclibGetParams({ ...song, artist: ' ' })).toBeNull();
  });

  it('searches by title and artist, and by title alone without an artist', () => {
    expect(lrclibSearchParams(song)).toEqual({
      track_name: 'Carefree',
      artist_name: 'Kevin MacLeod',
    });
    expect(lrclibSearchParams({ ...song, artist: '' })).toEqual({ track_name: 'Carefree' });
    expect(lrclibSearchParams({ ...song, title: '  ' })).toBeNull();
  });
});

describe('sameSong', () => {
  it('sets aside what versions add to a title', () => {
    expect(titleKey('Yesterday - Remastered 2009')).toBe('yesterday');
    expect(titleKey('Fireman (feat. Someone) [Explicit]')).toBe('fireman');
    expect(titleKey('Mix - Radio Edit')).toBe('mix');
    expect(titleKey('(Intro)')).toBe('intro');
  });

  it('needs the same title and one shared artist', () => {
    expect(sameSong(song, record(1))).toBe(true);
    expect(sameSong(song, record(1, { trackName: 'Carefree (Live)' }))).toBe(true);
    expect(sameSong(song, record(1, { trackName: 'Careless' }))).toBe(false);
    expect(sameSong(song, record(1, { artistName: 'Someone Else' }))).toBe(false);
    expect(sameSong(song, record(1, { trackName: null }))).toBe(false);
  });

  it('matches one artist of several in either credit', () => {
    const duet = { ...song, artist: 'Kevin MacLeod & Friend' };
    expect(sameSong(duet, record(1))).toBe(true);
    expect(sameSong(song, record(1, { artistName: 'Kevin MacLeod feat. Friend' }))).toBe(true);
    expect(sameSong(song, record(1, { artistName: 'Kevin MacLeod Orchestra' }))).toBe(true);
  });

  it('does not split a name that only starts like feat or ft', () => {
    const band = { ...song, artist: 'Feathers' };
    expect(sameSong(band, record(1, { artistName: 'Feathers' }))).toBe(true);
    expect(sameSong(band, record(1, { artistName: 'hers' }))).toBe(false);
    expect(sameSong({ ...song, artist: 'Ftoomsh' }, record(1, { artistName: 'oomsh' }))).toBe(
      false,
    );
  });

  it('takes any artist when the song has none', () => {
    expect(sameSong({ ...song, artist: '' }, record(1, { artistName: 'Anyone' }))).toBe(true);
  });
});

describe('durationMatches', () => {
  it('is LrcLib’s two-second window', () => {
    expect(durationMatches(song, record(1, { duration: 203.4 }))).toBe(true);
    expect(durationMatches(song, record(1, { duration: 199.4 }))).toBe(true);
    expect(durationMatches(song, record(1, { duration: 203.5 }))).toBe(false);
    expect(durationMatches(song, record(1, { duration: 199 }))).toBe(false);
  });

  it('does not rule out a song or record without a length', () => {
    expect(durationMatches({ ...song, duration: undefined }, record(1))).toBe(true);
    expect(durationMatches(song, record(1, { duration: null }))).toBe(true);
  });
});

describe('rankLrclib', () => {
  it('leads with the exact record, then synced, closer length and the same album', () => {
    const exact = record(1, { syncedLyrics: null });
    const found = [
      record(2, { duration: 203, albumName: 'Other' }),
      record(3, { syncedLyrics: '' }),
      record(4, { duration: 202 }),
      record(5, { duration: 202, albumName: 'Other' }),
    ];
    expect(rankLrclib(song, exact, found).map((m) => m.id)).toEqual([1, 4, 5, 2, 3]);
  });

  it('drops search results that are another song or out of the window', () => {
    const found = [
      record(2, { duration: 260 }),
      record(3, { trackName: 'Careless' }),
      record(4, { artistName: 'Cover Band' }),
      record(5),
    ];
    expect(rankLrclib(song, null, found).map((m) => m.id)).toEqual([5]);
  });

  it('trusts the exact record whatever its title says', () => {
    expect(rankLrclib(song, record(9, { trackName: 'Carefree (Album)' }), [])).toHaveLength(1);
  });

  it('leaves out instrumental records, empty ones and repeats', () => {
    const found = [
      record(1),
      record(2, { instrumental: true }),
      record(3, { syncedLyrics: '  ', plainLyrics: null }),
    ];
    expect(rankLrclib(song, record(1), found).map((m) => m.id)).toEqual([1]);
  });

  it('keeps the synced text when there is one and the plain text otherwise', () => {
    const [synced, plain] = rankLrclib(song, null, [record(1), record(2, { syncedLyrics: null })]);
    expect(synced).toMatchObject({ id: 1, synced: true, text: '[00:01.00]la la\n[00:03.50]la' });
    expect(plain).toMatchObject({ id: 2, synced: false, text: 'la la\nla' });
  });

  it('falls back to plain text when the synced text has no sung lines, and drops a record with neither', () => {
    const tagsOnly = '[ar:Kevin MacLeod]\n[ti:Carefree]';
    const [plain] = rankLrclib(song, null, [record(1, { syncedLyrics: tagsOnly })]);
    expect(plain).toMatchObject({ id: 1, synced: false, text: 'la la\nla' });
    expect(
      rankLrclib(song, null, [record(2, { syncedLyrics: '[00:01.00]', plainLyrics: '[ti:x]' })]),
    ).toEqual([]);
  });

  it(`offers at most ${LRCLIB_MAX_MATCHES}`, () => {
    const found = Array.from({ length: 9 }, (_, i) => record(i + 1));
    expect(rankLrclib(song, null, found)).toHaveLength(LRCLIB_MAX_MATCHES);
  });

  it('carries the record’s names and leaves out an empty album', () => {
    const [match] = rankLrclib(song, record(1, { albumName: null }), []);
    expect(match).toEqual({
      id: 1,
      synced: true,
      text: '[00:01.00]la la\n[00:03.50]la',
      title: 'Carefree',
      artist: 'Kevin MacLeod',
    });
    expect(LyricsMatch.parse(match)).toEqual(match);
  });

  it('finds nothing in nothing', () => {
    expect(rankLrclib(song, null, [])).toEqual([]);
  });
});

describe('matchToLyrics', () => {
  it('reads synced LRC as synced lyrics and plain text as plain', () => {
    const [synced, plain] = rankLrclib(song, null, [record(1), record(2, { syncedLyrics: null })]);
    expect(matchToLyrics('t1', synced!)).toEqual({
      trackId: 't1',
      synced: true,
      lines: [
        { start: 1000, text: 'la la' },
        { start: 3500, text: 'la' },
      ],
    });
    expect(matchToLyrics('t1', plain!)?.synced).toBe(false);
  });

  it('names the file Jellyfin parses as LRC or as text', () => {
    expect(lyricsFileName({ synced: true })).toBe('lyrics.lrc');
    expect(lyricsFileName({ synced: false })).toBe('lyrics.txt');
  });

  it('validates the hub’s answer', () => {
    expect(OnlineLyricsAnswer.safeParse({ matches: [], canSave: false }).success).toBe(true);
    expect(OnlineLyricsAnswer.safeParse({ matches: [{ id: 1 }], canSave: false }).success).toBe(
      false,
    );
  });
});
