/**
 * Discover's background work (F88):
 *
 * - Prefetch: when a fresh Discover answer is built, its best songs and each new release's (up to
 *   15) are requested in the background, as a 320 kbps MP3 where offered, so it
 *   plays at once from the tab. Background songs run only when nobody's own ask is waiting, never
 *   come back once removed, and stay off the Requests tab.
 * - Weekly: the hub keeps each profile's last seeds and refreshes Discover (and so the prefetch)
 *   once a week, whether or not the tab was opened.
 * - Clean-up (Sahil's standing OK, 2026-12-05): a background song nobody in the house played,
 *   favourited or put in a playlist within 14 days of arriving is deleted through Lidarr. Any doubt
 *   (Jellyfin or Lidarr not answering, the file not found exactly once) keeps the song.
 */
import { posix } from 'node:path';

import { DiscoverInput } from '@renaissance/core';
import type { CatalogueSong, Discover, MusicRequest, Profile } from '@renaissance/core';

import type { Stores } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import type { LidarrClient } from '../fetch/lidarr.js';
import type { JellyfinLibrary } from '../jellyfin/library.js';
import type { Logger } from '../log.js';
import type { RequestService } from '../requests/service.js';
import { normalize } from '../text.js';
import { primaryArtist } from './service.js';
import type { DiscoverService } from './service.js';

export const PREFETCH_MAX = 15;
/**
 * At most this many background songs per profile in any 7 days. Each song fetched changes the
 * library, so the next Discover answer is built fresh and would fetch again: without a budget the
 * library would grow with every open of the tab (seen live 2026-12-05, a second 15 within minutes).
 */
export const WEEKLY_BUDGET = 30;
export const KEEP_DAYS = 14;
export const REFRESH_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;
const REMEMBER_MS = 120 * DAY_MS;

