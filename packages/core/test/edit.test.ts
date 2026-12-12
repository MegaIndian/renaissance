import { describe, expect, it } from 'vitest';

import {
  AlbumEditView,
  EditResult,
  albumPart,
  changedFields,
  cleanFields,
  isCoverUrl,
  mergeFields,
  parseNumber,
  planBulk,
  readFields,
  renumber,
  restoreFields,
  stampOf,
  viewOf,
} from '../src/edit';
import type { ItemDto } from '../src/edit';

/** A song as Jellyfin 10.10 answers `/Items?Ids=` with the fields an update must send back. */
function halo(over: Partial<ItemDto> = {}): ItemDto {
  return {
    Id: 'song-halo',
    Name: 'Halo',
    ServerId: 'srv',
    Type: 'Audio',
    Album: 'I Am... Sasha Fierce',
    AlbumId: 'album-sasha',
    AlbumArtist: 'Beyoncé',
    AlbumArtists: [{ Name: 'Beyoncé', Id: 'artist-b' }],
    Artists: ['Beyoncé'],
    ArtistItems: [{ Name: 'Beyoncé', Id: 'artist-b' }],
    IndexNumber: 3,
    ParentIndexNumber: 1,
    ProductionYear: 2008,
    PremiereDate: '2008-11-12T00:00:00.0000000Z',
    Genres: ['Pop', 'R&B'],
    GenreItems: [
      { Name: 'Pop', Id: 'g-pop' },
      { Name: 'R&B', Id: 'g-rnb' },
    ],
    Tags: ['Renaissance: hidden copy'],
    ProviderIds: { MusicBrainzTrack: 'mb-1' },
    Path: '/music/Beyoncé/03 - Halo.flac',
    Overview: 'A song.',
    LockedFields: [],
    LockData: false,
    People: [{ Name: 'Ryan Tedder', Type: 'Composer' }],
    Studios: [{ Name: 'Columbia' }],
    DateCreated: '2024-01-01T00:00:00.0000000Z',
    RunTimeTicks: 2_610_000_000,
    ...over,
  };
}

describe('readFields and stamps', () => {
  it('reads each kind’s fields, preferring the name-and-id lists', () => {
    expect(readFields(halo(), 'song')).toEqual({
      title: 'Halo',
      artists: ['Beyoncé'],
      albumArtists: ['Beyoncé'],
      album: 'I Am... Sasha Fierce',
      track: 3,
      disc: 1,
      year: 2008,
      genres: ['Pop', 'R&B'],
    });
    expect(readFields(halo(), 'artist')).toEqual({ title: 'Halo', genres: ['Pop', 'R&B'] });
    expect(
      readFields(
        { Id: 'a', AlbumArtist: 'Adele', Artists: ['Adele'], Genres: ['Soul'] } as ItemDto,
        'song',
      ),
    ).toMatchObject({
      title: '',
      album: '',
      albumArtists: ['Adele'],
      artists: ['Adele'],
      genres: ['Soul'],
      track: null,
      year: null,
    });
  });

  it('changes the stamp only when an editable field changes', () => {
    const stamp = stampOf(halo(), 'song');
    expect(stamp).toMatch(/^[0-9a-f]{8}$/);
    expect(stampOf(halo({ Overview: 'Edited elsewhere', Tags: [] }), 'song')).toBe(stamp);
    expect(stampOf(halo({ Name: 'Halo (Live)' }), 'song')).not.toBe(stamp);
    expect(stampOf(halo({ IndexNumber: 4 }), 'song')).not.toBe(stamp);
    // An album does not edit the track number, so it does not count there.
    expect(stampOf(halo({ IndexNumber: 4 }), 'album')).toBe(stampOf(halo(), 'album'));
  });

  it('opens an album with whether it has a cover', () => {
    expect(viewOf(halo({ ImageTags: { Primary: 'x' } }), 'album').hasCover).toBe(true);
    expect(viewOf(halo(), 'album').hasCover).toBe(false);
    expect(viewOf(halo(), 'song').hasCover).toBeUndefined();
  });
});

