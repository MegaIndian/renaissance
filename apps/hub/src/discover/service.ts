/**
 * Discover (F88): music the profile does not have yet, from Deezer alone (no key, no account).
 *
 * - Similar artists: each seed (the artists the app says the profile plays or keeps most) is found
 *   on Deezer, its related artists are read, and every artist is scored by how many seeds point at
 *   it and how high. Artists the library has and artists the profile turned down are left out;
 *   each pick carries its top songs with previews and the seeds that led to it.
 * - New releases: the seeds' releases from the last 90 days, newest first, each shown as its most
 *   played song.
 * - Chart: Deezer's most played songs right now, so the tab says something on day one.
 *
 * The answer is cached per profile and seed list for six hours; Refresh asks again.
 */
import { createHash } from 'node:crypto';

import type {
  CatalogueSong,
  Discover,
  DiscoverArtist,
  DiscoverInput,
  DiscoverRelease,
} from '@renaissance/core';

import type { DeezerArtist, DeezerClient, DeezerTrack } from '../catalogue/deezer.js';
import { songFromDeezer } from '../catalogue/service.js';
import type { CacheStore } from '../db/cache.js';
import { normalize } from '../text.js';
import type { HiddenArtists } from './hidden.js';

export const DISCOVER_TTL_MS = 6 * 60 * 60_000;
/** Deezer's artist ids barely change: a name is looked up once a month. */
export const ARTIST_ID_TTL_MS = 30 * 24 * 60 * 60_000;
export const SEEDS_MAX = 8;
export const SIMILAR_MAX = 12;
export const SONGS_PER_ARTIST = 3;
export const RELEASE_DAYS = 90;
export const RELEASES_MAX = 10;
export const CHART_MAX = 20;

/** "Lil Tjay feat. 6LACK", "Drake & Future": the first named artist is the one that counts. */
export function primaryArtist(name: string): string {
  return (
    name.split(/\s*(?:,|&|\bx\b|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b)\s*/i)[0] ?? name
  ).trim();
}

const key = (name: string): string => normalize(primaryArtist(name));

