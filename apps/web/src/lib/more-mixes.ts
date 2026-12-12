/**
 * The time-of-day mix and the weekly New for you (F78) on web, beside the daily mixes (F42) and built
 * the same way: on the device from core's seeded builders over the library snapshot, this user's
 * listening log and the hub's `/tags`, then kept in localStorage per server and user.
 *
 * - The time-of-day mix is kept for its part of the day (`2026-12-12|morning`); a timer rebuilds it
 *   when the next part starts, and coming back to the tab checks the clock again.
 * - New for you is kept for its week (from Monday). Its songs not in the library come from the hub's
 *   Discover, asked once a week as a one-off (`transient`: the hub keeps no seeds from it and fetches
 *   nothing in the background). With no hub it holds library songs only.
 *
 * Both read the log, and the time-of-day mix the tags, through the same queries as the daily mixes,
 * so one Home shows all three from one read of each. Like the daily mixes, a part of the day with no
 * mix yet (too few plays) or whose tags failed is not kept, so the next open tries again.
 */
import {
  buildNewForYou,
  buildTimeOfDayMix,
  lastDays,
  localDay,
  nextPartChange,
  partKey,
  restoreNewForYou,
  restoreTimeMix,
  storeNewForYou,
  storeTimeMix,
  weekOf,
} from '@renaissance/core';
import type { NewForYou, SongTags, TimeMix } from '@renaissance/core';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

import { forget, read, write } from './daily-mixes';
import { discoverSeeds, hiddenDiscoverSongs } from './discover';
import { getListeningLog, useHistory } from './history';
import { hubStore, requestsStore } from './hub';
import { useLibrary, useSession } from './queries';
import { useStoreValue } from './useStore';

const TIME_PREFIX = 'renaissance.timeMix.';
const WEEK_PREFIX = 'renaissance.newForYou.';

export function timeMixStorageKey(serverId: string, userId: string): string {
  return `${TIME_PREFIX}${serverId}:${userId}`;
}

export function newForYouStorageKey(serverId: string, userId: string): string {
  return `${WEEK_PREFIX}${serverId}:${userId}`;
}

/** What the clock is read for: the part of the day and the day (a new week starts at midnight). */
const clockKey = (at: Date): string => `${partKey(at)}|${localDay(at.toISOString())}`;

/**
 * The clock, moved on when the next part of the day starts, at midnight (Monday's starts a new
 * week), and when the tab is shown again.
 */
export function usePartClock(initial?: Date): Date {
  const [now, setNow] = useState(() => initial ?? new Date());
  useEffect(() => {
    if (initial) return;
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0);
    const next = Math.min(nextPartChange(now).getTime(), midnight.getTime());
    const wait = Math.max(1_000, next - Date.now() + 1_000);
    const timer = setTimeout(() => setNow(new Date()), wait);
    const onShow = () => {
      if (document.visibilityState === 'visible' && clockKey(new Date()) !== clockKey(now))
        setNow(new Date());
    };
    document.addEventListener('visibilitychange', onShow);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onShow);
    };
  }, [now, initial]);
  return now;
}

