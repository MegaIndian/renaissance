/**
 * "From ListenBrainz" (F49): the mix the hub builds from a profile's ListenBrainz recommendations
 * and its Weekly Jams and Weekly Exploration playlists, the shapes the apps read, and the pure steps
 * that turn ListenBrainz's answers into songs. The hub fetches, matches against the library and
 * caches; nothing here calls ListenBrainz.
 *
 * ListenBrainz API: https://listenbrainz.readthedocs.io/en/latest/users/api/
 */
import { z } from 'zod';

import { songKey } from './hub';

/** Where a song in the mix came from, in the order the mix lists them. */
export const LB_MIX_SOURCES = ['weekly-jams', 'recommended', 'weekly-exploration'] as const;
export const LbMixSource = z.enum(LB_MIX_SOURCES);
export type LbMixSource = z.infer<typeof LbMixSource>;

/** The two generated playlists the mix reads, by ListenBrainz's `source_patch`. */
export const LB_PLAYLIST_SOURCES = ['weekly-jams', 'weekly-exploration'] as const;
export type LbPlaylistSource = (typeof LB_PLAYLIST_SOURCES)[number];

/** Recommendations the hub asks for: ListenBrainz ranks a few hundred, the top of them is enough. */
export const LB_RECOMMENDATION_COUNT = 100;
/** Simple mode shows the mix on Home only when this many of its songs are in the library. */
export const LB_SIMPLE_MIN_MATCHES = 10;
/** The Home row's length. */
export const LB_ROW_LENGTH = 12;

export const LbMixSong = z.object({
  recordingId: z.uuid().optional(),
  title: z.string().min(1),
  artist: z.string().min(1),
  album: z.string().optional(),
  /** Seconds. */
  duration: z.number().nonnegative().optional(),
  /** Cover Art Archive thumbnail, for a song the library does not have. */
  art: z.url().optional(),
  sources: LbMixSource.array().min(1),
  /** The library item the hub matched the song to. */
  libraryId: z.string().min(1).optional(),
});
export type LbMixSong = z.infer<typeof LbMixSong>;

export const LbMixPlaylist = z.object({
  source: LbMixSource,
  title: z.string().min(1),
  url: z.url(),
});
export type LbMixPlaylist = z.infer<typeof LbMixPlaylist>;

export const LbMix = z.object({
  /** The ListenBrainz account the mix was made for. */
  user: z.string().min(1),
  /** When the hub built this mix; it builds a new one a week later. */
  builtAt: z.iso.datetime(),
  playlists: LbMixPlaylist.array(),
  /** Songs on the server, in mix order, each with its `libraryId`. */
  inLibrary: LbMixSong.array(),
  /** Songs the server does not have, which the person can request. */
  missing: LbMixSong.array(),
});
export type LbMix = z.infer<typeof LbMix>;

/**
 * `GET /profiles/:profile/listenbrainz-mix`: the mix, or why there is none. `not_connected`: no
 * ListenBrainz in Settings, Scrobbling. `reconnect`: ListenBrainz no longer takes the token.
 */
export const LbMixAnswer = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), mix: LbMix }),
  z.object({ status: z.literal('not_connected') }),
  z.object({ status: z.literal('reconnect') }),
]);
export type LbMixAnswer = z.infer<typeof LbMixAnswer>;

/** The person's recommendations page on ListenBrainz, where the note on the mix links to. */
export function listenBrainzUserUrl(user: string, site = 'https://listenbrainz.org'): string {
  return `${site}/user/${encodeURIComponent(user)}/recommendations/`;
}

/**
 * Whether Home shows the mix, given how many of its songs the app can play now: in advanced mode
 * any, in simple mode only enough of them.
 */
export function showMixOnHome(mode: 'simple' | 'advanced', playable: number): boolean {
  if (playable <= 0) return false;
  return mode === 'advanced' || playable >= LB_SIMPLE_MIN_MATCHES;
}

/** A Cover Art Archive 250 px thumbnail, from the ids ListenBrainz gives with a recording. */
export function caaArt(releaseMbid: unknown, caaId: unknown): string | undefined {
  const release = z.uuid().safeParse(releaseMbid);
  const id = z
    .union([z.number().int().positive(), z.string().regex(/^\d{1,20}$/)])
    .safeParse(caaId);
  if (!release.success || !id.success) return undefined;
  return `https://coverartarchive.org/release/${release.data}/${String(id.data)}-250.jpg`;
}