/** The songs worth having ready: the best picks first, then each new release's. */
export function prefetchPicks(answer: Discover, max = PREFETCH_MAX): CatalogueSong[] {
  const seen = new Set<string>();
  const out: CatalogueSong[] = [];
  for (const song of [...answer.songs.map((p) => p.song), ...answer.releases.map((r) => r.song)]) {
    if (!song) continue;
    const key = `${normalize(song.title)}:${normalize(song.artist)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(song);
    if (out.length >= max) break;
  }
  return out;
}

const same = (song: CatalogueSong, r: MusicRequest): boolean =>
  r.kind === 'track' &&
  normalize(r.title) === normalize(song.title) &&
  normalize(primaryArtist(r.artist)) === normalize(primaryArtist(song.artist));

export function discoverJobs(deps: {
  stores: Stores;
  bus: EventBus;
  discover: () => DiscoverService;
  requests: RequestService;
  library: JellyfinLibrary;
  lidarr?: LidarrClient;
  log: Logger;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const { stores, log } = deps;

  async function prefetch(profile: Profile, answer: Discover): Promise<number> {
    const asked = stores.requests.listMine(profile.id, 1000);
    const weekAgo = now() - REFRESH_DAYS * DAY_MS;
    const spent = asked.filter(
      (r) => r.origin && r.requestedBy === profile.id && Date.parse(r.createdAt) >= weekAgo,
    ).length;
    const budget = Math.max(0, WEEKLY_BUDGET - spent);
    if (budget === 0) return 0;
    let created = 0;
    for (const song of prefetchPicks(answer)) {
      if (created >= budget) break;
      // Anything asked before (by a person, or by Discover and then removed) is not fetched again.
      if (asked.some((r) => same(song, r))) continue;
      const input: Parameters<RequestService['create']>[1] = {
        kind: 'track',
        title: song.title,
        artist: song.artist,
      };
      if (song.album) input.album = song.album;
      if (song.duration !== undefined) input.duration = song.duration;
      try {
        const result = await deps.requests.create(profile, input, { origin: 'discover' });
        if (result.kind === 'request') created += 1;
      } catch (error) {
        log.warn(
          { song: song.title, error: error instanceof Error ? error.message : String(error) },
          'discover prefetch could not queue a song',
        );
      }
    }
    stores.cache.set(`discover:prefetched:${profile.id}`, now(), REMEMBER_MS);
    if (created)
      log.info({ profile: profile.id, created }, 'discover songs queued in the background');
    return created;
  }

  /** A background song past its 14 days: kept if anyone made it theirs, else deleted. */
  async function sweepOne(r: MusicRequest): Promise<'kept' | 'removed' | 'skipped'> {
    const name = r.matched ?? { title: r.title, artist: r.artist };
    const found = await deps.library.find({
      kind: 'track',
      title: name.title,
      artist: name.artist,
    });
    if (!found?.item.Path) return 'skipped';
    const usage = await deps.library.usage(found.item.Id);
    if (usage.played || usage.favourite || usage.inPlaylist) {
      stores.requests.setOrigin(r.id, 'discover-kept');
      return 'kept';
    }
    const lidarr = deps.lidarr;
    if (!lidarr) return 'skipped';
    const who = normalize(primaryArtist(found.hit.artist ?? name.artist));
    const artist = (await lidarr.artists()).find((a) => normalize(a.artistName) === who);
    if (!artist) return 'skipped';
    const file = posix.basename(found.item.Path.replace(/\\/g, '/'));
    const matches = (await lidarr.trackFiles(artist.id)).filter(
      (f) => posix.basename(f.path.replace(/\\/g, '/')) === file,
    );
    if (matches.length !== 1) return 'skipped';
    await lidarr.deleteTrackFile(matches[0]!.id);
    const removed = stores.requests.update(r.id, {
      status: 'cancelled',
      detail: `Removed after ${KEEP_DAYS} days: nobody played, favourited or listed it`,
    });
    if (removed) deps.bus.publish(removed.requestedBy, { type: 'request', request: removed });
    return 'removed';
  }

  async function cleanup(): Promise<{ kept: number; removed: number }> {
    let kept = 0;
    let removed = 0;
    for (const r of stores.requests.listByOrigin('discover')) {
      if (r.status !== 'ready') continue;
      if (now() - Date.parse(r.updatedAt) < KEEP_DAYS * DAY_MS) continue;
      try {
        const outcome = await sweepOne(r);
        if (outcome === 'kept') kept += 1;
        if (outcome === 'removed') removed += 1;
        if (outcome === 'skipped')
          log.info(
            { request: r.id, title: r.title },
            'discover clean-up kept a song it could not place',
          );
      } catch (error) {
        log.warn(
          { request: r.id, error: error instanceof Error ? error.message : String(error) },
          'discover clean-up kept a song after an error',
        );
      }
    }
    if (removed) await deps.library.refresh().catch(() => false);
    if (kept || removed) log.info({ kept, removed }, 'discover clean-up');
    return { kept, removed };
  }

  /** Each profile Discover knows, refreshed once a week so new picks are ready. */
  async function weekly(): Promise<void> {
    for (const profile of stores.profiles.list()) {
      // Seeds kept before 2026-12-06 named artists, not songs: they wait for the next open.
      const input = DiscoverInput.safeParse(
        stores.cache.get<unknown>(`discover:input:${profile.id}`),
      ).data;
      if (!input) continue;
      const last = stores.cache.get<number>(`discover:prefetched:${profile.id}`) ?? 0;
      if (now() - last < REFRESH_DAYS * DAY_MS) continue;
      try {
        // build() calls back into prefetch() through onFresh.
        await deps.discover().build(profile.id, { ...input, refresh: true });
      } catch (error) {
        log.warn(
          { profile: profile.id, error: error instanceof Error ? error.message : String(error) },
          'weekly discover refresh failed',
        );
      }
    }
  }

  let ticking = false;
  return {
    prefetch,
    cleanup,
    weekly,
    /** What the app last sent, so the weekly refresh can run without the tab open. */
    remember(profile: string, input: DiscoverInput): void {
      const { refresh: _refresh, ...kept } = input;
      stores.cache.set(`discover:input:${profile}`, kept, REMEMBER_MS);
    },
    /** The hourly tick: the weekly refresh and the clean-up, one tick at a time. */
    async tick(): Promise<void> {
      if (ticking) return;
      ticking = true;
      try {
        await weekly();
        await cleanup();
      } finally {
        ticking = false;
      }
    },
  };
}
export type DiscoverJobs = ReturnType<typeof discoverJobs>;
