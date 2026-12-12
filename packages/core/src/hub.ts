/**
 * Shapes shared between the hub and the apps for the one search box (F61; ADR 0006, 0007 and 0009). The hub validates with these on
 * the way in and the apps validate with them on the way out, so one change here changes both.
 */
import { z } from 'zod';

import { normalize } from './search';

/** Longest title, artist, album, rule or name the hub accepts. */
export const HUB_MAX_TEXT = 200;

const text = z.string().trim().min(1).max(HUB_MAX_TEXT);

// Profiles: who the hub answers for a Jellyfin token

export const ProfileRole = z.enum(['admin', 'member']);
export type ProfileRole = z.infer<typeof ProfileRole>;

export const Profile = z.object({
  /** The Jellyfin user id. */
  id: z.string().min(1),
  name: z.string().min(1),
  role: ProfileRole,
  mode: z.enum(['simple', 'advanced']),
  language: z.enum(['en', 'gu']),
});
export type Profile = z.infer<typeof Profile>;

// Catalogue (F61)

export const CatalogueSong = z.object({
  /**
   * `mb:recording:<mbid>` for a MusicBrainz row, `dz:track:<id>` for a Deezer row the typeahead
   * answered before MusicBrainz could; stable across searches so the apps can key on it.
   */
  id: z.string().min(1),
  /** Absent on a Deezer row: the hub resolves it from the title and artist when the song is requested. */
  recordingId: z.uuid().optional(),
  title: z.string().min(1),
  artist: z.string().min(1),
  artistId: z.uuid().optional(),
  album: z.string().optional(),
  releaseGroupId: z.uuid().optional(),
  releaseId: z.uuid().optional(),
  /** Seconds, from MusicBrainz. */
  duration: z.number().nonnegative().optional(),
  year: z.number().int().optional(),
  art: z.url().optional(),
  /** Deezer's 30-second MP3 preview. */
  preview: z.url().optional(),
  /** Set when the hub found the same song in Jellyfin's library. */
  libraryId: z.string().optional(),
});
export type CatalogueSong = z.infer<typeof CatalogueSong>;

export const CatalogueArtist = z.object({
  id: z.string().min(1),
  artistId: z.uuid().optional(),
  name: z.string().min(1),
  disambiguation: z.string().optional(),
  art: z.url().optional(),
});
export type CatalogueArtist = z.infer<typeof CatalogueArtist>;

export const CatalogueAlbum = z.object({
  id: z.string().min(1),
  releaseGroupId: z.uuid().optional(),
  title: z.string().min(1),
  artist: z.string().min(1),
  artistId: z.uuid().optional(),
  type: z.string().optional(),
  year: z.number().int().optional(),
  art: z.url().optional(),
  libraryId: z.string().optional(),
});
export type CatalogueAlbum = z.infer<typeof CatalogueAlbum>;

export const CatalogueSearch = z.object({
  query: z.string(),
  songs: z.array(CatalogueSong),
  artists: z.array(CatalogueArtist),
  albums: z.array(CatalogueAlbum),
  /** True when the whole answer came from the hub's cache. */
  cached: z.boolean(),
  /**
   * True when MusicBrainz was not asked (the typeahead never waits for its one request a second):
   * the rows come from Deezer and the cache, and their ids are resolved when something is added.
   */
  partial: z.boolean().optional(),
  /**
   * True when a song row is the title and artist typed with no version word added. False means
   * every row is some other take, a cover or another song: the apps then offer no primary Add.
   * Absent on answers cached before the flag existed.
   */
  exact: z.boolean().optional(),
  /**
   * True when the full search (MusicBrainz) is still running for these words and the owner's
   * event stream will carry its answer as a `catalogue` event: the rows shown are provisional.
   */
  pending: z.boolean().optional(),
  /**
   * True when MusicBrainz was busy or down and the rows are Deezer's alone, none of them the song
   * typed: "the catalogue is busy, these are other versions".
   */
  busy: z.boolean().optional(),
});
export type CatalogueSearch = z.infer<typeof CatalogueSearch>;

// Requests (F61)

export const RequestKind = z.enum(['track', 'album']);
export type RequestKind = z.infer<typeof RequestKind>;

