/**
 * Songs on the Apple Watch (F55, ADR 0040), the phone's half. "Send to watch" plans what the watch
 * still needs and whether it fits, then hands the native module token-free addresses and the
 * Authorization header; the module downloads each song on the phone and transfers the file, so the
 * watch never holds the token or talks to the server. The watch's plays come back here, are kept on
 * the phone (the watch may then forget them) and are reported to Jellyfin with the time they
 * happened, retried until the server takes them.
 */
import { ServerError, createStore } from '@renaissance/core';
import * as Crypto from 'expo-crypto';
import type { Session, Track } from '@renaissance/core';
import type { TFunction } from 'i18next';
import { useEffect, useState } from 'react';
import { z } from 'zod';

import { RenaissanceWatch } from '../../modules/renaissance-watch';
import type {
  RenaissanceWatchModule,
  WatchSendProgress,
  WatchSendRequest,
} from '../../modules/renaissance-watch';
import { i18n } from './i18n';
import { getItem, setItem, setItemDurably } from './kv';
import { titleOf } from './names';
import { sessionStore } from './session';
import { toast } from './toast';

/** The most a song on the watch takes: MP3 or AAC at 192 kbps (about 1.4 MB a minute). */
export const WATCH_MAX_BITRATE = 192_000;

const summarySchema = z.object({
  kind: z.literal('library'),
  used: z.number().nonnegative(),
  cap: z.number().positive(),
  trackIds: z.array(z.string()),
  fullAt: z.number().optional(),
});

/** What the watch last said it holds. */
export type WatchLibrarySummary = z.infer<typeof summarySchema>;