export function discoverService(deps: {
  deezer: DeezerClient;
  cache: CacheStore;
  hidden: HiddenArtists;
  now?: () => number;
  /** Called with each answer built fresh (not from the cache): Discover's prefetch. */
  onFresh?: (profile: string, answer: Discover) => void;
}) {
  const now = deps.now ?? Date.now;
  const quiet = <T>(call: Promise<T | undefined>): Promise<T | undefined> =>
    call.catch(() => undefined);

  /** The Deezer artist for a name: the first hit whose name is the same words, cached. */
  async function artistFor(name: string): Promise<DeezerArtist | undefined> {
    const cacheKey = `discover:artist:${key(name)}`;
    const cached = deps.cache.get<DeezerArtist | null>(cacheKey);
    if (cached !== undefined) return cached ?? undefined;
    const hits = await quiet(deps.deezer.searchArtists(primaryArtist(name), 5));
    if (!hits) return undefined; // Deezer did not answer: ask again next time
    const hit = hits.find((a) => normalize(a.name) === key(name));
    deps.cache.set(cacheKey, hit ?? null, ARTIST_ID_TTL_MS);
    return hit;
  }

  async function similar(
    seeds: { name: string; artist: DeezerArtist }[],
    have: Set<string>,
    hiddenIds: Set<string>,
  ): Promise<DiscoverArtist[]> {
    const related = await Promise.all(
      seeds.map((s) => quiet(deps.deezer.related(s.artist.id, 20))),
    );
    const scored = new Map<number, { artist: DeezerArtist; score: number; because: string[] }>();
    related.forEach((list, seedIndex) => {
      const seed = seeds[seedIndex]!;
      // A seed played more counts more: the first seed weighs 1.5, the last about 1.
      const seedWeight = 1 + 0.5 * (1 - seedIndex / Math.max(1, seeds.length - 1));
      (list ?? []).forEach((artist, position) => {
        if (have.has(normalize(artist.name)) || hiddenIds.has(`dz:artist:${artist.id}`)) return;
        const entry = scored.get(artist.id) ?? { artist, score: 0, because: [] };
        entry.score += seedWeight * (1 + (20 - Math.min(position, 19)) / 20);
        if (!entry.because.includes(seed.name)) entry.because.push(seed.name);
        scored.set(artist.id, entry);
      });
    });
    const picks = [...scored.values()]
      .sort((a, b) => b.score - a.score || a.artist.name.localeCompare(b.artist.name))
      .slice(0, SIMILAR_MAX);
    const tops = await Promise.all(
      picks.map((p) => quiet(deps.deezer.top(p.artist.id, SONGS_PER_ARTIST))),
    );
    const out: DiscoverArtist[] = [];
    picks.forEach((p, i) => {
      const songs = (tops[i] ?? []).map(songFromDeezer);
      if (songs.length === 0) return;
      const item: DiscoverArtist = {
        id: `dz:artist:${p.artist.id}`,
        name: p.artist.name,
        because: p.because.slice(0, 3),
        songs,
      };
      if (p.artist.picture_medium) item.art = p.artist.picture_medium;
      out.push(item);
    });
    return out;
  }

  async function releases(
    seeds: { name: string; artist: DeezerArtist }[],
  ): Promise<DiscoverRelease[]> {
    const since = new Date(now() - RELEASE_DAYS * 24 * 60 * 60_000).toISOString().slice(0, 10);
    const lists = await Promise.all(seeds.map((s) => quiet(deps.deezer.albums(s.artist.id, 10))));
    const fresh = lists
      .flatMap((list, i) =>
        (list ?? [])
          .filter((a) => (a.release_date ?? '') >= since)
          .map((a) => ({ album: a, seed: seeds[i]! })),
      )
      .sort((a, b) => (b.album.release_date ?? '').localeCompare(a.album.release_date ?? ''))
      .slice(0, RELEASES_MAX);
    const tracks = await Promise.all(fresh.map((f) => quiet(deps.deezer.albumTracks(f.album.id))));
    const out: DiscoverRelease[] = [];
    fresh.forEach(({ album, seed }, i) => {
      const list = tracks[i] ?? [];
      const best = [...list].sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0))[0];
      if (!best) return;
      const track: DeezerTrack = {
        ...best,
        artist: best.artist ?? { id: seed.artist.id, name: seed.artist.name },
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

  async function chart(): Promise<CatalogueSong[]> {
    const cached = deps.cache.get<DeezerTrack[]>('discover:chart');
    const tracks = cached ?? (await quiet(deps.deezer.chart(CHART_MAX + 10))) ?? [];
    if (!cached && tracks.length) deps.cache.set('discover:chart', tracks, DISCOVER_TTL_MS);
    return tracks.slice(0, CHART_MAX).map(songFromDeezer);
  }

  return {
    async build(profile: string, input: DiscoverInput): Promise<Discover> {
      const hiddenIds = new Set(deps.hidden.list(profile).map((h) => h.artistId));
      const seedNames = [...new Set(input.seeds.map(primaryArtist))].slice(0, SEEDS_MAX);
      const hash = createHash('sha256')
        .update(JSON.stringify([seedNames, [...input.have].sort(), [...hiddenIds].sort()]))
        .digest('hex')
        .slice(0, 16);
      const cacheKey = `discover:${profile}:${hash}`;
      if (!input.refresh) {
        const cached = deps.cache.get<Discover>(cacheKey);
        if (cached) return cached;
      }
      const have = new Set([...input.have, ...input.seeds].map((n) => normalize(n)));
      for (const n of [...input.have, ...input.seeds]) have.add(key(n));
      const found = await Promise.all(seedNames.map((name) => artistFor(name)));
      const seeds = seedNames
        .map((name, i) => ({ name, artist: found[i] }))
        .filter((s): s is { name: string; artist: DeezerArtist } => !!s.artist);
      const [similarRows, releaseRows, chartRows] = await Promise.all([
        similar(seeds, have, hiddenIds),
        releases(seeds),
        chart(),
      ]);
      const answer: Discover = {
        similar: similarRows,
        releases: releaseRows,
        chart: chartRows,
        seeds: seeds.map((s) => s.name),
        generatedAt: new Date(now()).toISOString(),
      };
      // An answer Deezer could not fill is not kept: the next open asks again.
      if (similarRows.length || releaseRows.length || chartRows.length) {
        deps.cache.set(cacheKey, answer, DISCOVER_TTL_MS);
        deps.onFresh?.(profile, answer);
      }
      return answer;
    },
    hide(profile: string, artistId: string, name: string): void {
      deps.hidden.add(profile, artistId, name);
    },
  };
}
export type DiscoverService = ReturnType<typeof discoverService>;