export const RequestStatus = z.enum([
  'requested',
  'finding',
  'downloading',
  'importing',
  'ready',
  'failed',
  /** Stopped by the person who asked (or an admin): no reason, no retry. */
  'cancelled',
]);
export type RequestStatus = z.infer<typeof RequestStatus>;

/**
 * What is happening, in a shape the apps can word (DESIGN.md rule 9): a single reports a
 * percentage with an estimate from its transfer rate, an album reports songs with files.
 */
export const RequestProgress = z.object({
  unit: z.enum(['songs', 'percent']),
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  etaSeconds: z.number().int().nonnegative().optional(),
});
export type RequestProgress = z.infer<typeof RequestProgress>;

export const NewRequest = z.object({
  kind: RequestKind,
  title: text,
  artist: text,
  album: text.optional(),
  recordingId: z.uuid().optional(),
  releaseGroupId: z.uuid().optional(),
  releaseId: z.uuid().optional(),
  artistId: z.uuid().optional(),
  /** Seconds, from the catalogue; the ranking step wants the file within 3 s of it. */
  duration: z.number().nonnegative().optional(),
});
export type NewRequest = z.infer<typeof NewRequest>;

/** One line per pipeline step, so a failed request can say what happened. */
export const RequestStep = z.object({
  at: z.iso.datetime(),
  status: RequestStatus,
  /** Machine-readable reason (`no_results`, `download_failed`, ...); absent on plain progress. */
  reason: z.string().optional(),
  detail: z.string().optional(),
});
export type RequestStep = z.infer<typeof RequestStep>;

export const MusicRequest = NewRequest.extend({
  id: z.uuid(),
  requestedBy: z.string().min(1),
  requestedByName: z.string().min(1),
  status: RequestStatus,
  reason: z.string().optional(),
  detail: z.string().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  progress: RequestProgress.optional(),
  /** The Soulseek path of the file that was downloaded; a retry imports it without a new download. */
  sourceFile: z.string().optional(),
  /**
   * What the catalogue matched when it differs from what was typed (a Deezer row resolved to a
   * MusicBrainz recording with another spelling or credit): the song that will actually arrive.
   */
  matched: z
    .object({
      title: z.string().min(1),
      artist: z.string().min(1),
      /** The release the file will be filed under, when it is not the album that was asked for. */
      album: z.string().min(1).optional(),
    })
    .optional(),
  /** When the request last entered `requested`: a retry sets it again, and the album deadline runs from it. */
  requestedAt: z.iso.datetime().optional(),
  /** Profiles who asked for the same thing while it was on its way; they get Ready and the item too. */
  watchers: z.array(z.string().min(1)).optional(),
  steps: z.array(RequestStep),
  /**
   * Set on a song Discover fetched in the background (F88): `discover` until someone plays,
   * favourites or lists it (`discover-kept`). Absent on a person's own ask. The Requests tab
   * leaves these out.
   */
  origin: z.enum(['discover', 'discover-kept']).optional(),
});
export type MusicRequest = z.infer<typeof MusicRequest>;

/**
 * What `POST /requests` answers when someone in the house is already fetching the same song or
 * album: the running request, and the caller is now one of its watchers.
 */
export const AlreadyRequested = z.object({
  alreadyRequested: z.literal(true),
  request: MusicRequest,
});
export type AlreadyRequested = z.infer<typeof AlreadyRequested>;

// Collection entries (F61 answers one; the collection itself is F86)

export const CollectionSource = z.enum(['request', 'add', 'import', 'favourite']);
export type CollectionSource = z.infer<typeof CollectionSource>;

export const CollectionItem = z.object({
  id: z.number().int(),
  profile: z.string().min(1),
  /** Jellyfin item id when the item is on the server, otherwise the catalogue id. */
  item: z.string().min(1),
  kind: RequestKind,
  title: z.string().min(1),
  artist: z.string().min(1),
  album: z.string().optional(),
  addedBy: z.string().min(1),
  addedAt: z.iso.datetime(),
  source: CollectionSource,
});
export type CollectionItem = z.infer<typeof CollectionItem>;

