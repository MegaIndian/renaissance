/**
 * Daily mixes (F42) on web. The mixes are built on the device at the first open of the day (Home's
 * row or a mix page) from core's `buildDailyMixes` over the library snapshot, this user's listening
 * log (F47) and the hub's `/tags` (F77, model-guessed tags included once the hub has them), then kept
 * in localStorage per server and user until the day changes: the same mixes all day, in every tab.
 *
 * Why on the device and not a hub job: the listening log lives on the device (ADR 0014) and the
 * hub has no copy of it yet, the build is a few milliseconds over the cached library, and it works
 * with no hub at all (mixes then group by language, era, genre and artist only).
 */
import {
  buildDailyMixes,
  lastDays,
  localDay,
  restoreDailyMixes,
  sortItems,
  storeDailyMixes,
} from '@renaissance/core';
import type { DailyMix, Session, SongTags } from '@renaissance/core';
import { useQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useEffect, useMemo } from 'react';

import { addToQueue, playNow } from './actions';
import { getListeningLog, useHistory } from './history';
import { hubStore } from './hub';
import { useLibrary, useSession } from './queries';
import { useStoreValue } from './useStore';

/** Plays from a mix are logged as Home's: the mixes are a Home row and its pages. */
export const DAILY_MIX_SOURCE = { kind: 'home' } as const;

const PREFIX = 'renaissance.dailyMixes.';

export function dailyMixesStorageKey(serverId: string, userId: string): string {
  return `${PREFIX}${serverId}:${userId}`;
}

function read(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as unknown;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage refused (a private window): the mixes are built again on the next open, the same
    // ones, since the draw is seeded by the day.
  }
}

function storageKeyOf(session: Session | null | undefined): string | null {
  return session ? dailyMixesStorageKey(session.server.id, session.userId) : null;
}

export interface DailyMixesState {
  /** `loading` until the library cache, the log and the hub's tags (if there is a hub) are read. */
  status: 'loading' | 'ready';
  mixes: DailyMix[];
  /** `YYYY-MM-DD` the mixes are for. */
  day: string;
}

/** The signed-in user's mixes for today: built once, then the same until tomorrow. */
export function useDailyMixes(now: Date = new Date()): DailyMixesState {
  const session = useSession().session;
  const storageKey = storageKeyOf(session);
  const userKey = session ? `${session.server.id}:${session.userId}` : null;
  const history = useHistory();
  const { snapshot, ready } = useLibrary();
  const hub = useStoreValue(hubStore);
  const day = localDay(now.toISOString());
  const stored = useMemo(
    () => (storageKey && ready ? restoreDailyMixes(read(storageKey), day, snapshot.tracks) : null),
    [storageKey, ready, day, snapshot.tracks],
  );
  const have = !!stored?.length;
  const logOpen = history.ready && history.key !== null && history.key === userKey;
  const events = useQuery({
    queryKey: ['daily-mixes', 'log', history.key, day],
    queryFn: () =>
      getListeningLog()?.events({ from: lastDays(90, new Date(`${day}T23:59:59`)).from }) ??
      Promise.resolve([]),
    enabled: logOpen && !have,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const tags = useQuery({
    queryKey: ['daily-mixes', 'tags', hub.userId, day],
    queryFn: () => hub.client!.tags(),
    enabled: !!hub.client && !have,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
  const tagsSettled = !hub.client || tags.isSuccess || tags.isError;
  const built = useMemo(() => {
    if (have || !userKey || !ready || !events.data || !tagsSettled) return null;
    const table: Record<string, SongTags> = tags.data?.tags ?? {};
    return buildDailyMixes({
      tracks: snapshot.tracks,
      events: events.data,
      tags: (id) => table[id],
      day,
      seed: userKey,
    });
  }, [have, userKey, ready, events.data, tagsSettled, tags.data, snapshot.tracks, day]);
  // Kept only when there is something: a new listener gets mixes the moment they have plays.
  useEffect(() => {
    if (storageKey && built?.length) write(storageKey, storeDailyMixes(day, built));
  }, [storageKey, built, day]);
  if (have) return { status: 'ready', mixes: stored!, day };
  return { status: built ? 'ready' : 'loading', mixes: built ?? [], day };
}

/** For tests and sign-out: forget a user's stored day. */
export function forgetDailyMixes(serverId: string, userId: string): void {
  try {
    localStorage.removeItem(dailyMixesStorageKey(serverId, userId));
  } catch {
    // Nothing stored.
  }
}

export function playMix(mix: DailyMix, startAt = 0): void {
  playNow(mix.tracks, startAt, DAILY_MIX_SOURCE);
}

export function shuffleMix(mix: DailyMix): void {
  playNow(sortItems(mix.tracks, 'random', 'asc', Date.now()), 0, DAILY_MIX_SOURCE);
}

export function queueMix(mix: DailyMix, t: TFunction): void {
  addToQueue(mix.tracks, t, DAILY_MIX_SOURCE);
}
