import { describe, expect, it } from 'vitest';

import {
  CareAnswer,
  CareFinding,
  artistFromPath,
  artistKey,
  bestCopy,
  detect,
  findDuplicateSongs,
  findSplitAlbums,
  findTagProblems,
  fold,
  hashId,
  isUnknownArtist,
  majority,
  pickAlbumYear,
  pickArtist,
  pickCover,
  pickTracks,
  qualityLabel,
  qualityScore,
  splitDisc,
  titleKey,
  trackFromPath,
  yearOf,
} from '../src/care';
import type { CareSong, TagChange } from '../src/care';

let next = 0;
function song(over: Partial<CareSong> = {}): CareSong {
  next += 1;
  return {
    id: `s${next}`,
    title: 'Halo',
    artists: ['Beyoncé'],
    albumArtist: 'Beyoncé',
    album: 'I Am... Sasha Fierce',
    albumId: 'a-sasha',
    year: 2008,
    track: next,
    disc: 1,
    duration: 261,
    codec: 'mp3',
    bitrate: 320_000,
    ...over,
  };
}

const ofKind = (findings: CareFinding[], kind: CareFinding['kind']) =>
  findings.filter((f) => f.kind === kind);
const changesOf = (f: CareFinding | undefined): TagChange[] =>
  f?.fix?.kind === 'tags' ? f.fix.changes : [];