/** What `POST /requests` answers when the song is already on the server (F86). */
export const AlreadyHere = z.object({
  alreadyHere: z.literal(true),
  item: CollectionItem,
});
export type AlreadyHere = z.infer<typeof AlreadyHere>;

// Discover (F88): songs not in the library, picked song by song from the ones played and kept most

/** "Lil Tjay feat. 6LACK", "Drake & Future": the first named artist is the one that counts. */
export function primaryArtist(name: string): string {
  // No `\s*` around the separators: trimming the first part gives the same answer in linear time
  // (CodeQL: a name of many spaces made the old pattern slow).
  return (name.split(/,|&|\bx\b|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b/i)[0] ?? name).trim();
}

/** "Halo (feat. X)", "Halo - Remastered 2011", "Halo [Radio Edit]": the song's own name, "Halo". */
export function songTitle(title: string): string {
  // Linear patterns only (CodeQL): bracket contents capped at 120 characters, the " - suffix" found
  // with lastIndexOf instead of a pattern.
  const bare = title
    .replace(
      /[([](?:feat|ft|with|prod|radio edit|album version|explicit|clean|remaster)[^)\]]{0,120}[)\]]/gi,
      '',
    )
    .trim();
  const dash = bare.lastIndexOf(' - ');
  if (dash > 0) {
    const suffix = bare
      .slice(dash + 3)
      .trim()
      .toLowerCase();
    if (
      suffix.includes('remaster') ||
      ['radio edit', 'album version', 'explicit', 'clean'].includes(suffix)
    )
      return bare.slice(0, dash).trim();
  }
  return bare.replace(/ {2,}/g, ' ');
}

/** The key two songs are the same song by: the song's own name and its first artist. */
export function songKey(title: string, artist: string): string {
  return `${normalize(songTitle(title))}|${normalize(primaryArtist(artist))}`;
}

/**
 * Vibes (Sahil, 2026-12-06: "I don't want it to get stuck on one genre ... go from rap to EDM"):
 * a vibe turns the whole Discover tab to one kind of music. Each draws on Deezer's hand-made genre
 * stations (`radio/{id}/tracks`, no key), which stay on genre far better than its genre charts;
 * the station numbers are in `discover-vibes.ts`, which only the hub reads.
 */
export const DISCOVER_VIBE_IDS = [
  'rap',
  'edm',
  'house',
  'rnb',
  'pop',
  'latin',
  'rock',
  'indie',
  'country',
  'throwback',
  'chill',
  'soul',
  'jazz',
  'reggae',
  'metal',
] as const;
export type DiscoverVibeId = (typeof DISCOVER_VIBE_IDS)[number];
export const DiscoverVibe = z.enum(DISCOVER_VIBE_IDS);

export const DiscoverSeed = z.object({ title: text, artist: text });
export type DiscoverSeed = z.infer<typeof DiscoverSeed>;

/** What the app tells the hub: the songs it plays or keeps most, and every song it has. */
export const DiscoverInput = z.object({
  /** The songs the profile plays or keeps most, most first (one per artist). */
  songs: z.array(DiscoverSeed).max(12),
  /** `songKey` of every song in the library (and asked for), so the hub leaves them out. */
  have: z.array(z.string().max(2 * HUB_MAX_TEXT)).max(20_000),
  /** True asks past the hub's cache (the Refresh button). */
  refresh: z.boolean().optional(),
  /**
   * True for a one-off ask (the session mood's row): the hub neither keeps these seeds for the
   * weekly refresh nor fetches the answer's songs in the background.
   */
  transient: z.boolean().optional(),
  /**
   * A vibe turns the answer to that kind of music: songs from its stations (those near the profile's
   * own songs first), new releases from their artists, no chart. Never kept as the weekly seeds and
   * never fetched in the background, so trying a vibe adds nothing to the library by itself.
   */
  vibe: DiscoverVibe.optional(),
});
export type DiscoverInput = z.infer<typeof DiscoverInput>;

export const DiscoverPick = z.object({
  song: CatalogueSong,
  /**
   * The seed songs that lead to this one, strongest first: "Like Halo and Umbrella". Empty for a
   * vibe's song that none of the profile's songs lead to.
   */
  because: z.array(z.string().min(1)),
});
export type DiscoverPick = z.infer<typeof DiscoverPick>;