/** The MBID in `https://musicbrainz.org/recording/<mbid>` (a string or a list of them), if any. */
export function recordingIdFrom(identifier: unknown): string | undefined {
  const list = Array.isArray(identifier) ? identifier : [identifier];
  for (const value of list) {
    if (typeof value !== 'string') continue;
    const marker = '/recording/';
    const at = value.indexOf(marker);
    if (at === -1) continue;
    const id = value.slice(at + marker.length).split(/[/?#]/)[0] ?? '';
    const parsed = z.uuid().safeParse(id.toLowerCase());
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

// ListenBrainz's answers, read loosely: a field it drops or renames loses that song, not the mix.

/** Each row of a list on its own: a row that does not parse is skipped, the rest are kept. */
function rows<T>(list: unknown, row: z.ZodType<T>): T[] {
  if (!Array.isArray(list)) return [];
  const out: T[] = [];
  for (const item of list) {
    const parsed = row.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

const RecommendationsBody = z.object({ payload: z.object({ mbids: z.unknown() }) });
const RecommendationRow = z.object({
  recording_mbid: z.string(),
  score: z.number().nullish().catch(undefined),
});

/** `GET /1/cf/recommendation/user/{user}/recording`: the recording ids, best first. */
export function recommendationIds(body: unknown): string[] {
  const parsed = RecommendationsBody.safeParse(body);
  if (!parsed.success) return [];
  const list = rows(parsed.data.payload.mbids, RecommendationRow)
    .map((row, i) => ({ id: z.uuid().safeParse(row.recording_mbid.toLowerCase()), row, i }))
    .filter((x) => x.id.success);
  list.sort((a, b) => (b.row.score ?? 0) - (a.row.score ?? 0) || a.i - b.i);
  return [...new Set(list.map((x) => x.id.data!))];
}

const RecordingMetadata = z.object({
  recording: z.object({
    name: z.string().min(1),
    length: z.number().nullish().catch(undefined),
  }),
  artist: z.object({ name: z.string().min(1) }),
  release: z
    .object({
      name: z.string().nullish().catch(undefined),
      caa_id: z.unknown().optional(),
      caa_release_mbid: z.unknown().optional(),
    })
    .nullish()
    .catch(undefined),
});

/**
 * `GET /1/metadata/recording/?recording_mbids=…&inc=artist release`: titles and names for the
 * recommended ids (the recommendations themselves carry only ids), in the order of `ids`.
 */
export function metadataSongs(body: unknown, ids: readonly string[]): LbMixSong[] {
  if (!body || typeof body !== 'object') return [];
  const byId = body as Record<string, unknown>;
  const out: LbMixSong[] = [];
  for (const id of ids) {
    const parsed = RecordingMetadata.safeParse(byId[id]);
    if (!parsed.success) continue;
    const { recording, artist, release } = parsed.data;
    const song: LbMixSong = {
      recordingId: id,
      title: recording.name,
      artist: artist.name,
      sources: ['recommended'],
    };
    if (release?.name) song.album = release.name;
    if (recording.length) song.duration = Math.round(recording.length / 1000);
    const art = caaArt(release?.caa_release_mbid, release?.caa_id);
    if (art) song.art = art;
    out.push(song);
  }
  return out;
}

const JSPF_PLAYLIST = 'https://musicbrainz.org/doc/jspf#playlist';
const JSPF_TRACK = 'https://musicbrainz.org/doc/jspf#track';

const CreatedForBody = z.object({ playlists: z.unknown() });
const CreatedForRow = z.object({
  playlist: z.object({
    title: z.string().min(1),
    identifier: z.string(),
    date: z.string().nullish().catch(undefined),
    extension: z.record(z.string(), z.unknown()).nullish().catch(undefined),
  }),
});

const PlaylistExtension = z.object({
  additional_metadata: z
    .object({
      algorithm_metadata: z.object({ source_patch: z.string() }).optional(),
      expires_at: z.string().optional(),
    })
    .optional(),
  last_modified_at: z.string().optional(),
});

export interface LbPlaylistRef {
  source: LbPlaylistSource;
  /** The playlist's MBID, for `GET /1/playlist/{mbid}`. */
  id: string;
  title: string;
  url: string;
}

const time = (value: string | null | undefined): number => {
  const t = value ? Date.parse(value) : NaN;
  return Number.isFinite(t) ? t : 0;
};

/**
 * `GET /1/user/{user}/playlists/createdfor`: the newest Weekly Jams and Weekly Exploration that have
 * not expired. Old weeks stay listed after they expire; a person who stopped listening gets none.
 */
export function pickWeeklyPlaylists(body: unknown, nowMs: number): LbPlaylistRef[] {
  const parsed = CreatedForBody.safeParse(body);
  if (!parsed.success) return [];
  const best = new Map<LbPlaylistSource, { ref: LbPlaylistRef; at: number }>();
  for (const { playlist } of rows(parsed.data.playlists, CreatedForRow)) {
    const ext = PlaylistExtension.safeParse(playlist.extension?.[JSPF_PLAYLIST]);
    if (!ext.success) continue;
    const source = ext.data.additional_metadata?.algorithm_metadata?.source_patch;
    if (source !== 'weekly-jams' && source !== 'weekly-exploration') continue;
    const expires = time(ext.data.additional_metadata?.expires_at);
    if (expires && expires <= nowMs) continue;
    const id = playlistIdFrom(playlist.identifier);
    if (!id) continue;
    const at = time(playlist.date) || time(ext.data.last_modified_at);
    const seen = best.get(source);
    if (seen && seen.at >= at) continue;
    best.set(source, {
      ref: { source, id, title: playlist.title, url: `https://listenbrainz.org/playlist/${id}/` },
      at,
    });
  }
  return LB_PLAYLIST_SOURCES.flatMap((s) => {
    const hit = best.get(s);
    return hit ? [hit.ref] : [];
  });
}

function playlistIdFrom(identifier: string): string | undefined {
  const marker = '/playlist/';
  const at = identifier.indexOf(marker);
  if (at === -1) return undefined;
  const id = identifier.slice(at + marker.length).split(/[/?#]/)[0] ?? '';
  const parsed = z.uuid().safeParse(id.toLowerCase());
  return parsed.success ? parsed.data : undefined;
}

const PlaylistBody = z.object({ playlist: z.object({ track: z.unknown() }) });
// Every field may be missing or of another type (read as absent); a track without a name is skipped.
const PlaylistRow = z.object({
  title: z.string().nullish().catch(undefined),
  creator: z.string().nullish().catch(undefined),
  album: z.string().nullish().catch(undefined),
  duration: z.number().nullish().catch(undefined),
  identifier: z.unknown().optional(),
  extension: z.record(z.string(), z.unknown()).nullish().catch(undefined),
});

const TrackExtension = z.object({
  additional_metadata: z
    .object({ caa_id: z.unknown().optional(), caa_release_mbid: z.unknown().optional() })
    .optional(),
});

/** `GET /1/playlist/{mbid}`: its songs, each named by title and artist, most with a recording id. */
export function playlistSongs(body: unknown, source: LbPlaylistSource): LbMixSong[] {
  const parsed = PlaylistBody.safeParse(body);
  if (!parsed.success) return [];
  const out: LbMixSong[] = [];
  for (const track of rows(parsed.data.playlist.track, PlaylistRow)) {
    const title = track.title?.trim();
    const artist = track.creator?.trim();
    if (!title || !artist) continue;
    const song: LbMixSong = { title, artist, sources: [source] };
    const recordingId = recordingIdFrom(track.identifier);
    if (recordingId) song.recordingId = recordingId;
    if (track.album) song.album = track.album;
    if (track.duration) song.duration = Math.round(track.duration / 1000);
    const ext = TrackExtension.safeParse(track.extension?.[JSPF_TRACK]);
    const art = ext.success
      ? caaArt(ext.data.additional_metadata?.caa_release_mbid, ext.data.additional_metadata?.caa_id)
      : undefined;
    if (art) song.art = art;
    out.push(song);
  }
  return out;
}

/**
 * The lists as one mix: each song once (by recording id, else by title and artist), the first time
 * it appears, with every source that named it.
 */
export function mergeMixSongs(lists: readonly (readonly LbMixSong[])[]): LbMixSong[] {
  const out: LbMixSong[] = [];
  const byKey = new Map<string, LbMixSong>();
  for (const list of lists) {
    for (const song of list) {
      const keys = [
        ...(song.recordingId ? [`id:${song.recordingId}`] : []),
        `words:${songKey(song.title, song.artist)}`,
      ];
      const seen = keys.map((k) => byKey.get(k)).find(Boolean);
      if (seen) {
        for (const s of song.sources) if (!seen.sources.includes(s)) seen.sources.push(s);
        if (!seen.recordingId && song.recordingId) seen.recordingId = song.recordingId;
        if (!seen.art && song.art) seen.art = song.art;
        for (const k of keys) byKey.set(k, seen);
        continue;
      }
      const copy: LbMixSong = { ...song, sources: [...song.sources] };
      out.push(copy);
      for (const k of keys) byKey.set(k, copy);
    }
  }
  return out;
}