describe('mergeFields', () => {
  it('keeps every field the edit does not name', () => {
    const before = halo();
    const after = mergeFields(before, 'song', { title: 'Halo (Remastered)' });
    const { Name, ...rest } = after;
    const { Name: oldName, ...oldRest } = before;
    expect(Name).toBe('Halo (Remastered)');
    expect(oldName).toBe('Halo');
    expect(rest).toEqual(oldRest);
    // The input is not changed.
    expect(before['Name']).toBe('Halo');
  });

  it('keeps the plain and id lists in step and keeps known ids', () => {
    const after = mergeFields(halo(), 'song', {
      artists: ['Beyoncé', 'Jay-Z'],
      albumArtists: ['Beyoncé', 'Various'],
      genres: ['Pop', 'Soul'],
    });
    expect(after['Artists']).toEqual(['Beyoncé', 'Jay-Z']);
    expect(after['ArtistItems']).toEqual([{ Name: 'Beyoncé', Id: 'artist-b' }, { Name: 'Jay-Z' }]);
    expect(after['AlbumArtists']).toEqual([
      { Name: 'Beyoncé', Id: 'artist-b' },
      { Name: 'Various' },
    ]);
    expect(after['AlbumArtist']).toBe('Beyoncé');
    expect(after['Genres']).toEqual(['Pop', 'Soul']);
    expect(after['GenreItems']).toEqual([{ Name: 'Pop', Id: 'g-pop' }, { Name: 'Soul' }]);
    expect(after['People']).toEqual(halo()['People']);
    expect(after['Tags']).toEqual(['Renaissance: hidden copy']);
  });

  it('drops an id when the name is respelled, and clears an emptied album artist', () => {
    const after = mergeFields(halo(), 'song', { artists: ['beyoncé'], albumArtists: [] });
    expect(after['ArtistItems']).toEqual([{ Name: 'beyoncé' }]);
    expect(after['AlbumArtists']).toEqual([]);
    expect(after['AlbumArtist']).toBeNull();
    expect(readFields(after, 'song').albumArtists).toEqual([]);
  });

  it('writes numbers and keeps the release date in the new year', () => {
    const after = mergeFields(halo(), 'song', { track: 7, disc: null, year: 2009 });
    expect(after['IndexNumber']).toBe(7);
    expect(after['ParentIndexNumber']).toBeNull();
    expect(after['ProductionYear']).toBe(2009);
    expect(after['PremiereDate']).toBe('2009-01-01T00:00:00.0000000Z');
    expect(mergeFields(halo(), 'song', { year: null })['PremiereDate']).toBeNull();
    // Same year: the full date stays.
    expect(
      mergeFields(halo({ ProductionYear: 2007 }), 'song', { year: 2008 })['PremiereDate'],
    ).toBe('2008-11-12T00:00:00.0000000Z');
  });

  it('ignores fields the kind does not edit and leaves an unchanged item as it was', () => {
    const before = halo();
    expect(mergeFields(before, 'artist', { album: 'Other', track: 9 })).toEqual(before);
    expect(mergeFields(before, 'song', readFields(before, 'song'))).toEqual(before);
    expect(mergeFields(before, 'album', { title: 'New', album: 'x' })['Album']).toBe(
      'I Am... Sasha Fierce',
    );
  });

  it('round-trips: read, merge the same values, read again', () => {
    const edited = mergeFields(halo(), 'song', {
      title: 'Halo',
      album: 'Sasha',
      genres: [],
      artists: [],
    });
    expect(readFields(edited, 'song')).toMatchObject({ album: 'Sasha', genres: [], artists: [] });
  });
});

describe('restoreFields (Undo)', () => {
  it('puts back the edited fields onto the item as it is now', () => {
    const before = halo();
    const saved = mergeFields(before, 'song', { title: 'Wrong', genres: ['Rock'] });
    // Someone tagged it hidden since; Undo must not take that away.
    const now = { ...saved, Tags: [] };
    const undone = restoreFields(now, before, 'song', ['title', 'genres']);
    expect(undone['Name']).toBe('Halo');
    expect(undone['GenreItems']).toEqual(before['GenreItems']);
    expect(undone['Tags']).toEqual([]);
    expect(stampOf(undone, 'song')).toBe(stampOf(before, 'song'));
  });
});