export const DiscoverRelease = z.object({
  album: z.string().min(1),
  artist: z.string().min(1),
  /** YYYY-MM-DD. */
  date: z.string().min(1),
  /** Deezer's record type: single, ep, album. */
  type: z.string().optional(),
  /** The release's most played song, the one row it is shown as. */
  song: CatalogueSong,
});
export type DiscoverRelease = z.infer<typeof DiscoverRelease>;

export const Discover = z.object({
  /** Songs like the seeds, best first; never grouped by artist. */
  songs: z.array(DiscoverPick),
  releases: z.array(DiscoverRelease),
  chart: z.array(CatalogueSong),
  /** The seed songs' titles, most first. */
  seeds: z.array(z.string()),
  /** The vibe the answer was built for; absent for the profile's own mix. */
  vibe: DiscoverVibe.optional(),
  generatedAt: z.iso.datetime(),
});
export type Discover = z.infer<typeof Discover>;

/** Hides a song from Discover for this profile, for good (a thumbs-down). */
export const DiscoverHide = z.object({
  /** `dz:track:<id>`. */
  id: z.string().min(1).max(64),
  name: text,
});
export type DiscoverHide = z.infer<typeof DiscoverHide>;

// Error log: problems the player and the hub hit, kept on the hub so they can be read later.

/** One problem the player saw (a sample or song that would not play, a failed call, a crash). */
export const ClientErrorEntry = z.object({
  at: z.iso.datetime(),
  /** What failed, short and stable: `sample`, `playback`, `request`, `crash`, `hub`. */
  kind: z.string().min(1).max(40),
  message: z.string().min(1).max(500),
  /** Anything that helps: the song, the URL without its query, the browser's error name. */
  detail: z.record(z.string(), z.unknown()).optional(),
});
export type ClientErrorEntry = z.infer<typeof ClientErrorEntry>;

export const ClientErrorReport = z.object({
  entries: z.array(ClientErrorEntry).min(1).max(25),
  /** The page the player was on and its build, once per report. */
  page: z.string().max(200).optional(),
  build: z.string().max(80).optional(),
  agent: z.string().max(300).optional(),
});
export type ClientErrorReport = z.infer<typeof ClientErrorReport>;

/** A logged problem as the hub keeps it: from the player (`web`) or the hub itself (`hub`). */
export const ErrorLogRow = z.object({
  id: z.number().int(),
  at: z.string(),
  source: z.enum(['web', 'hub']),
  level: z.enum(['warn', 'error']),
  kind: z.string(),
  message: z.string(),
  /** The profile's name for player rows; absent for the hub's own. */
  who: z.string().optional(),
  detail: z.record(z.string(), z.unknown()).optional(),
});
export type ErrorLogRow = z.infer<typeof ErrorLogRow>;

// Library hits (the hub's Jellyfin search)

export const LibraryHit = z.object({
  id: z.string().min(1),
  kind: z.enum(['track', 'album', 'artist']),
  title: z.string().min(1),
  artist: z.string().optional(),
  album: z.string().optional(),
  /** Seconds. */
  duration: z.number().nonnegative().optional(),
  imageId: z.string().optional(),
});
export type LibraryHit = z.infer<typeof LibraryHit>;

/** The deterministic layer: library hits for the words typed, before any model call. */
export const InstantResults = z.object({
  tracks: z.array(LibraryHit),
  albums: z.array(LibraryHit),
  artists: z.array(LibraryHit),
});
export type InstantResults = z.infer<typeof InstantResults>;

// Events (SSE)

export const HubEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('request'), request: MusicRequest }),
  z.object({ type: z.literal('ready'), request: MusicRequest }),
  /**
   * A full catalogue answer that arrived after the typeahead had to answer without the song by
   * the artist typed: the app shows it when `result.query` is still what the box holds.
   */
  z.object({ type: z.literal('catalogue'), result: CatalogueSearch }),
  z.object({ type: z.literal('ping'), at: z.iso.datetime() }),
]);
export type HubEvent = z.infer<typeof HubEvent>;

export const HubError = z.object({
  error: z.string(),
  message: z.string().optional(),
  issues: z.array(z.unknown()).optional(),
});
export type HubError = z.infer<typeof HubError>;