/** The inputs both builders read: the same queries (and cache) as the daily mixes. */
function useMixInputs(wanted: boolean, now: Date, withTags = true) {
  const session = useSession().session;
  const userKey = session ? `${session.server.id}:${session.userId}` : null;
  const history = useHistory();
  const hub = useStoreValue(hubStore);
  const day = localDay(now.toISOString());
  const logOpen = history.ready && history.key !== null && history.key === userKey;
  const events = useQuery({
    queryKey: ['daily-mixes', 'log', history.key, history.version, day],
    queryFn: () => getListeningLog()?.events({ from: lastDays(90).from }) ?? Promise.resolve([]),
    enabled: wanted && logOpen,
    staleTime: Number.POSITIVE_INFINITY,
    placeholderData: (previous) => previous,
  });
  const tags = useQuery({
    queryKey: ['daily-mixes', 'tags', hub.userId, day],
    queryFn: () => hub.client!.tags(),
    enabled: wanted && withTags && !!hub.client,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
  const tagsFailed = !!hub.client && tags.isError;
  const tagsSettled = !hub.client || tags.isSuccess || tagsFailed;
  const plays = events.isError ? [] : events.data;
  const readAt = events.dataUpdatedAt || events.errorUpdatedAt;
  const table: Record<string, SongTags> | undefined = tags.data?.tags;
  return { session, userKey, hub, plays, readAt, table, tagsFailed, tagsSettled };
}

export interface TimeMixState {
  status: 'loading' | 'ready';
  mix: TimeMix | null;
}

/** The mix for this part of the day: built once per part, the same until the next part starts. */
export function useTimeOfDayMix(at?: Date): TimeMixState {
  const now = usePartClock(at);
  const key = partKey(now);
  const session = useSession().session;
  const storageKey = session ? timeMixStorageKey(session.server.id, session.userId) : null;
  const { snapshot, ready } = useLibrary();
  const [saved, setSaved] = useState(0);
  const stored = useMemo(() => {
    void saved;
    return storageKey && ready ? restoreTimeMix(read(storageKey), key, snapshot.tracks) : null;
  }, [storageKey, ready, key, snapshot.tracks, saved]);
  const wanted = ready && !!storageKey && !stored;
  const input = useMixInputs(wanted, now);
  const { userKey, plays, readAt, table, tagsFailed, tagsSettled } = input;
  const built = useMemo(() => {
    if (!wanted || !userKey || !plays || !tagsSettled) return undefined;
    return buildTimeOfDayMix({
      tracks: snapshot.tracks,
      events: plays,
      tags: (id) => table?.[id],
      seed: userKey,
      // The part is the one `now` is in; every play up to the read counts.
      now: readAt && partKey(new Date(readAt)) === key ? new Date(readAt) : now,
    });
  }, [wanted, userKey, plays, tagsSettled, table, snapshot.tracks, readAt, key, now]);
  useEffect(() => {
    if (!storageKey || !built || tagsFailed) return;
    write(storageKey, storeTimeMix(built));
    setSaved((n) => n + 1);
  }, [storageKey, built, tagsFailed]);
  if (stored) return { status: 'ready', mix: stored };
  return { status: built === undefined ? 'loading' : 'ready', mix: built ?? null };
}

export interface NewForYouState {
  status: 'loading' | 'ready';
  mix: NewForYou | null;
  /** Takes a song out of this week's list (after Not for me). */
  drop: (songId: string) => void;
}

/** This week's New for you: built at the first open of the week, the same until Monday. */
export function useNewForYou(at?: Date): NewForYouState {
  const now = usePartClock(at);
  const week = weekOf(now);
  const session = useSession().session;
  const storageKey = session ? newForYouStorageKey(session.server.id, session.userId) : null;
  const { snapshot, ready } = useLibrary();
  const [saved, setSaved] = useState(0);
  const stored = useMemo(() => {
    void saved;
    return storageKey && ready
      ? restoreNewForYou(read(storageKey), week, snapshot.tracks, hiddenDiscoverSongs())
      : null;
  }, [storageKey, ready, week, snapshot.tracks, saved]);
  const wanted = ready && !!storageKey && !stored;
  // The week's fit reads language, era, genre and artist; it does not wait on the hub's tags.
  const input = useMixInputs(wanted, now, false);
  const { userKey, hub, plays } = input;
  const discover = useQuery({
    queryKey: ['new-for-you', 'discover', hub.userId, week],
    queryFn: () => {
      const { songs, have } = discoverSeeds(snapshot.tracks, requestsStore.get().values());
      // A one-off ask: no seeds kept for the hub's weekly refresh, nothing fetched by itself.
      return hub.client!.discover({ songs, have, transient: true });
    },
    enabled: wanted && !!hub.client && snapshot.tracks.length > 0,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
  const discoverFailed = !!hub.client && discover.isError;
  const discoverSettled =
    !hub.client || !snapshot.tracks.length || discover.isSuccess || discoverFailed;
  const built = useMemo(() => {
    if (!wanted || !userKey || !plays || !discoverSettled) return undefined;
    return buildNewForYou({
      tracks: snapshot.tracks,
      events: plays,
      picks: discover.data?.songs ?? [],
      hidden: hiddenDiscoverSongs(),
      week,
      seed: userKey,
      now,
    });
  }, [wanted, userKey, plays, discoverSettled, snapshot.tracks, discover.data, week, now]);
  // Not kept when the hub failed, so its songs come in at the next open; an empty week neither.
  useEffect(() => {
    if (!storageKey || !built || discoverFailed) return;
    if (!built.library.length && !built.catalogue.length) return;
    write(storageKey, storeNewForYou(built));
    setSaved((n) => n + 1);
  }, [storageKey, built, discoverFailed]);
  const drop = (songId: string) => {
    const current = stored ?? built;
    if (!storageKey || !current) return;
    write(
      storageKey,
      storeNewForYou({
        ...current,
        library: current.library.filter((t) => t.id !== songId),
        catalogue: current.catalogue.filter((p) => p.song.id !== songId),
      }),
    );
    setSaved((n) => n + 1);
  };
  if (stored) return { status: 'ready', mix: stored, drop };
  return { status: built === undefined ? 'loading' : 'ready', mix: built ?? null, drop };
}

/** For tests: forget a user's kept time-of-day mix and week. */
export function forgetMoreMixes(serverId: string, userId: string): void {
  forget(timeMixStorageKey(serverId, userId));
  forget(newForYouStorageKey(serverId, userId));
}
