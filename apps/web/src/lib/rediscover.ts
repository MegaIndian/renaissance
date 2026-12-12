/**
 * Rediscover (F45) on web: core's `rediscover` over the library snapshot (the server's favourites,
 * play counts and last-played dates) and this user's listening log (F47), read again when a play is
 * logged. "Not now" keeps a date per item in localStorage, per server and user, and every change
 * toasts with an undo. Loaded with the Home row and the page, never with the shell.
 */
import { activeSnoozes, createStore, rediscover, snooze, unsnooze } from '@renaissance/core';
import type {
  RediscoverPick,
  RediscoverResult,
  RediscoverSnoozes,
  Session,
  Track,
} from '@renaissance/core';
import { useQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useEffect, useMemo } from 'react';

import { addToQueue, cachedAlbumTracks, cachedArtistTracks, playNow } from './actions';
import { getListeningLog, useHistory } from './history';
import { artistNameOf, titleOf } from './names';
import { useLibrary, useSession } from './queries';
import { toast } from './toast';
import { useStoreValue } from './useStore';

/** Plays from Rediscover are logged as Home's: it is a Home row and its "See all". */
export const REDISCOVER_SOURCE = { kind: 'home' } as const;

const PREFIX = 'renaissance.rediscover.';

interface SnoozeState {
  /** `server:user` the map belongs to; `null` before anyone signs in. */
  key: string | null;
  snoozes: RediscoverSnoozes;
}

export const snoozeStore = createStore<SnoozeState>({ key: null, snoozes: {} });

export function snoozeStorageKey(serverId: string, userId: string): string {
  return `${PREFIX}${serverId}:${userId}`;
}

/** The stored map, or `null` when storage is refused (a private window). */
function read(key: string): RediscoverSnoozes | null {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFIX + key) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') out[k] = v;
    return activeSnoozes(out);
  } catch {
    return null;
  }
}

function write(key: string, snoozes: RediscoverSnoozes): void {
  try {
    if (Object.keys(snoozes).length) localStorage.setItem(PREFIX + key, JSON.stringify(snoozes));
    else localStorage.removeItem(PREFIX + key);
  } catch {
    // Storage refused (a private window): "Not now" lasts for this tab only.
  }
}

/**
 * The map for this user. Storage is the truth, read again before every change so a choice made in
 * another tab is kept; the store stands in only when storage is refused.
 */
function snoozesFor(key: string): RediscoverSnoozes {
  const stored = read(key);
  if (stored) return stored;
  const state = snoozeStore.get();
  return state.key === key ? state.snoozes : {};
}

function setSnoozes(key: string, snoozes: RediscoverSnoozes): void {
  snoozeStore.set({ key, snoozes });
  write(key, snoozes);
}

function userKey(session: Session | null | undefined): string | null {
  return session ? `${session.server.id}:${session.userId}` : null;
}

export interface RediscoverState {
  /** `loading` until the library cache and the log have been read. */
  status: 'loading' | 'ready';
  result: RediscoverResult;
}

const NONE: RediscoverResult = { tracks: [], albums: [], artists: [], hidden: 0 };

/** What the signed-in user can rediscover, refreshed as plays and the library change. */
export function useRediscover(): RediscoverState {
  const session = useSession().session;
  const key = userKey(session);
  const history = useHistory();
  const { snapshot, ready } = useLibrary();
  const snoozeState = useStoreValue(snoozeStore);
  // Until the effect below loads this user's map into the store, it is read from storage here.
  const snoozes = useMemo(
    () => (key && snoozeState.key === key ? snoozeState.snoozes : key ? snoozesFor(key) : {}),
    [key, snoozeState],
  );
  useEffect(() => {
    if (!key) return;
    if (snoozeStore.get().key !== key) snoozeStore.set({ key, snoozes: snoozesFor(key) });
    // "Not now" in another tab shows here too.
    const onStorage = (event: StorageEvent): void => {
      if (event.key === PREFIX + key) snoozeStore.set({ key, snoozes: snoozesFor(key) });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key]);
  const logOpen = history.ready && history.key !== null && history.key === key;
  // The whole log is read, so not on every logged play: when the row or page opens, then at most
  // every ten minutes while it stays open. A play elsewhere reaches the picks sooner through the
  // server's last-played date in the library snapshot.
  const events = useQuery({
    queryKey: ['rediscover', history.key],
    queryFn: () => getListeningLog()?.events() ?? Promise.resolve([]),
    enabled: logOpen,
    staleTime: 10 * 60_000,
    refetchInterval: 10 * 60_000,
  });
  // The day, not the instant: the picks move once a day, not on every render.
  const day = new Date().toDateString();
  const result = useMemo(
    () => (key ? rediscover(snapshot, events.data ?? [], { snoozes, now: new Date(day) }) : NONE),
    [key, snapshot, events.data, snoozes, day],
  );
  const waiting = !ready || (logOpen ? !events.data : !history.ready);
  return { status: waiting ? 'loading' : 'ready', result };
}

/** What a pick's name is on screen. */
export function pickTitle(pick: RediscoverPick, t: TFunction): string {
  return pick.kind === 'artist' ? artistNameOf(pick.item, t) : titleOf(pick.item, t);
}

/** The songs behind a pick: the song, the album in order, or the artist's most played first. */
export function tracksOf(pick: RediscoverPick): Track[] {
  if (pick.kind === 'track') return [pick.item];
  if (pick.kind === 'album') return cachedAlbumTracks(pick.item.id);
  return [...cachedArtistTracks(pick.item.id)].sort((a, b) => b.playCount - a.playCount);
}

export function playPick(pick: RediscoverPick, t: TFunction): void {
  const tracks = tracksOf(pick);
  // Core leaves out picks with no song in the library; a sync between the two can still empty one.
  if (tracks.length) playNow(tracks, 0, REDISCOVER_SOURCE);
  else toast(t('error.failed'), { tone: 'danger' });
}

export function queuePick(pick: RediscoverPick, t: TFunction): void {
  const tracks = tracksOf(pick);
  if (tracks.length) addToQueue(tracks, t, REDISCOVER_SOURCE);
  else toast(t('error.failed'), { tone: 'danger' });
}

function current(): string | null {
  return snoozeStore.get().key;
}

/** "Not now": hide the pick for a while (core's `SNOOZE_DAYS`), with an undo. */
export function notNow(pick: RediscoverPick, t: TFunction): void {
  const key = current();
  if (!key) return;
  setSnoozes(key, snooze(snoozesFor(key), pick.kind, pick.item.id));
  toast(t('rediscover.hiddenToast', { title: pickTitle(pick, t) }), {
    undo: () => {
      if (current() === key) setSnoozes(key, unsnooze(snoozesFor(key), pick.kind, pick.item.id));
    },
  });
}

/** Bring every hidden pick back, with an undo that hides them again. */
export function showHidden(t: TFunction): void {
  const key = current();
  if (!key) return;
  const before = snoozesFor(key);
  setSnoozes(key, {});
  toast(t('rediscover.shownAgain'), {
    undo: () => {
      if (current() === key) setSnoozes(key, { ...snoozesFor(key), ...activeSnoozes(before) });
    },
  });
}

/** For tests. */
export function resetRediscoverForTests(): void {
  snoozeStore.set({ key: null, snoozes: {} });
}
