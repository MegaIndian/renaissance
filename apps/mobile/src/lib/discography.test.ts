import type { Album } from '@renaissance/core';

import { splitDiscography } from './discography';

const album = (id: string, trackCount?: number) => ({ id, title: id, trackCount }) as Album;

describe('splitDiscography', () => {
  it('a 4-song record of an artist with no full albums is listed as an album', () => {
    const ep = album('ep', 4);
    expect(splitDiscography([ep])).toEqual({ albums: [ep], singles: [] });
  });

  it('with full albums too, six songs or fewer go under Singles and EPs', () => {
    const lp = album('lp', 12);
    const six = album('six', 6);
    const unknown = album('unknown');
    expect(splitDiscography([lp, six, unknown])).toEqual({ albums: [lp], singles: [six, unknown] });
  });

  it('only full albums: no singles section', () => {
    const a = album('a', 10);
    const b = album('b', 7);
    expect(splitDiscography([a, b])).toEqual({ albums: [a, b], singles: [] });
  });
});
