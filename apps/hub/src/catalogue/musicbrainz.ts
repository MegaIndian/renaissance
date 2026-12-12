/**
 * MusicBrainz web service: recordings, release groups and artists by search, releases by id.
 * One request a second with a User-Agent that names the app and a contact, as MusicBrainz asks.
 */
import { HttpError, httpJson, sleep } from '../http.js';
import type { Fetch } from '../http.js';
import { contentTokens, looksLikeSentence, luceneEscape } from '../text.js';
import { createRateLimiter } from './rate-limiter.js';
import type { RateLimiter, ScheduleOptions } from './rate-limiter.js';

export const MUSICBRAINZ_URL = 'https://musicbrainz.org/ws/2';

export interface MbArtistCredit {
  name: string;
  /** " feat. ", " & ": what joins this credit to the next one. */
  joinphrase?: string;
  artist: { id: string; name: string };
}
export interface MbReleaseGroupRef {
  id: string;
  title: string;
  'primary-type'?: string;
  'secondary-types'?: string[];
  'first-release-date'?: string;
}
export interface MbReleaseRef {
  id: string;
  title: string;
  status?: string;
  date?: string;
  country?: string;
  'release-group'?: MbReleaseGroupRef;
  'track-count'?: number;
  media?: {
    format?: string;
    'track-count'?: number;
    tracks?: {
      id: string;
      number: string;
      title: string;
      length?: number;
      recording?: { id: string; title: string; length?: number };
    }[];
  }[];
}
export interface MbRecording {
  id: string;
  title: string;
  /** "live, 1999", "remix", "instrumental": MusicBrainz's own note on which version this is. */
  disambiguation?: string;
  length?: number;
  'artist-credit'?: MbArtistCredit[];
  releases?: MbReleaseRef[];
  'first-release-date'?: string;
  video?: boolean;
}
export interface MbReleaseGroup {
  id: string;
  title: string;
  'primary-type'?: string;
  'secondary-types'?: string[];
  'first-release-date'?: string;
  'artist-credit'?: MbArtistCredit[];
}
export interface MbArtist {
  id: string;
  name: string;
  disambiguation?: string;
  type?: string;
  score?: number;
}
export interface MbTag {
  name: string;
  count?: number;
}
export interface MbRelease extends MbReleaseRef {
  'artist-credit'?: MbArtistCredit[];
}
/** A link from an entity to a page elsewhere (`wikidata`, `wikipedia`, `official homepage`). */
export interface MbUrlRelation {
  type: string;
  url?: { resource: string };
}
/** A release group with what "About this album" reads (F81). */
export interface MbReleaseGroupAbout extends MbReleaseGroup {
  disambiguation?: string;
  genres?: MbTag[];
  tags?: MbTag[];
  relations?: MbUrlRelation[];
}
/** One edition in a release group, with its labels and media (F81's tracklist notes). */
export interface MbReleaseEdition {
  id: string;
  title: string;
  status?: string;
  date?: string;
  country?: string;
  'label-info'?: { label?: { name: string } | null }[];
  media?: { format?: string | null; 'track-count'?: number }[];
}
/** An artist with what "About" reads (F81). */
export interface MbArtistAbout extends MbArtist {
  country?: string;
  area?: { name: string } | null;
  'life-span'?: { begin?: string | null; end?: string | null; ended?: boolean | null };
  genres?: MbTag[];
  tags?: MbTag[];
  relations?: MbUrlRelation[];
}

/** A MusicBrainz id: a lower-case UUID. */
export const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function userAgent(version: string, contact: string | undefined): string {
  return `Renaissance/${version} (${contact ?? 'https://github.com/MegaIndian/renaissance'})`;
}