describe('cleanFields', () => {
  it('tidies names and lists and drops what the kind does not edit', () => {
    expect(
      cleanFields('album', {
        title: '  Lemonade  ',
        albumArtists: [' Beyoncé', 'beyoncé', '', 'Jack  White'],
        track: 3,
        genres: ['Pop'],
      }),
    ).toEqual({
      ok: true,
      fields: { title: 'Lemonade', albumArtists: ['Beyoncé', 'Jack White'], genres: ['Pop'] },
    });
  });

  it('names the first field that fails', () => {
    expect(cleanFields('song', { title: '  ' })).toEqual({ ok: false, field: 'title' });
    expect(cleanFields('song', { title: 'x', year: 99 })).toEqual({ ok: false, field: 'year' });
    expect(cleanFields('song', { title: 'x', track: 0 })).toEqual({ ok: false, field: 'track' });
    expect(cleanFields('song', { title: 'x', disc: Number.NaN })).toEqual({
      ok: false,
      field: 'disc',
    });
    expect(cleanFields('song', { title: 'x', track: null, album: '' })).toEqual({
      ok: true,
      fields: { title: 'x', track: null, album: '' },
    });
  });

  it('parses typed numbers', () => {
    expect(parseNumber('')).toBeNull();
    expect(parseNumber(' 12 ')).toBe(12);
    expect(parseNumber('1.5')).toBeNaN();
    expect(parseNumber('12345')).toBeNaN();
  });
});

describe('multi-song edit', () => {
  const songs = [
    viewOf(halo({ Id: 's1', IndexNumber: 5, ParentIndexNumber: 1 }), 'song'),
    viewOf(halo({ Id: 's2', IndexNumber: 1, ParentIndexNumber: 1 }), 'song'),
    viewOf(halo({ Id: 's3', IndexNumber: 9, ParentIndexNumber: 2 }), 'song'),
    viewOf(halo({ Id: 's4', IndexNumber: null, ParentIndexNumber: null }), 'song'),
  ];

  it('renumbers per disc in the order given', () => {
    expect([...renumber([{ id: 'a' }, { id: 'b', disc: 2 }, { id: 'c', disc: 1 }])]).toEqual([
      ['a', 1],
      ['b', 1],
      ['c', 2],
    ]);
  });

  it('plans only the songs and fields that change', () => {
    const plan = planBulk(songs, { year: 2008, genres: ['Pop', 'Soul'] }, ['s2', 's1', 's3', 's4']);
    expect(plan.get('s1')).toEqual({ genres: ['Pop', 'Soul'], track: 2 });
    expect(plan.get('s2')).toEqual({ genres: ['Pop', 'Soul'] });
    expect(plan.get('s3')).toEqual({ genres: ['Pop', 'Soul'], track: 1 });
    expect(plan.get('s4')).toEqual({ genres: ['Pop', 'Soul'], track: 3 });
    expect(planBulk(songs, { year: 2008 }).size).toBe(0);
    expect(planBulk(songs, { albumArtists: ['Beyoncé'] }).size).toBe(0);
    expect(planBulk(songs, { albumArtists: ['B'] }).get('s1')).toEqual({ albumArtists: ['B'] });
  });

  it('gives the album item the album-wide values', () => {
    expect(albumPart({ year: null, genres: ['Pop'] })).toEqual({ year: null, genres: ['Pop'] });
    expect(albumPart({})).toEqual({});
  });

  it('lists the changed fields', () => {
    expect(changedFields({ title: 'a', genres: ['x'] }, { title: 'a', genres: ['y'] })).toEqual([
      'genres',
    ]);
    expect(changedFields({ year: null }, { year: undefined as unknown as null })).toEqual([]);
  });
});

describe('shapes and covers', () => {
  it('parses what the hub answers', () => {
    const view = viewOf(halo(), 'song');
    expect(EditResult.parse({ undoId: 'u1', items: [view] }).items[0]?.id).toBe('song-halo');
    expect(
      AlbumEditView.parse({ album: viewOf(halo(), 'album'), songs: [view] }).songs,
    ).toHaveLength(1);
  });

  it('allows covers only from the Cover Art Archive and Deezer over https', () => {
    expect(isCoverUrl('https://coverartarchive.org/release-group/x/front-500')).toBe(true);
    expect(isCoverUrl('https://ia800.us.archive.org/1/items/x.jpg')).toBe(true);
    expect(isCoverUrl('https://cdn-images.dzcdn.net/images/cover/a/500x500.jpg')).toBe(true);
    expect(isCoverUrl('http://coverartarchive.org/x')).toBe(false);
    expect(isCoverUrl('https://evil.example/coverartarchive.org')).toBe(false);
    expect(isCoverUrl('https://user@coverartarchive.org/x')).toBe(false);
    expect(isCoverUrl('https://coverartarchive.org:8443/x')).toBe(false);
    expect(isCoverUrl('https://192.168.1.10/x.jpg')).toBe(false);
    expect(isCoverUrl('not a url')).toBe(false);
  });
});
