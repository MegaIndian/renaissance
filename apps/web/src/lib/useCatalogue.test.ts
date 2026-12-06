import { LibraryIndex, buildSnapshot } from '@renaissance/core';
import type { CatalogueSearch } from '@renaissance/core';
import { describe, expect, it } from 'vitest';

import { tracks } from '../test/fakes';
import { markLibrary } from './useCatalogue';

describe('markLibrary', () => {
  it('marks the rows this browser already holds, library songs first, without asking the hub', () => {
    const index = new LibraryIndex(buildSnapshot(tracks, [], [], [], null));
    const answer: CatalogueSearch = {
      query: 'carefree',
      songs: [
        { id: 'dz:1', title: 'Carefree (Remix)', artist: 'Kevin MacLeod' },
        { id: 'dz:2', title: 'Carefree', artist: 'Kevin MacLeod' },
        { id: 'dz:3', title: 'Carefree', artist: 'Someone Else' },
        // A band named after the artist is not the artist.
        { id: 'dz:4', title: 'Carefree', artist: 'The Kevin MacLeod Band' },
        // A featured credit is still the artist's song.
        { id: 'dz:5', title: 'Carefree', artist: 'Kevin MacLeod feat. Someone' },
      ],
      albums: [],
      artists: [],
      cached: false,
    };
    const marked = markLibrary(answer, index);
    expect(marked.songs.map((s) => [s.id, s.libraryId])).toEqual([
      ['dz:2', 't2'],
      ['dz:5', 't2'],
      ['dz:1', undefined],
      ['dz:3', undefined],
      ['dz:4', undefined],
    ]);
  });
});