describe('words', () => {
  it.each([
    ['Crazy In Love (feat. JAY-Z)', 'crazy in love'],
    ['Crazy in Love', 'crazy in love'],
    ['Halo - 2011 Remaster', 'halo'],
    ['Halo (Remastered 2011)', 'halo'],
    ['Halo [Deluxe Edition]', 'halo'],
    ['Halo feat. Someone', 'halo'],
    ['Halo (Live)', 'halo live'],
    ['Halo (Acoustic)', 'halo acoustic'],
    ['Señorita', 'senorita'],
    ['Rock & Roll', 'rock and roll'],
  ])('titleKey(%s) is %s', (title, key) => {
    expect(titleKey(title)).toBe(key);
  });

  it.each([
    ['Unknown Artist', true],
    ['[unknown]', true],
    ['<Unknown>', true],
    ['', true],
    [undefined, true],
    ['  ', true],
    ['Unknown Mortal Orchestra', false],
    ['Beyoncé', false],
  ])('isUnknownArtist(%s) is %s', (name, unknown) => {
    expect(isUnknownArtist(name)).toBe(unknown);
  });

  it('stays fast on long runs of spaces and repeated brackets', () => {
    const start = performance.now();
    titleKey(`${'(ft '.repeat(20_000)}x`);
    titleKey(`a${' '.repeat(50_000)}b`);
    artistKey(`a${' '.repeat(50_000)}b`);
    splitDisc(`a${' '.repeat(50_000)}b`);
    artistFromPath(`/m/a${' '.repeat(50_000)}b.mp3`, 'b');
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('compares artists by the first credited one', () => {
    expect(artistKey('Beyoncé feat. JAY-Z')).toBe('beyonce');
    expect(artistKey('Beyonce, Jay-Z')).toBe('beyonce');
    expect(artistKey('Simon & Garfunkel')).toBe('simon and garfunkel');
    expect(fold('AC/DC')).toBe('ac dc');
  });

  it.each([
    ['Abbey Road (Disc 2)', 'Abbey Road', 2],
    ['Abbey Road [CD 1]', 'Abbey Road', 1],
    ['Abbey Road - Disc 3', 'Abbey Road', 3],
    ['Abbey Road CD2', 'Abbey Road', 2],
    ['Abbey Road', 'Abbey Road', undefined],
    ['Discovery', 'Discovery', undefined],
  ])('splitDisc(%s)', (title, base, disc) => {
    expect(splitDisc(title)).toEqual(disc === undefined ? { base } : { base, disc });
  });

  it('hashes to eight hex characters, the same every time', () => {
    expect(hashId('a|b')).toMatch(/^[0-9a-f]{8}$/);
    expect(hashId('a|b')).toBe(hashId('a|b'));
    expect(hashId('a|b')).not.toBe(hashId('a|c'));
  });

  it('majority takes the most common, then the spelling with accents and capitals', () => {
    expect(majority(['a', 'b', 'b'])).toBe('b');
    expect(majority(['Beyonce', 'Beyoncé'])).toBe('Beyoncé');
    expect(majority(['beyonce', 'Beyonce'])).toBe('Beyonce');
    expect(majority([2008, 2009, 2008])).toBe(2008);
    expect(majority([])).toBeUndefined();
  });
});

describe('quality', () => {
  it('ranks lossless over any lossy bitrate, then bitrate, then resolution', () => {
    const flac = song({ codec: 'flac', bitrate: 900_000 });
    const mp3 = song({ codec: 'mp3', bitrate: 320_000 });
    const aac = song({ codec: 'aac', bitrate: 256_000 });
    const hires = song({ codec: 'flac', bitrate: 900_000, sampleRate: 96_000, bitDepth: 24 });
    expect(qualityScore(flac)).toBeGreaterThan(qualityScore(mp3));
    expect(qualityScore(mp3)).toBeGreaterThan(qualityScore(aac));
    expect(qualityScore(hires)).toBeGreaterThan(qualityScore(flac));
    expect(qualityScore(song({ codec: 'pcm_s16le', bitrate: 0 }))).toBeGreaterThan(
      qualityScore(mp3),
    );
    expect(bestCopy([mp3, aac, flac, hires])).toBe(hires);
  });

  it('breaks a tie with the better tagged copy, then the lower id', () => {
    const bare = song({ id: 'b', year: undefined, track: undefined });
    const tagged = song({ id: 'c', recordingId: 'r' });
    expect(bestCopy([bare, tagged])).toBe(tagged);
    const x = song({ id: 'x' });
    const y = song({ id: 'y' });
    expect(bestCopy([y, x])).toBe(x);
  });

  it('labels the codec and bitrate', () => {
    expect(qualityLabel(song({ codec: 'flac', bitrate: 1_411_000 }))).toBe('FLAC · 1,411 kbps');
    expect(qualityLabel(song({ codec: 'mp3', bitrate: undefined }))).toBe('MP3');
    expect(qualityLabel(song({ codec: undefined, bitrate: undefined }))).toBeUndefined();
  });
});

describe('duplicate songs', () => {
  it('groups the same MusicBrainz recording, whatever the words, and keeps the best copy', () => {
    const a = song({ title: 'Halo', recordingId: 'rec-1', codec: 'mp3', path: '/m/halo.mp3' });
    const b = song({
      title: 'Halo (Album Version)',
      recordingId: 'rec-1',
      codec: 'flac',
      bitrate: 1_000_000,
      duration: 400,
      path: '/m/halo.flac',
    });
    const [f] = findDuplicateSongs([a, b]);
    expect(f?.fix).toEqual({ kind: 'hide', keep: b.id, hide: [a.id] });
    expect(f?.items.map((i) => i.id)).toEqual([b.id, a.id]);
    expect(f?.items[1]?.path).toBe('/m/halo.mp3');
    expect(f?.items[0]?.quality).toBe('FLAC · 1,000 kbps');
    expect(f?.source).toBe('library');
  });

  it('groups the same title and artist within two seconds', () => {
    const a = song({ duration: 261 });
    const b = song({ title: 'Halo (feat. Nobody)', duration: 262.5, album: 'Hits', albumId: 'x' });
    const c = song({ duration: 263, artists: ['Beyonce'] });
    const found = findDuplicateSongs([a, b, c]);
    expect(found).toHaveLength(1);
    expect(found[0]?.items).toHaveLength(3);
  });

  it('keeps apart songs more than two seconds apart, live takes, and other artists', () => {
    const studio = song({ duration: 261 });
    expect(findDuplicateSongs([studio, song({ duration: 270 })])).toEqual([]);
    expect(findDuplicateSongs([studio, song({ title: 'Halo (Live)' })])).toEqual([]);
    expect(
      findDuplicateSongs([studio, song({ artists: ['Florence + the Machine'], albumArtist: 'X' })]),
    ).toEqual([]);
  });

  it('does not match two different recording ids by words', () => {
    expect(findDuplicateSongs([song({ recordingId: 'r1' }), song({ recordingId: 'r2' })])).toEqual(
      [],
    );
  });

  it('never matches generic titles, unknown artists or songs without a length by words', () => {
    expect(
      findDuplicateSongs([
        song({ title: 'Track 01', artists: ['A'] }),
        song({ title: 'Track 01', artists: ['A'] }),
      ]),
    ).toEqual([]);
    expect(
      findDuplicateSongs([
        song({ artists: ['Unknown Artist'], albumArtist: undefined }),
        song({ artists: ['Unknown Artist'], albumArtist: undefined }),
      ]),
    ).toEqual([]);
    expect(
      findDuplicateSongs([song({ duration: undefined }), song({ duration: undefined })]),
    ).toEqual([]);
  });

  it('never joins two recording ids through a song with no id between them', () => {
    const found = findDuplicateSongs([
      song({ id: 'x', duration: 200, recordingId: 'rx' }),
      song({ id: 'n', duration: 201 }),
      song({ id: 'y', duration: 202, recordingId: 'ry' }),
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]?.items.map((i) => i.id).sort()).toEqual(['n', 'x']);
  });

  it('chains matches: three takes each within two seconds of the next are one group', () => {
    const found = findDuplicateSongs([
      song({ duration: 200 }),
      song({ duration: 201.5 }),
      song({ duration: 203 }),
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]?.fix?.kind === 'hide' && found[0].fix.hide).toHaveLength(2);
  });

  it('gives the same id for the same group, whatever the order', () => {
    const a = song({ id: 'one' });
    const b = song({ id: 'two' });
    expect(findDuplicateSongs([a, b])[0]?.id).toBe(findDuplicateSongs([b, a])[0]?.id);
    expect(findDuplicateSongs([a, b])[0]?.id).toMatch(/^duplicate-song-[0-9a-f]{8}$/);
  });
});

describe('split albums', () => {
  const tracks = (n: number, over: Partial<CareSong>) =>
    Array.from({ length: n }, (_, i) =>
      song({ title: `Song ${i}`, track: i + 1, album: 'Lemonade', ...over }),
    );

  it('finds an album split by album artist and proposes the most common one', () => {
    const main = tracks(5, { albumId: 'l1', albumArtist: 'Beyoncé' });
    const stray = tracks(2, { albumId: 'l2', albumArtist: 'Beyonce feat. Jack White' });
    const [f] = findSplitAlbums([...main, ...stray]);
    expect(f?.kind).toBe('split-album');
    expect(f?.differs).toEqual(['albumArtist']);
    expect(f?.title).toBe('Lemonade');
    expect(f?.items.map((i) => i.id).sort()).toEqual(['l1', 'l2']);
    expect(changesOf(f)).toEqual(
      stray.map((s) => ({
        itemId: s.id,
        field: 'albumArtist',
        from: 'Beyonce feat. Jack White',
        to: 'Beyoncé',
      })),
    );
  });

  it('finds an album split by year', () => {
    const main = tracks(4, { albumId: 'l1', year: 2016 });
    const stray = tracks(1, { albumId: 'l2', year: 2017 });
    const [f] = findSplitAlbums([...main, ...stray]);
    expect(f?.differs).toEqual(['year']);
    expect(changesOf(f)).toEqual([{ itemId: stray[0]!.id, field: 'year', from: 2017, to: 2016 }]);
  });

  it('finds an album split by disc names and gives each part its disc', () => {
    const one = tracks(3, { albumId: 'd1', album: 'Abbey Road (Disc 1)', disc: undefined });
    const two = tracks(3, { albumId: 'd2', album: 'Abbey Road (Disc 2)', disc: undefined });
    const [f] = findSplitAlbums([...one, ...two]);
    expect(f?.title).toBe('Abbey Road');
    expect(f?.differs).toEqual(['disc']);
    const changes = changesOf(f);
    expect(changes.filter((c) => c.field === 'album')).toHaveLength(6);
    expect(changes.find((c) => c.itemId === two[0]!.id && c.field === 'disc')?.to).toBe(2);
    expect(changes.find((c) => c.itemId === one[0]!.id && c.field === 'disc')?.to).toBe(1);
  });

  it('keeps apart two albums with the same name by different artists', () => {
    const a = tracks(3, {
      albumId: 'g1',
      album: 'Greatest Hits',
      artists: ['Queen'],
      albumArtist: 'Queen',
    });
    const b = tracks(3, {
      albumId: 'g2',
      album: 'Greatest Hits',
      artists: ['ABBA'],
      albumArtist: 'ABBA',
    });
    expect(findSplitAlbums([...a, ...b])).toEqual([]);
  });

  it('ignores an album the server lists once, and songs with no album', () => {
    expect(findSplitAlbums(tracks(4, { albumId: 'one' }))).toEqual([]);
    expect(findSplitAlbums([song({ albumId: undefined, album: undefined })])).toEqual([]);
  });

  it('reports a split with nothing to change without a fix', () => {
    // Two album ids with identical tags: the server split them for a reason the tags do not show.
    const a = tracks(2, { albumId: 'x1' });
    const b = tracks(2, { albumId: 'x2' });
    const [f] = findSplitAlbums([...a, ...b]);
    expect(f?.fix).toBeNull();
    expect(f?.differs).toEqual([]);
  });
});

describe('tag problems', () => {
  it('proposes the album artist from the album’s own songs', () => {
    const songs = [
      song({ albumId: 'b', albumArtist: undefined }),
      song({ albumId: 'b', albumArtist: 'Unknown Artist' }),
      song({ albumId: 'b', albumArtist: 'Beyoncé' }),
    ];
    const [f] = ofKind(findTagProblems(songs), 'missing-album-artist');
    expect(f?.items).toHaveLength(2);
    expect(changesOf(f).map((c) => c.to)).toEqual(['Beyoncé', 'Beyoncé']);
    expect(changesOf(f)[1]?.from).toBe('Unknown Artist');
  });

  it('proposes the track artist when one artist has most of the album', () => {
    const songs = [
      ...Array.from({ length: 4 }, () => song({ albumId: 'c', albumArtist: undefined })),
      song({ albumId: 'c', albumArtist: undefined, artists: ['Beyoncé feat. Shakira'] }),
    ];
    const [f] = ofKind(findTagProblems(songs), 'missing-album-artist');
    expect(changesOf(f)[0]?.to).toBe('Beyoncé');
    expect(f?.source).toBe('library');
  });

  it('proposes Various Artists for a compilation', () => {
    const songs = ['A', 'B', 'C'].map((a) =>
      song({ albumId: 'comp', albumArtist: undefined, artists: [a] }),
    );
    const [f] = ofKind(findTagProblems(songs), 'missing-album-artist');
    expect(changesOf(f)[0]?.to).toBe('Various Artists');
  });

  it('reads the album artist from the file names when no song names one', () => {
    const songs = [
      song({
        albumId: 'fp',
        albumArtist: undefined,
        artists: [],
        title: 'Skyfall',
        path: '/m/Adele - Skyfall.mp3',
      }),
    ];
    const [f] = ofKind(findTagProblems(songs), 'missing-album-artist');
    expect(changesOf(f)[0]?.to).toBe('Adele');
    expect(f?.source).toBe('path');
  });

  it('asks for a lookup when no song names an artist', () => {
    const songs = [song({ albumId: 'n', albumArtist: undefined, artists: [] })];
    const [f] = ofKind(findTagProblems(songs), 'missing-album-artist');
    expect(f?.fix).toBeNull();
    expect(f?.need).toBe('artist');
  });

  it('proposes a missing year from the rest of the album, else asks MusicBrainz', () => {
    const some = [song({ albumId: 'y', year: 2008 }), song({ albumId: 'y', year: undefined })];
    const [f] = ofKind(findTagProblems(some), 'missing-year');
    expect(changesOf(f)).toEqual([{ itemId: some[1]!.id, field: 'year', from: null, to: 2008 }]);
    const none = [song({ albumId: 'z', year: undefined }), song({ albumId: 'z', year: undefined })];
    const [g] = ofKind(findTagProblems(none), 'missing-year');
    expect(g?.fix).toBeNull();
    expect(g?.need).toBe('year');
    expect(g?.items).toHaveLength(2);
  });

  it.each([
    ['/music/A/B/03 - Halo.flac', { track: 3 }],
    ['/music/A/B/1-03 Halo.flac', { disc: 1, track: 3 }],
    ['/music/A/B/2.07 Halo.flac', { disc: 2, track: 7 }],
    ['/music/A/B/203 Halo.mp3', { disc: 2, track: 3 }],
    ['C:\\Music\\03. Halo.mp3', { track: 3 }],
    ['/music/A/B/Halo.flac', undefined],
    ['/music/A/B/00 Intro.flac', undefined],
    [undefined, undefined],
  ])('trackFromPath(%s)', (path, want) => {
    expect(trackFromPath(path)).toEqual(want);
  });

  it('proposes track numbers from the file names, never a slot already taken', () => {
    const songs = [
      song({ albumId: 't', track: 1, path: '/m/01 - One.flac' }),
      song({ albumId: 't', track: undefined, title: 'Two', path: '/m/02 - Two.flac' }),
      song({ albumId: 't', track: undefined, title: 'Again', path: '/m/01 - Again.flac' }),
    ];
    const [f] = ofKind(findTagProblems(songs), 'missing-track');
    expect(changesOf(f)).toEqual([{ itemId: songs[1]!.id, field: 'track', from: null, to: 2 }]);
    expect(f?.source).toBe('path');
    // One song is still without a number: a lookup may find it.
    expect(f?.need).toBe('track');
  });

  it('sets the disc a file name gives with its track', () => {
    const songs = [
      song({ albumId: 'dd', track: undefined, disc: undefined, path: '/m/2-05 X.flac' }),
    ];
    const [f] = ofKind(findTagProblems(songs), 'missing-track');
    expect(changesOf(f)).toEqual([
      { itemId: songs[0]!.id, field: 'track', from: null, to: 5 },
      { itemId: songs[0]!.id, field: 'disc', from: null, to: 2 },
    ]);
    expect(f?.need).toBeUndefined();
  });

  it('finds an unknown artist and reads the artist from an "Artist - Title" file name', () => {
    const named = song({
      title: 'Halo',
      artists: ['Unknown Artist'],
      path: '/m/Beyoncé - Halo.mp3',
    });
    const bare = song({ title: 'Halo', artists: [], path: '/m/halo.mp3' });
    const found = ofKind(findTagProblems([named, bare]), 'unknown-artist');
    expect(found).toHaveLength(2);
    expect(changesOf(found[0])).toEqual([
      { itemId: named.id, field: 'artist', from: 'Unknown Artist', to: 'Beyoncé' },
    ]);
    expect(found[0]?.source).toBe('path');
    expect(found[0]?.variants).toEqual(['Unknown Artist']);
    expect(found[1]?.fix).toBeNull();
    expect(found[1]?.need).toBe('artist');
  });

  it.each([
    ['/m/Beyoncé - Halo.mp3', 'Halo', 'Beyoncé'],
    ['/m/03 - Beyoncé - Halo (feat. X).flac', 'Halo', 'Beyoncé'],
    ['/m/Beyoncé - Single Ladies.mp3', 'Halo', undefined],
    ['/m/Halo.mp3', 'Halo', undefined],
    ['/m/Unknown Artist - Halo.mp3', 'Halo', undefined],
  ])('artistFromPath(%s)', (path, title, want) => {
    expect(artistFromPath(path, title)).toBe(want);
  });

  it('finds an artist spelled two ways on one album and proposes the common spelling', () => {
    const songs = [
      song({ albumId: 'sp', artists: ['Beyoncé'], albumArtist: 'Beyoncé' }),
      song({ albumId: 'sp', artists: ['Beyoncé'], albumArtist: 'Beyoncé' }),
      song({ albumId: 'sp', artists: ['Beyonce'], albumArtist: 'BEYONCE' }),
    ];
    const [f] = ofKind(findTagProblems(songs), 'artist-spelling');
    expect(f?.variants?.sort()).toEqual(['BEYONCE', 'Beyonce', 'Beyoncé']);
    expect(changesOf(f)).toEqual([
      { itemId: songs[2]!.id, field: 'artist', from: 'Beyonce', to: 'Beyoncé' },
      { itemId: songs[2]!.id, field: 'albumArtist', from: 'BEYONCE', to: 'Beyoncé' },
    ]);
    expect(f?.items.map((i) => i.id)).toEqual([songs[2]!.id]);
  });

  it('treats "AC/DC" and "ACDC" as one name, and different names as different', () => {
    const songs = [
      song({ albumId: 'ac', artists: ['AC/DC'], albumArtist: 'AC/DC' }),
      song({ albumId: 'ac', artists: ['ACDC'], albumArtist: 'AC/DC' }),
      song({ albumId: 'ac', artists: ['Bon Scott'], albumArtist: 'AC/DC' }),
    ];
    const [f] = ofKind(findTagProblems(songs), 'artist-spelling');
    expect(changesOf(f)).toEqual([
      { itemId: songs[1]!.id, field: 'artist', from: 'ACDC', to: 'AC/DC' },
    ]);
  });

  it('finds an album without a cover and asks Deezer for one', () => {
    const songs = [song({ albumId: 'nc', album: 'No Cover', albumArtist: 'Adele' })];
    const found = ofKind(
      findTagProblems(songs, [
        { id: 'nc', title: 'No Cover', hasCover: false },
        { id: 'ok', title: 'Fine', hasCover: true },
      ]),
      'missing-cover',
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ artist: 'Adele', need: 'cover', fix: null });
  });

  it('a well-tagged album has nothing to report', () => {
    const songs = Array.from({ length: 5 }, (_, i) =>
      song({ title: `Song ${i}`, albumId: 'good' }),
    );
    expect(detect(songs, [{ id: 'good', title: 'I Am... Sasha Fierce', hasCover: true }])).toEqual(
      [],
    );
  });
});

describe('detect', () => {
  it('runs every check, duplicates first, and every finding fits the hub’s shape', () => {
    const songs: CareSong[] = [
      song({ id: 'd1', title: 'Dup', albumId: 'x', recordingId: 'r' }),
      song({ id: 'd2', title: 'Dup', albumId: 'x', recordingId: 'r', codec: 'flac' }),
      song({ id: 'y1', albumId: 'yy', album: 'Yy', year: undefined, title: 'Y' }),
      song({ id: 'u1', title: 'Who', artists: ['Unknown Artist'], albumId: 'uu', album: 'Uu' }),
    ];
    const found = detect(songs, [{ id: 'x', title: 'X', hasCover: false }]);
    expect(found[0]?.kind).toBe('duplicate-song');
    const kinds = new Set(found.map((f) => f.kind));
    expect(kinds).toEqual(
      new Set(['duplicate-song', 'missing-year', 'unknown-artist', 'missing-cover']),
    );
    for (const f of found) expect(CareFinding.parse(f)).toEqual(f);
    const now = '2026-12-12T00:00:00.000Z';
    expect(() =>
      CareAnswer.parse({
        scan: { running: false, done: 0, total: 0 },
        findings: found.map((f) => ({ ...f, status: 'open', foundAt: now, updatedAt: now })),
      }),
    ).not.toThrow();
  });

  it('ids stay put across scans so an ignored finding stays ignored', () => {
    const songs = [song({ albumId: 'k', year: undefined })];
    expect(detect(songs).map((f) => f.id)).toEqual(detect([...songs]).map((f) => f.id));
  });
});

describe('lookup answers', () => {
  it.each([
    ['1999-05-01', 1999],
    ['2008', 2008],
    ['', undefined],
    [undefined, undefined],
    ['0001', undefined],
  ])('yearOf(%s)', (date, year) => {
    expect(yearOf(date)).toBe(year);
  });

  it('takes the year of the release group with the same name and artist, none on a disagreement', () => {
    const album = { title: 'Lemonade (Disc 1)', artist: 'Beyoncé' };
    expect(
      pickAlbumYear(album, [
        { title: 'Lemonade', artists: ['Someone Else'], date: '2001' },
        { title: 'Lemonade', artists: ['Beyoncé'], date: '2016-04-23' },
      ]),
    ).toBe(2016);
    // Two years for the same album: no guess.
    expect(
      pickAlbumYear(album, [
        { title: 'Lemonade', artists: ['Beyonce'], date: '2017' },
        { title: 'Lemonade', artists: ['Beyoncé'], date: '2016' },
      ]),
    ).toBeUndefined();
    expect(pickAlbumYear(album, [{ title: 'Other', artists: ['Beyoncé'], date: '2016' }])).toBe(
      undefined,
    );
    expect(
      pickAlbumYear({ title: 'Lemonade' }, [{ title: 'Lemonade', artists: [], date: '2016' }]),
    ).toBeUndefined();
  });

  it('takes an artist only when every recording of that title and length agrees', () => {
    const halo = { title: 'Halo', duration: 261 };
    expect(
      pickArtist(halo, [
        { title: 'Halo', artist: 'Beyoncé', length: 261_500 },
        { title: 'Halo', artist: 'Beyonce', length: 260_000 },
        { title: 'Halo', artist: 'Depeche Mode', length: 270_000 },
      ]),
    ).toBe('Beyonce');
    expect(
      pickArtist(halo, [
        { title: 'Halo', artist: 'Beyoncé', length: 261_000 },
        { title: 'Halo', artist: 'Texas', length: 262_000 },
      ]),
    ).toBeUndefined();
    expect(pickArtist(halo, [{ title: 'Halo', artist: 'Beyoncé' }])).toBeUndefined();
    expect(pickArtist({ title: 'Halo' }, [{ title: 'Halo', artist: 'Beyoncé' }])).toBe('Beyoncé');
    expect(
      pickArtist(halo, [{ title: 'Other', artist: 'Beyoncé', length: 261_000 }]),
    ).toBeUndefined();
  });

  it('takes a cover from the Deezer album with the same name and artist, on Deezer’s image host only', () => {
    const hits = [
      { title: 'Lemonade', artist: 'Someone', cover: 'https://cdn-images.dzcdn.net/1.jpg' },
      { title: 'Lemonade', artist: 'Beyoncé', cover: 'https://cdn-images.dzcdn.net/2.jpg' },
    ];
    expect(pickCover({ title: 'Lemonade', artist: 'Beyonce' }, hits)).toBe(
      'https://cdn-images.dzcdn.net/2.jpg',
    );
    for (const cover of [
      'http://cdn-images.dzcdn.net/2.jpg',
      'https://192.168.1.1/admin',
      'https://dzcdn.net.evil.test/2.jpg',
      'https://user:pw@cdn-images.dzcdn.net/2.jpg',
      'not a url',
    ])
      expect(
        pickCover({ title: 'Lemonade', artist: 'Beyoncé' }, [
          { title: 'Lemonade', artist: 'Beyoncé', cover },
        ]),
      ).toBeUndefined();
    expect(pickCover({ title: 'Lemonade' }, hits)).toBeUndefined();
    expect(pickCover({ title: 'Formation', artist: 'Beyoncé' }, hits)).toBeUndefined();
  });

  it('takes track and disc numbers from a release tracklist by recording id or title', () => {
    const a = song({ id: 'p1', title: 'Pray You Catch Me', track: undefined, recordingId: 'rx' });
    const b = song({ id: 'p2', title: 'Hold Up', track: undefined, disc: undefined });
    const c = song({ id: 'p3', title: 'Not On It', track: undefined });
    const changes = pickTracks(
      [a, b, c],
      [
        { tracks: [{ title: 'Something else', recordingId: 'rx', number: 1 }] },
        { tracks: [{ title: 'Hold Up', number: 2 }] },
      ],
    );
    // A slot another song already holds is not given again.
    expect(
      pickTracks([b], [{ tracks: [] }, { tracks: [{ title: 'Hold Up', number: 2 }] }], ['2:2']),
    ).toEqual([]);
    expect(changes).toEqual([
      { itemId: 'p1', field: 'track', from: null, to: 1 },
      { itemId: 'p2', field: 'track', from: null, to: 2 },
      { itemId: 'p2', field: 'disc', from: null, to: 2 },
    ]);
  });
});
