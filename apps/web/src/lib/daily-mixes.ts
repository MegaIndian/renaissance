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
import { useEffect, useMemo, useState } from 'react';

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

/** The day kept in this tab too, for a browser that refuses storage (a private window). */
const memory = new Map<string, unknown>();

/** A kept value: localStorage, else this tab's copy (also read by `more-mixes.ts`). */
export function read(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    if (raw !== null) return JSON.parse(raw) as unknown;
  } catch {
    // Refused or not ours: the tab's copy below.
  }
  return memory.get(key) ?? null;
}

export function write(key: string, value: unknown): void {
  memory.set(key, value);
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage refused (a private window): the tab keeps its copy until it closes.
  }
}

/** Forgets a kept value, here and in this tab's copy (`more-mixes.ts` keeps its own keys). */
export function forget(key: string): void {
  memory.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {
    // Nothing stored.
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
  // Bumped when this hook stores a day, so the stored copy is read back and used from then on.
  const [saved, setSaved] = useState(0);
  const stored = useMemo(() => {
    void saved; // Not read: a change says storage holds a new day.
    return storageKey && ready ? restoreDailyMixes(read(storageKey), day, snapshot.tracks) : null;
  }, [storageKey, ready, day, snapshot.tracks, saved]);
  const have = !!stored?.length;
  // Nothing is fetched until the library cache is read and storage has said there is no day yet.
  const wanted = ready && !!storageKey && !have;
  const logOpen = history.ready && history.key !== null && history.key === userKey;
  const events = useQuery({
    // The log's version: until a day is stored, a new play is read (a first listener's mixes).
    queryKey: ['daily-mixes', 'log', history.key, history.version, day],
    queryFn: () => getListeningLog()?.events({ from: lastDays(90).from }) ?? Promise.resolve([]),
    enabled: wanted && logOpen,
    staleTime: Number.POSITIVE_INFINITY,
    placeholderData: (previous) => previous,
  });
  const tags = useQuery({
    queryKey: ['daily-mixes', 'tags', hub.userId, day],
    queryFn: () => hub.client!.tags(),
    enabled: wanted && !!hub.client,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
  const tagsFailed = !!hub.client && tags.isError;
  const tagsSettled = !hub.client || tags.isSuccess || tagsFailed;
  // A log that cannot be read builds from favourites alone rather than wait for ever.
  const plays = events.isError ? [] : events.data;
  const readAt = events.dataUpdatedAt || events.errorUpdatedAt;
  const built = useMemo(() => {
    if (!wanted || !userKey || !plays || !tagsSettled) return null;
    const table: Record<string, SongTags> = tags.data?.tags ?? {};
    return buildDailyMixes({
      tracks: snapshot.tracks,
      events: plays,
      tags: (id) => table[id],
      day,
      seed: userKey,
      // Every play up to the read counts, this afternoon's included.
      ...(readAt ? { now: new Date(readAt) } : {}),
    });
  }, [wanted, userKey, plays, tagsSettled, tags.data, snapshot.tracks, day, readAt]);
  // Kept only when there is something, and not when the hub's tags failed: a new listener gets
  // mixes the moment they have plays, and a hub that was down gets its tags in at the next open.
  useEffect(() => {
    if (!storageKey || !built?.length || tagsFailed) return;
    write(storageKey, storeDailyMixes(day, built));
    setSaved((n) => n + 1);
  }, [storageKey, built, day, tagsFailed]);
  if (have) return { status: 'ready', mixes: stored!, day };
  return { status: built ? 'ready' : 'loading', mixes: built ?? [], day };
}

/**
 * For tests: forget a user's stored day. A sign-out keeps it, as it keeps the listening log it was
 * built from (ADR 0014): the next sign-in that day finds the same mixes.
 */
export function forgetDailyMixes(serverId: string, userId: string): void {
  memory.delete(dailyMixesStorageKey(serverId, userId));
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