/**
 * A song title split into the song and the version named in brackets after it, so a narrow row
 * can show "Fireman" with "Chopped & Screwed" beside the artist instead of "Fireman (Chopp…":
 * `splitTitleVersion('Fireman (Chopped & Screwed)')` is `{ title: 'Fireman', version: 'Chopped &
 * Screwed' }`; a title with no such bracket, or nothing before it, has no `version`.
 */
export function splitTitleVersion(title: string): { title: string; version?: string } {
  const match = /^(.*\S)\s*[([]([^()[\]]+)[)\]]\s*$/.exec(title.trim());
  if (!match) return { title };
  return { title: match[1]!, version: match[2]!.trim() };
}

/**
 * Mood and energy tags (F77, website-first, 2026-12-06): the hub tags every library song from
 * MusicBrainz listener tags and Deezer's tempo and loudness, and the app reads them for the session
 * mood. Keyed by the Jellyfin item id.
 */
export const MOOD_WORDS = [
  'chill',
  'happy',
  'sad',
  'energetic',
  'romantic',
  'dark',
  'nostalgic',
] as const;
export const MoodWord = z.enum(MOOD_WORDS);
export type MoodWord = z.infer<typeof MoodWord>;

/** The tag fields the model can fill in (F77, model fill-in, ADR 0018). */
export const TAG_FIELDS = ['moods', 'energy', 'era', 'language', 'vocal', 'explicit'] as const;
export const TagField = z.enum(TAG_FIELDS);
export type TagField = z.infer<typeof TagField>;

export const SongTags = z.object({
  /** Strongest first; empty when no source said anything about the mood. */
  moods: z.array(MoodWord),
  /** 0 calm to 1 intense; null when unknown. */
  energy: z.number().min(0).max(1).nullable(),
  /** The decade the song comes from, as its first year ("1990" for the nineties). */
  era: z.number().int().min(1900).max(2100).optional(),
  /** The sung language as an ISO 639-1 code; absent for instrumentals and unknowns. */
  language: z.string().min(2).max(3).optional(),
  vocal: z.enum(['vocal', 'instrumental']).optional(),
  explicit: z.boolean().optional(),
  /**
   * Fields the model guessed (the Batch API fill-in, ADR 0018) rather than read from MusicBrainz or
   * Deezer. Advanced mode marks them; absent when every field came from the websites.
   */
  guessed: z.array(TagField).optional(),
});
export type SongTags = z.infer<typeof SongTags>;

export const TagsAnswer = z.object({
  tags: z.record(z.string(), SongTags),
  /** Songs looked at so far and songs in the library: the first run takes a few minutes. */
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type TagsAnswer = z.infer<typeof TagsAnswer>;

/**
 * `GET /tags/status` (admins): how far tagging got and what the model fill-in last did. `mode` is
 * `off` with no Anthropic key on the hub, `recorded` when it replays saved batch results (tests,
 * demos), `live` when it sends batches to Anthropic.
 */
export const TagStatus = z.object({
  mode: z.enum(['off', 'recorded', 'live']),
  /** Library songs, songs with any website tag, songs with a model guess, songs with neither. */
  total: z.number().int().nonnegative(),
  website: z.number().int().nonnegative(),
  guessed: z.number().int().nonnegative(),
  untagged: z.number().int().nonnegative(),
  /** New songs waiting for the next run. */
  queued: z.number().int().nonnegative(),
  running: z.boolean(),
  /** Spent this month and the monthly cap, in US dollars. */
  monthCostUsd: z.number().nonnegative(),
  monthCapUsd: z.number().nonnegative(),
  lastRun: z
    .object({
      at: z.string(),
      /** `off`, `capped` and `nothing` runs sent nothing. */
      outcome: z.enum(['off', 'capped', 'nothing', 'submitted', 'ended', 'failed']),
      sent: z.number().int().nonnegative(),
      stored: z.number().int().nonnegative(),
      malformed: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      missing: z.number().int().nonnegative(),
      costUsd: z.number().nonnegative(),
    })
    .nullable(),
});
export type TagStatus = z.infer<typeof TagStatus>;
