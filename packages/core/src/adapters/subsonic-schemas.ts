/**
 * The parts of Subsonic (1.16.1) and OpenSubsonic JSON answers Renaissance reads. Every field is
 * nullish: Navidrome, Gonic and LMS each leave out different ones, and an absent field must never
 * fail a whole page. Unknown fields are dropped.
 */
import { z } from 'zod';

const str = z.string().nullish();
const num = z.number().nullish();
const bool = z.boolean().nullish();
const named = z.object({ id: z.coerce.string(), name: z.string().nullish() });

/** Subsonic ids are strings, but some servers (older Gonic) send numbers: both are taken. */
const id = z.coerce.string();

export const SsError = z.object({ code: z.number(), message: str });

export const SsChild = z.object({
  id,
  title: str,
  album: str,
  albumId: z.coerce.string().nullish(),
  artist: str,
  artistId: z.coerce.string().nullish(),
  /** OpenSubsonic: every credited artist with its id. */
  artists: z.array(named).nullish(),
  displayAlbumArtist: str,
  track: num,
  discNumber: num,
  year: num,
  genre: str,
  genres: z.array(z.object({ name: z.string() })).nullish(),
  coverArt: z.coerce.string().nullish(),
  suffix: str,
  contentType: str,
  duration: num,
  /** kbps. */
  bitRate: num,
  /** OpenSubsonic, Hz. */
  samplingRate: num,
  playCount: num,
  created: str,
  starred: str,
  /** OpenSubsonic: the last play, any client. */
  played: str,
  isDir: bool,
  type: str,
});
export type SsChild = z.infer<typeof SsChild>;

export const SsAlbum = z.object({
  id,
  name: str,
  title: str,
  artist: str,
  artistId: z.coerce.string().nullish(),
  artists: z.array(named).nullish(),
  coverArt: z.coerce.string().nullish(),
  songCount: num,
  duration: num,
  playCount: num,
  created: str,
  starred: str,
  played: str,
  year: num,
  genre: str,
  genres: z.array(z.object({ name: z.string() })).nullish(),
  song: z.array(SsChild).nullish(),
});
export type SsAlbum = z.infer<typeof SsAlbum>;

export const SsArtist = z.object({
  id,
  name: str,
  coverArt: z.coerce.string().nullish(),
  albumCount: num,
  starred: str,
  album: z.array(SsAlbum).nullish(),
});
export type SsArtist = z.infer<typeof SsArtist>;

export const SsPlaylist = z.object({
  id,
  name: str,
  songCount: num,
  duration: num,
  created: str,
  changed: str,
  coverArt: z.coerce.string().nullish(),
  owner: str,
  public: bool,
  entry: z.array(SsChild).nullish(),
});
export type SsPlaylist = z.infer<typeof SsPlaylist>;

export const SsStructuredLyrics = z.object({
  lang: str,
  synced: z.boolean(),
  offset: num,
  line: z.array(z.object({ start: num, value: z.string() })).nullish(),
});

/** The envelope every answer comes in; each endpoint reads its own key from it. */
export const SsEnvelope = z.object({
  'subsonic-response': z.looseObject({
    status: z.string(),
    version: str,
    type: str,
    serverVersion: str,
    openSubsonic: bool,
    error: SsError.nullish(),
  }),
});

export const SsArtists = z.object({
  artists: z
    .object({ index: z.array(z.object({ artist: z.array(SsArtist).nullish() })).nullish() })
    .nullish(),
});
export const SsArtistOne = z.object({ artist: SsArtist });
export const SsArtistInfo = z.object({
  artistInfo2: z.object({ biography: str, similarArtist: z.array(SsArtist).nullish() }).nullish(),
});
export const SsAlbumList = z.object({
  albumList2: z.object({ album: z.array(SsAlbum).nullish() }).nullish(),
});
export const SsAlbumOne = z.object({ album: SsAlbum });
export const SsSongOne = z.object({ song: SsChild });
export const SsSongs = z.object({
  songsByGenre: z.object({ song: z.array(SsChild).nullish() }).nullish(),
  randomSongs: z.object({ song: z.array(SsChild).nullish() }).nullish(),
  similarSongs: z.object({ song: z.array(SsChild).nullish() }).nullish(),
});
export const SsSearch = z.object({
  searchResult3: z
    .object({
      artist: z.array(SsArtist).nullish(),
      album: z.array(SsAlbum).nullish(),
      song: z.array(SsChild).nullish(),
    })
    .nullish(),
});
export const SsStarred = z.object({
  starred2: z
    .object({
      artist: z.array(SsArtist).nullish(),
      album: z.array(SsAlbum).nullish(),
      song: z.array(SsChild).nullish(),
    })
    .nullish(),
});
export const SsPlaylists = z.object({
  playlists: z.object({ playlist: z.array(SsPlaylist).nullish() }).nullish(),
});
export const SsPlaylistOne = z.object({ playlist: SsPlaylist });
export const SsPlaylistMaybe = z.object({ playlist: SsPlaylist.nullish() });
export const SsGenres = z.object({
  genres: z.object({ genre: z.array(z.object({ value: z.string() })).nullish() }).nullish(),
});
export const SsLyricsList = z.object({
  lyricsList: z.object({ structuredLyrics: z.array(SsStructuredLyrics).nullish() }).nullish(),
});
export const SsLyrics = z.object({ lyrics: z.object({ value: str }).nullish() });
export const SsExtensions = z.object({
  openSubsonicExtensions: z
    .array(z.object({ name: z.string(), versions: z.array(z.number()).nullish() }))
    .nullish(),
});
export const SsScanStatus = z.object({ scanStatus: z.object({ count: num }).nullish() });
export const SsTokenInfo = z.object({ tokenInfo: z.object({ username: z.string() }).nullish() });
export const SsUser = z.object({ user: z.object({ username: z.string() }).nullish() });