export function musicBrainzClient(options: {
  version: string;
  contact: string | undefined;
  fetch?: Fetch;
  limiter?: RateLimiter;
  baseUrl?: string;
  sleep?: (ms: number) => Promise<void>;
}) {
  const doFetch = options.fetch ?? fetch;
  const limiter = options.limiter ?? createRateLimiter(1_000);
  const base = options.baseUrl ?? MUSICBRAINZ_URL;
  const wait = options.sleep ?? sleep;
  const headers = { 'user-agent': userAgent(options.version, options.contact) };

  function get<T>(
    path: string,
    params: Record<string, string>,
    who: Omit<ScheduleOptions, 'key'> = {},
  ): Promise<T> {
    const url = new URL(`${base}/${path}`);
    url.searchParams.set('fmt', 'json');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    // MusicBrainz answers 503 when a client is over its share; wait and try again, twice.
    // Identical URLs in flight share one call; see the limiter for the queue rules.
    return limiter.schedule(
      async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            const res = await httpJson<T>(
              'musicbrainz',
              url.toString(),
              { headers, timeoutMs: 12_000 },
              doFetch,
            );
            return res.body;
          } catch (error) {
            const retry = error instanceof HttpError && error.status === 503 && attempt < 2;
            if (!retry) throw error;
            await wait(2_000 * (attempt + 1));
          }
        }
      },
      { ...who, key: url.toString() },
    );
  }

  return {
    async searchRecordings(
      query: string,
      limit = 10,
      who: Omit<ScheduleOptions, 'key'> = {},
    ): Promise<MbRecording[]> {
      const body = await get<{ recordings?: MbRecording[] }>(
        'recording',
        { query, limit: String(limit) },
        who,
      );
      return body.recordings ?? [];
    },
    async searchReleaseGroups(
      query: string,
      limit = 8,
      who: Omit<ScheduleOptions, 'key'> = {},
    ): Promise<MbReleaseGroup[]> {
      const body = await get<{ 'release-groups'?: MbReleaseGroup[] }>(
        'release-group',
        { query, limit: String(limit) },
        who,
      );
      return body['release-groups'] ?? [];
    },
    async searchArtists(query: string, limit = 5): Promise<MbArtist[]> {
      const body = await get<{ artists?: MbArtist[] }>('artist', { query, limit: String(limit) });
      return body.artists ?? [];
    },
    /** A release with its media and tracks, for the import mapping (the pipeline's lane). */
    release(id: string, who: Omit<ScheduleOptions, 'key'> = { vital: true }): Promise<MbRelease> {
      return get<MbRelease>(
        `release/${id}`,
        { inc: 'recordings+artist-credits+release-groups' },
        who,
      );
    },
    /**
     * Listener tags and genres on a recording or an artist, with their vote counts (mood tags,
     * F77). The tagger asks one at a time, so a search waits behind at most one of these. The id
     * comes from file tags, so anything but a MusicBrainz id is refused before it reaches the URL.
     */
    async tags(kind: 'recording' | 'artist', id: string): Promise<MbTag[]> {
      if (!MBID.test(id)) throw new Error('not a MusicBrainz id');
      const body = await get<{ tags?: MbTag[]; genres?: MbTag[] }>(`${kind}/${id}`, {
        inc: 'tags+genres',
      });
      const out = new Map<string, number>();
      for (const t of [...(body.tags ?? []), ...(body.genres ?? [])])
        out.set(t.name.toLowerCase(), Math.max(out.get(t.name.toLowerCase()) ?? 0, t.count ?? 1));
      return [...out].map(([name, count]) => ({ name, count }));
    },
    /**
     * "About this album" (F81): the release group with its genres, tags and links, then up to 25
     * official editions with their labels and media. Two calls through the same one-a-second line;
     * a `patient` caller waits behind the typing.
     */
    async releaseGroupAbout(
      id: string,
      who: Omit<ScheduleOptions, 'key'> = {},
    ): Promise<{ group: MbReleaseGroupAbout; editions: MbReleaseEdition[]; editionCount: number }> {
      if (!MBID.test(id)) throw new Error('not a MusicBrainz id');
      const group = await get<MbReleaseGroupAbout>(
        `release-group/${id}`,
        { inc: 'artist-credits+genres+tags+url-rels' },
        who,
      );
      const browse = await get<{ releases?: MbReleaseEdition[]; 'release-count'?: number }>(
        'release',
        { 'release-group': id, status: 'official', inc: 'labels+media', limit: '25' },
        who,
      );
      const editions = browse.releases ?? [];
      return { group, editions, editionCount: browse['release-count'] ?? editions.length };
    },
    /** "About" an artist (F81): type, area, life span, genres and links. */
    artistAbout(id: string, who: Omit<ScheduleOptions, 'key'> = {}): Promise<MbArtistAbout> {
      if (!MBID.test(id)) return Promise.reject(new Error('not a MusicBrainz id'));
      return get<MbArtistAbout>(`artist/${id}`, { inc: 'genres+tags+url-rels' }, who);
    },
    recording(id: string): Promise<MbRecording> {
      return get<MbRecording>(`recording/${id}`, { inc: 'artist-credits+releases+release-groups' });
    },
  };
}
export type MusicBrainzClient = ReturnType<typeof musicBrainzClient>;

/** `recording:"title" AND artist:"artist"` when both are known, else the words as typed. */
export function recordingQuery(title: string, artist?: string): string {
  const t = luceneEscape(title.trim());
  if (!artist) return t;
  return `recording:"${t}" AND artist:"${luceneEscape(artist.trim())}"`;
}

/** Fielded clauses carry this weight over the plain words, so the song by the artist typed comes first. */
export const FIELDED_BOOST = 3;
/** Splits are tried for two to six words; more is a sentence, not a title and an artist. */
export const FIELDED_MAX_WORDS = 6;

/**
 * The full search's recording query: the words as typed, OR every way they split into a title and
 * an artist as a fielded clause (`recording:"fireman" AND artist:"lil wayne"`, boosted), both
 * orders. MusicBrainz's plain search lists songs that merely contain the words ("Lil Wayne
 * Fireman" by DJ Symphony, ten mixtapes titled "Lil Wayne") ahead of the song by the artist, and
 * the fielded clause is how the pipeline's own lookup finds it; here nobody knows where the words
 * split, so every split is asked at once in one request. A sentence is sent as it is.
 */
export function fullSearchQuery(query: string): string {
  const words = query.trim().split(/\s+/).filter(Boolean);
  const plain = luceneEscape(words.join(' '));
  if (words.length < 2 || words.length > FIELDED_MAX_WORDS || looksLikeSentence(query))
    return plain;
  const clauses = new Set<string>();
  const splits = (list: readonly string[]): void => {
    for (let i = 1; i < list.length; i++) {
      const head = list.slice(0, i).join(' ');
      const tail = list.slice(i).join(' ');
      clauses.add(`(${recordingQuery(head, tail)})^${FIELDED_BOOST}`);
      clauses.add(`(${recordingQuery(tail, head)})^${FIELDED_BOOST}`);
    }
  };
  splits(words);
  // Without the connectors as well ("fireman by lil wayne"): a title keeps its own articles in
  // the first set, and the artist is found past a "by" in the second.
  const content = contentTokens(query);
  if (content.length >= 2 && content.length < words.length) splits(content);
  return `(${plain}) OR ${[...clauses].join(' OR ')}`;
}

export function releaseGroupQuery(title: string, artist?: string): string {
  const t = luceneEscape(title.trim());
  if (!artist) return t;
  return `releasegroup:"${t}" AND artist:"${luceneEscape(artist.trim())}"`;
}