export function parseWatchLibrary(raw: unknown): WatchLibrarySummary | null {
  const parsed = summarySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** About how many bytes a song takes on the watch: its length at its bitrate, at most the cap. */
export function estimateWatchBytes(track: Track): number {
  const bitrate = Math.min(track.bitrate || WATCH_MAX_BITRATE, WATCH_MAX_BITRATE);
  return Math.ceil(((track.duration || 0) * bitrate) / 8);
}

export interface WatchSendPlan {
  /** The songs the watch does not have yet, in order. */
  send: Track[];
  /** Songs already on the watch. */
  already: number;
  /** About how much room `send` needs. */
  bytes: number;
  /** Room left on the watch, or null when the watch has not said (it then refuses what overflows). */
  free: number | null;
  fits: boolean;
}

export function planWatchSend(
  tracks: readonly Track[],
  summary: WatchLibrarySummary | null,
): WatchSendPlan {
  const have = new Set(summary?.trackIds ?? []);
  const seen = new Set<string>();
  const send: Track[] = [];
  for (const track of tracks) {
    if (have.has(track.id) || seen.has(track.id)) continue;
    seen.add(track.id);
    send.push(track);
  }
  const bytes = send.reduce((sum, track) => sum + estimateWatchBytes(track), 0);
  const free = summary ? Math.max(0, summary.cap - summary.used) : null;
  return {
    send,
    already: new Set(tracks.map((x) => x.id).filter((id) => have.has(id))).size,
    bytes,
    free,
    fits: free === null || bytes <= free,
  };
}

/**
 * The account a song was sent by, as the watch knows it: a random id per server and user, kept on
 * the phone, so the watch holds neither the server's address nor the user id. A play on the watch is
 * reported only for the account it names.
 */
export function accountKey(session: Session): string {
  const key = `${ACCOUNT_KEY}.${session.server.id}:${session.userId}`;
  const known = getItem(key);
  if (known) return known;
  const created = Crypto.randomUUID();
  setItem(key, created);
  return created;
}

/** What the person is sending: one song, an album or a playlist. */
export interface WatchSendTarget {
  kind: 'song' | 'album' | 'playlist';
  id: string;
  title: string;
  subtitle: string;
  tracks: readonly Track[];
}

const ACCOUNT_KEY = 'renaissance.watch.account';

/** "120 MB" for the toasts and Settings. */
export function formatBytes(bytes: number, language: string): string {
  const mb = bytes / 1_000_000;
  const value = mb >= 1000 ? mb / 1000 : mb;
  const unit = mb >= 1000 ? 'GB' : 'MB';
  const digits = value < 10 && unit === 'GB' ? 1 : 0;
  return `${new Intl.NumberFormat(language === 'gu' ? 'gu-IN-u-nu-latn' : language, {
    maximumFractionDigits: digits,
  }).format(value)} ${unit}`;
}

/**
 * "Send to watch": what the watch lacks goes to the native queue; a toast says what happened, and
 * its undo stops the sending. Returns how many songs were queued.
 */
export function sendToWatch(
  target: WatchSendTarget,
  t: TFunction,
  module: RenaissanceWatchModule | null = RenaissanceWatch,
): number {
  const { adapter, session } = sessionStore.get();
  if (!module || !adapter || !session) return 0;
  const plan = planWatchSend(target.tracks, parseWatchLibrary(module.watchLibrary()));
  const language = i18n.language;
  if (!plan.fits) {
    toast(
      t('watch.noRoom', {
        needed: formatBytes(plan.bytes, language),
        free: formatBytes(plan.free ?? 0, language),
      }),
      { tone: 'danger' },
    );
    return 0;
  }
  const account = accountKey(session);
  const request: WatchSendRequest = {
    collection: {
      id: target.id,
      kind: target.kind,
      title: target.title,
      subtitle: target.subtitle,
      trackIds: [...new Set(target.tracks.map((x) => x.id))],
    },
    songs: plan.send.map((track) => ({
      trackId: track.id,
      url: adapter.portableAudioUrl(session, track, WATCH_MAX_BITRATE),
      title: titleOf(track, t),
      artist: track.artistName || t('library.unknownArtist'),
      album: track.albumTitle ?? '',
      duration: track.duration || 0,
      account,
    })),
    authorization: plan.send.length ? adapter.authorizationHeader(session.token) : '',
  };
  // The list goes even when every song is there already, so the album or playlist shows on the watch.
  const added = module.send(request);
  if (added < 0) {
    toast(t('watch.notReady'), { tone: 'danger' });
    return 0;
  }
  if (!plan.send.length) {
    toast(t('watch.alreadyThere', { title: target.title }));
    return 0;
  }
  if (added === 0) {
    toast(t('watch.alreadySending', { title: target.title }));
    return 0;
  }
  toast(t('watch.sending', { count: added }), { undo: () => module.cancelSends() });
  return added;
}

const IDLE: WatchSendProgress = { total: 0, sent: 0, failed: 0 };

/** The watch's library and how sending is going, live, for Settings. */
export function useWatchSend(module: RenaissanceWatchModule | null = RenaissanceWatch): {
  library: WatchLibrarySummary | null;
  progress: WatchSendProgress;
} {
  const [library, setLibrary] = useState(() => parseWatchLibrary(module?.watchLibrary()));
  const [progress, setProgress] = useState<WatchSendProgress>(() => module?.sendProgress() ?? IDLE);
  useEffect(() => {
    if (!module) return undefined;
    setLibrary(parseWatchLibrary(module.watchLibrary()));
    setProgress(module.sendProgress());
    const a = module.addListener('onWatchLibrary', (raw) => setLibrary(parseWatchLibrary(raw)));
    const b = module.addListener('onSendProgress', setProgress);
    return () => {
      a.remove();
      b.remove();
    };
  }, [module]);
  return { library, progress };
}

// MARK: Plays from the watch

/** A server item id (Jellyfin: 32 hex digits); nothing that could change the request's path. */
export const TRACK_ID = /^[A-Za-z0-9-]{1,64}$/;

const playSchema = z.object({
  id: z.number().int().positive(),
  trackId: z.string().regex(TRACK_ID),
  playedAt: z.number().int().positive(),
  account: z.string().max(400),
});

export type WatchPlay = z.infer<typeof playSchema>;

const PLAYS_KEY = 'renaissance.watch.plays';
/** Kept at most on the phone (as on the watch); the oldest go first. */
const PLAYS_LIMIT = 1000;
/** A play id is a time in ms; one more than a day ahead is junk (a clock jump) and is ignored. */
const FUTURE_MS = 24 * 60 * 60_000;
/** How long after a failure the phone tries the server again. */
export const PLAYS_RETRY_MS = 5 * 60_000;

interface PlaysState {
  pending: WatchPlay[];
  /** The highest play id taken from the watch; older copies that arrive again are ignored. */
  highest: number;
}

function loadPlays(): PlaysState {
  try {
    const raw: unknown = JSON.parse(getItem(PLAYS_KEY) ?? 'null');
    const parsed = z
      .object({ pending: z.array(playSchema), highest: z.number().nonnegative() })
      .safeParse(raw);
    if (parsed.success) return parsed.data;
  } catch {
    /* a damaged entry starts again */
  }
  return { pending: [], highest: 0 };
}

/** The plays waiting for the server, for tests and the debug screen. */
export const watchPlaysStore = createStore<PlaysState>({ pending: [], highest: 0 });

/**
 * Take the watch's plays and report them. Returns a stop function (for tests). Safe to call once
 * at startup.
 */
export function startWatchPlays(
  module: RenaissanceWatchModule | null = RenaissanceWatch,
  options: { retryMs?: number } = {},
): () => void {
  if (!module) return () => undefined;
  watchPlaysStore.set(loadPlays());
  let flushing = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const retryMs = options.retryMs ?? PLAYS_RETRY_MS;

  const save = (state: PlaysState) => {
    watchPlaysStore.set(state);
    setItem(PLAYS_KEY, JSON.stringify(state));
  };

  let again = false;
  const flush = async (): Promise<void> => {
    if (flushing) {
      // Plays that came in during a run are reported when it ends.
      again = true;
      return;
    }
    const { adapter, session } = sessionStore.get();
    if (!adapter || !session) return;
    flushing = true;
    again = false;
    const account = accountKey(session);
    try {
      for (const play of watchPlaysStore.get().pending) {
        if (play.account !== account) continue;
        try {
          await adapter.markPlayed(session, play.trackId, new Date(play.playedAt));
        } catch (error) {
          // A song the server no longer has is dropped; anything else waits for the next try.
          const status = error instanceof ServerError ? error.status : 0;
          if (status !== 404 && status !== 400) {
            if (retry) clearTimeout(retry);
            retry = setTimeout(() => {
              retry = undefined;
              void flush();
            }, retryMs);
            return;
          }
        }
        const state = watchPlaysStore.get();
        save({ ...state, pending: state.pending.filter((x) => x.id !== play.id) });
      }
    } finally {
      flushing = false;
    }
    if (again && !retry) await flush();
  };

  const plays = module.addListener('onPlays', (message) => {
    const list = z.array(z.unknown()).safeParse(message.plays);
    if (!list.success) return;
    const latest = Date.now() + FUTURE_MS;
    const valid = list.data
      .map((raw) => playSchema.safeParse(raw))
      .flatMap((x) => (x.success && x.data.id <= latest ? [x.data] : []));
    if (!valid.length) return;
    const state = watchPlaysStore.get();
    const known = new Set(state.pending.map((x) => x.id));
    const fresh = valid.filter((x) => x.id > state.highest && !known.has(x.id));
    const highest = Math.max(state.highest, ...valid.map((x) => x.id));
    const next = {
      pending: [...state.pending, ...fresh].sort((a, b) => a.id - b.id).slice(-PLAYS_LIMIT),
      highest,
    };
    watchPlaysStore.set(next);
    // The watch may forget the plays only once they are on the phone's disk.
    void setItemDurably(PLAYS_KEY, JSON.stringify(next)).then((stored) => {
      if (stored) module.ackPlays(highest);
    });
    void flush();
  });

  // A sign-in (or the same person back) reports what waited; a sign-out stops the sending.
  const keyOf = (session: Session | null) =>
    session ? `${session.server.id}:${session.userId}` : null;
  let userKey = keyOf(sessionStore.get().session);
  const unsubscribe = sessionStore.subscribe((state) => {
    const key = keyOf(state.session);
    if (key === userKey) return;
    if (userKey !== null) module.cancelSends();
    userKey = key;
    if (key) void flush();
  });
  void flush();

  return () => {
    plays.remove();
    unsubscribe();
    if (retry) clearTimeout(retry);
  };
}

/** A Track's title for the collection of one song. */
export function songTarget(track: Track, t: TFunction): WatchSendTarget {
  return {
    kind: 'song',
    id: track.id,
    title: titleOf(track, t),
    subtitle: track.artistName || t('library.unknownArtist'),
    tracks: [track],
  };
}
