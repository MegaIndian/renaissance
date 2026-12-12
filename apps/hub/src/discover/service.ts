/**
 * Discover (F88): songs the profile does not have yet, from Deezer alone (no key, no account),
 * picked song by song (Sahil, 2026-12-06: "not by artists, just by song").
 *
 * - Songs like yours: each seed song (the songs the app says the profile plays or keeps most, one
 *   per artist) is found on Deezer, and Deezer's song mix for it is read (`artist/{id}/radio`: the
 *   public API has no song-to-song call). Every song in the mixes is scored by how many seeds lead
 *   to it and how high; songs the library has, songs turned down and the seeds themselves are left
 *   out, at most two songs by any one artist. Each pick says which seed songs it is like.
 * - New releases: from the seed songs' artists in the last 90 days, each shown as its most played
 *   song.
 * - Chart: Deezer's most played songs right now, so the tab says something on day one.
 * - A vibe (rap, EDM, ...) turns all of it to that kind of music: songs from Deezer's stations for
 *   it, those whose artists the profile's own mixes reach first, new releases from their artists, no
 *   chart. A little chance in the order lets Refresh show other songs of the same vibe.
 *
 * The answer is cached per profile and input for six hours; Refresh asks again.
 */
import { createHash } from 'node:crypto';

import { DISCOVER_VIBES, primaryArtist, songKey, songTitle } from '@renaissance/core';
import type {
  CatalogueSong,
  Discover,
  DiscoverInput,
  DiscoverPick,
  DiscoverRelease,
  DiscoverSeed,
  DiscoverVibeId,
} from '@renaissance/core';

import type { DeezerArtist, DeezerClient, DeezerTrack } from '../catalogue/deezer.js';
import { songFromDeezer } from '../catalogue/service.js';
import type { RuleSource } from '../contracts.js';
import type { CacheStore } from '../db/cache.js';
import { emptyPolicy, excludedBy, parseRules, skipsFor } from '../fetch/rules.js';
import type { RulePolicy } from '../fetch/rules.js';
import { normalize } from '../text.js';
import type { HiddenItems } from './hidden.js';

export { primaryArtist };

export const DISCOVER_TTL_MS = 6 * 60 * 60_000;
/** A song's Deezer id barely changes: a seed is looked up once a month. */
export const SEED_TTL_MS = 30 * 24 * 60 * 60_000;
/** Deezer's mix for an artist shifts a little each call; one a day keeps the picks steady. */
export const RADIO_TTL_MS = 24 * 60 * 60_000;
export const SEEDS_MAX = 12;
export const RADIO_SIZE = 40;
export const PICKS_MAX = 30;

export const PER_ARTIST_MAX = 2;
export const RELEASE_DAYS = 90;
export const RELEASES_MAX = 10;
export const CHART_MAX = 20;
/** A station's songs change slowly; one read a day per station. */
export const STATION_TTL_MS = 24 * 60 * 60_000;
export const STATION_SIZE = 100;
/** How much a vibe's song gains when the profile's own mixes reach its artist. */
export const VIBE_NEAR_BONUS = 1.5;

/** True when the profile's rules leave a song (or release) with this title out; counts it. */
type Ruled = (title: string) => boolean;

interface Seed {
  song: DiscoverSeed;
  track: DeezerTrack;
}

/**
 * One Discover answer is about forty Deezer calls at once (a mix per seed, each seed's albums, the
 * chart); with the mood row or a vibe beside it that passed the limiter's queue cap, the overflow
 * was refused as `busy`, and a page with no songs and no chart was kept for six hours (Sahil,
 * 2026-12-06: "the Not for me and the Discover tab is gone"). Discover's calls wait in the
 * limiter's background lane instead.
 */
const PATIENT = { patient: true } as const;

/**
 * Whether an answer has every part it was asked for: songs when Deezer knew any seed song, and for
 * the profile's own mix the chart. Only a whole answer is kept; a part Deezer did not fill is asked
 * again on the next open. A profile with no seeds (an empty library, or songs Deezer does not
 * know) is whole with the chart alone; a seed lookup Deezer did not answer makes it part-filled
 * (checked where the answer is built).
 */
export function discoverComplete(
  answer: Pick<Discover, 'songs' | 'chart' | 'seeds' | 'vibe'>,
): boolean {
  if (answer.seeds.length && !answer.songs.length) return false;
  return answer.vibe ? answer.songs.length > 0 : answer.chart.length > 0;
}

