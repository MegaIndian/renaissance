import type { Album } from '@renaissance/core';

/**
 * An artist's own releases split the way web's Artist page splits them: more than six songs is an
 * album, six or fewer a single or EP. Singles and EPs get their own section only when the artist
 * also has full albums; otherwise every release is listed under Albums, so a lone 4-song record is
 * not called a single.
 */
export function splitDiscography(albums: Album[]): { albums: Album[]; singles: Album[] } {
  const full = albums.filter((a) => (a.trackCount ?? 0) > 6);
  const singles = albums.filter((a) => (a.trackCount ?? 0) <= 6);
  return full.length && singles.length ? { albums: full, singles } : { albums, singles: [] };
}