export function discoverService(deps: {
  deezer: DeezerClient;
  cache: CacheStore;
  hidden: HiddenItems;
  /** The profile's household rules (F80): songs whose titles carry an excluded version stay out. */
  rules?: RuleSource;
  now?: () => number;
  /** 0 to 1; the chance in a vibe's order (tests pass a fixed one). */
  random?: () => number;
  /** Called with each answer built fresh (not from the cache): Discover's prefetch. */
  onFresh?: (profile: string, answer: Discover) => void;
}) {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const quiet = <T>(call: Promise<T | undefined>): Promise<T | undefined> =>
    call.catch(() => undefined);

  /**
   * The seed song on Deezer: a hit by the same artist, cached. `failed` when Deezer did not answer
   * (as opposed to answering that it has no such song).
   */
  async function trackFor(seed: DiscoverSeed): Promise<DeezerTrack | undefined | 'failed'> {
    const cacheKey = `discover:seed:${songKey(seed.title, seed.artist)}`;
    const cached = deps.cache.get<DeezerTrack | null>(cacheKey);
    if (cached !== undefined) return cached ?? undefined;
    const hits = await quiet(
      deps.deezer.searchTrack(primaryArtist(seed.artist), seed.title, 5, PATIENT),
    );
    if (!hits) return 'failed'; // Deezer did not answer: ask again next time
    const who = normalize(primaryArtist(seed.artist));
    const hit = hits.find((t) => normalize(primaryArtist(t.artist.name)) === who);
    deps.cache.set(cacheKey, hit ?? null, SEED_TTL_MS);
    return hit;
  }

  async function radioFor(artistId: number): Promise<DeezerTrack[] | undefined> {
    const cacheKey = `discover:radio:${artistId}`;
    const cached = deps.cache.get<DeezerTrack[]>(cacheKey);
    if (cached) return cached;
    const list = await quiet(deps.deezer.radio(artistId, RADIO_SIZE, PATIENT));
    if (list?.length) deps.cache.set(cacheKey, list, RADIO_TTL_MS);
    return list;
  }

  async function picks(
    seeds: Seed[],
    have: Set<string>,
    hidden: Set<string>,
    ruled: Ruled,
  ): Promise<DiscoverPick[]> {
    const mixes = await Promise.all(seeds.map((s) => radioFor(s.track.artist.id)));
    const scored = new Map<string, { track: DeezerTrack; score: number; because: string[] }>();
    mixes.forEach((list, seedIndex) => {
      const seed = seeds[seedIndex]!;
      // A seed played more counts more: the first weighs 1.5, the last about 1.
      const seedWeight = 1 + 0.5 * (1 - seedIndex / Math.max(1, seeds.length - 1));
      (list ?? []).forEach((track, position) => {
        const key = songKey(track.title, track.artist.name);
        if (
          have.has(key) ||
          hidden.has(`dz:track:${track.id}`) ||
          hidden.has(`dz:artist:${track.artist.id}`)
        )
          return;
        const entry = scored.get(key) ?? { track, score: 0, because: [] };
        entry.score +=
          seedWeight * (1 + (RADIO_SIZE - Math.min(position, RADIO_SIZE - 1)) / RADIO_SIZE);
        const like = songTitle(seed.song.title);
        if (!entry.because.includes(like)) entry.because.push(like);
        scored.set(key, entry);
      });
    });
    const perArtist = new Map<string, number>();
    const out: DiscoverPick[] = [];
    for (const entry of [...scored.values()].sort(
      (a, b) => b.score - a.score || a.track.title.localeCompare(b.track.title),
    )) {
      const who = normalize(primaryArtist(entry.track.artist.name));
      const count = perArtist.get(who) ?? 0;
      if (count >= PER_ARTIST_MAX) continue;
      if (ruled(entry.track.title)) continue;
      perArtist.set(who, count + 1);
      out.push({ song: songFromDeezer(entry.track), because: entry.because.slice(0, 3) });
      if (out.length >= PICKS_MAX) break;
    }
    return out;
  }

  async function stationFor(radioId: number): Promise<DeezerTrack[] | undefined> {
    const cacheKey = `discover:station:${radioId}`;
    const cached = deps.cache.get<DeezerTrack[]>(cacheKey);
    if (cached) return cached;
    const list = await quiet(deps.deezer.station(radioId, STATION_SIZE, PATIENT));
    if (list?.length) deps.cache.set(cacheKey, list, STATION_TTL_MS);
    return list;
  }

  /**
   * A vibe's songs: every song on its stations, scored by how high it sits on them, more when one of
   * the profile's own mixes reaches its artist (those say which seed songs), a little when it has a
   * sample, plus some chance so Refresh brings others. Same rules as the picks: nothing the library
   * has or the profile turned down, two per artist.
   */
  async function vibePicks(
    vibe: DiscoverVibeId,
    seeds: Seed[],
    have: Set<string>,
    hidden: Set<string>,
    ruled: Ruled,
  ): Promise<{ picks: DiscoverPick[]; artists: DeezerArtist[] }> {
    const radios = DISCOVER_VIBES.find((v) => v.id === vibe)?.radios ?? [];
    const [stations, mixes] = await Promise.all([
      Promise.all(radios.map((id) => stationFor(id))),
      Promise.all(seeds.map((s) => radioFor(s.track.artist.id))),
    ]);
    // Artist id -> the seed songs whose mixes reach it (a seed's own artist counts as reached).
    const near = new Map<number, string[]>();
    const reach = (artistId: number, seed: Seed) => {
      const like = songTitle(seed.song.title);
      const list = near.get(artistId) ?? [];
      if (!list.includes(like)) list.push(like);
      near.set(artistId, list);
    };
    seeds.forEach((seed, i) => {
      reach(seed.track.artist.id, seed);
      for (const track of mixes[i] ?? []) reach(track.artist.id, seed);
    });
    const scored = new Map<string, { track: DeezerTrack; score: number }>();
    for (const list of stations) {
      (list ?? []).forEach((track, position) => {
        const key = songKey(track.title, track.artist.name);
        if (
          have.has(key) ||
          hidden.has(`dz:track:${track.id}`) ||
          hidden.has(`dz:artist:${track.artist.id}`)
        )
          return;
        const entry = scored.get(key) ?? {
          track,
          score:
            (near.has(track.artist.id) ? VIBE_NEAR_BONUS : 0) +
            (track.preview ? 0.5 : 0) +
            random() * 1.2,
        };
        entry.score += 1 + (STATION_SIZE - Math.min(position, STATION_SIZE - 1)) / STATION_SIZE;
        scored.set(key, entry);
      });
    }
    const perArtist = new Map<string, number>();
    const out: DiscoverPick[] = [];
    const artists: DeezerArtist[] = [];
    for (const entry of [...scored.values()].sort(
      (a, b) => b.score - a.score || a.track.title.localeCompare(b.track.title),
    )) {
      const who = normalize(primaryArtist(entry.track.artist.name));
      const count = perArtist.get(who) ?? 0;
      if (count >= PER_ARTIST_MAX) continue;
      if (ruled(entry.track.title)) continue;
      perArtist.set(who, count + 1);
      if (!count) artists.push({ id: entry.track.artist.id, name: entry.track.artist.name });
      out.push({
        song: songFromDeezer(entry.track),
        because: (near.get(entry.track.artist.id) ?? []).slice(0, 3),
      });
      if (out.length >= PICKS_MAX) break;
    }
    return { picks: out, artists };
  }

  async function releases(
    artists: DeezerArtist[],
    ruled: Ruled,
    policy: RulePolicy,
  ): Promise<DiscoverRelease[]> {
    const since = new Date(now() - RELEASE_DAYS * 24 * 60 * 60_000).toISOString().slice(0, 10);
    const lists = await Promise.all(
      artists.map((a) => quiet(deps.deezer.albums(a.id, 10, PATIENT))),
    );
    const fresh = lists
      .flatMap((list, i) =>
        (list ?? [])
          .filter((a) => (a.release_date ?? '') >= since)
          .map((a) => ({ album: a, artist: artists[i]! })),
      )
      .sort((a, b) => (b.album.release_date ?? '').localeCompare(a.album.release_date ?? ''))
      .slice(0, RELEASES_MAX);
    const tracks = await Promise.all(
      fresh.map((f) => quiet(deps.deezer.albumTracks(f.album.id, 50, PATIENT))),
    );
    const out: DiscoverRelease[] = [];
    fresh.forEach(({ album, artist }, i) => {
      const list = tracks[i] ?? [];
      // A live album under "no live versions" is left out whole; otherwise it is shown as its most
      // played song the rules allow, and counts as left out only when they allow none.
      if (ruled(album.title)) return;
      const best = [...list]
        .sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0))
        .find((t) => !excludedBy(t.title, policy));
      if (!best) {
        if (list.length > 0) ruled(list[0]!.title);
        return;
      }
      const track: DeezerTrack = {
        ...best,
        artist: best.artist ?? { id: artist.id, name: artist.name },
        album: {
          id: album.id,
          title: album.title,
          ...(album.cover_medium ? { cover_medium: album.cover_medium } : {}),
          ...(album.cover_big ? { cover_big: album.cover_big } : {}),
        },
      };
      const release: DiscoverRelease = {
        album: album.title,
        artist: track.artist.name,
        date: album.release_date!,
        song: songFromDeezer(track),
      };
      if (album.record_type) release.type = album.record_type;
      out.push(release);
    });
    return out;
  }

  async function chart(ruled: Ruled): Promise<CatalogueSong[]> {
    const cached = deps.cache.get<DeezerTrack[]>('discover:chart');
    const tracks = cached ?? (await quiet(deps.deezer.chart(CHART_MAX + 10, PATIENT))) ?? [];
    if (!cached && tracks.length) deps.cache.set('discover:chart', tracks, DISCOVER_TTL_MS);
    // Only a song that would have been shown counts as left out.
    const shown: DeezerTrack[] = [];
    for (const t of tracks) {
      if (shown.length >= CHART_MAX) break;
      if (!ruled(t.title)) shown.push(t);
    }
    return shown.map(songFromDeezer);
  }

  return {
    async build(profile: string, input: DiscoverInput): Promise<Discover> {
      const hidden = new Set(deps.hidden.list(profile).map((h) => h.id));
      const policy: RulePolicy = deps.rules ? parseRules(deps.rules.list(profile)) : emptyPolicy();
      const skipped = new Map<string, number>();
      const ruled: Ruled = (title) => {
        const key = excludedBy(title, policy);
        if (key) skipped.set(key, (skipped.get(key) ?? 0) + 1);
        return key !== undefined;
      };
      // One seed per artist: two songs by one artist would read the same mix twice.
      const byArtist = new Map<string, DiscoverSeed>();
      for (const s of input.songs) {
        const who = normalize(primaryArtist(s.artist));
        if (!byArtist.has(who)) byArtist.set(who, s);
      }
      const seedSongs = [...byArtist.values()].slice(0, SEEDS_MAX);
      const hash = createHash('sha256')
        .update(
          JSON.stringify([
            seedSongs.map((s) => songKey(s.title, s.artist)),
            [...input.have].sort(),
            [...hidden].sort(),
            // A one-off answer is kept apart, so it never stands in for a regular ask whose
            // songs are fetched in the background.
            input.transient === true,
            input.vibe ?? '',
            // A rule added or removed asks again: the answer leaves out other songs.
            policy.exclude.map((key) => [key, policy.sources[key]]),
          ]),
        )
        .digest('hex')
        .slice(0, 16);
      const cacheKey = `discover:${profile}:${hash}`;
      if (!input.refresh) {
        const cached = deps.cache.get<Discover>(cacheKey);
        // A part-filled answer kept by an older hub is built again.
        if (cached?.songs && discoverComplete(cached)) return cached;
      }
      const have = new Set(input.have);
      for (const s of input.songs) have.add(songKey(s.title, s.artist));
      const looked = await Promise.all(seedSongs.map((s) => trackFor(s)));
      const seedLookupFailed = looked.includes('failed');
      const found = looked.map((t) => (t === 'failed' ? undefined : t));
      const seeds = seedSongs
        .map((song, i) => ({ song, track: found[i] }))
        .filter((s): s is Seed => !!s.track);
      let songRows: DiscoverPick[];
      let releaseRows: DiscoverRelease[];
      let chartRows: CatalogueSong[];
      if (input.vibe) {
        const vibe = await vibePicks(input.vibe, seeds, have, hidden, ruled);
        songRows = vibe.picks;
        // New releases from the vibe's own artists, not the profile's usual ones.
        releaseRows = await releases(vibe.artists.slice(0, 8), ruled, policy);
        chartRows = [];
      } else {
        const artists = seeds.map((s) => ({ id: s.track.artist.id, name: s.track.artist.name }));
        [songRows, releaseRows, chartRows] = await Promise.all([
          picks(seeds, have, hidden, ruled),
          releases(artists, ruled, policy),
          chart(ruled),
        ]);
      }
      const ruleSkips = skipsFor(skipped, policy);
      const answer: Discover = {
        songs: songRows,
        releases: releaseRows.filter((r) => !have.has(songKey(r.song.title, r.song.artist))),
        chart: chartRows,
        seeds: seeds.map((s) => songTitle(s.song.title)),
        ...(input.vibe ? { vibe: input.vibe } : {}),
        ...(ruleSkips.length > 0 ? { ruleSkips } : {}),
        generatedAt: new Date(now()).toISOString(),
      };
      // An answer Deezer did not fill all of is not kept: the next open asks again.
      if (!seedLookupFailed && discoverComplete(answer)) {
        deps.cache.set(cacheKey, answer, DISCOVER_TTL_MS);
        if (!input.transient && !input.vibe) deps.onFresh?.(profile, answer);
      }
      return answer;
    },
    hide(profile: string, id: string, name: string): void {
      deps.hidden.add(profile, id, name);
    },
  };
}
export type DiscoverService = ReturnType<typeof discoverService>;
