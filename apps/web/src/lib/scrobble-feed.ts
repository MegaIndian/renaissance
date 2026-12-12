/**
 * Scrobbling (F60), the player's half, loaded in its own chunk once the player exists: the core
 * tracker turns the player's updates into "now playing" and finished listens, and they go to the
 * hub, which holds the accounts, the queue and the retries. A listen the hub could not take (the
 * hub or the network is away) waits in this browser and is sent again with backoff. Samples never
 * reach the player (they play through `./preview`), so they are never reported.
 */
import { HubClientError, current as currentTrack } from '@renaissance/core';
import type { Player, PlayerSnapshot, Track } from '@renaissance/core';
import { ScrobbleTracker, scrobbleClient } from '@renaissance/core/scrobble';
import type { ListenInput, ScrobbleSong, ScrobbleStatus } from '@renaissance/core/scrobble';

import { hubStore } from './hub';
import { sessionStore } from './session';

/** The most listens kept in this browser while the hub is away. */
export const OUTBOX_MAX = 500;
export const OUTBOX_RETRY_MS = 30_000;
export const OUTBOX_RETRY_MAX_MS = 30 * 60_000;
/** How long a status answer decides whether anything is sent at all. */
const STATUS_TTL_MS = 10 * 60_000;

const outboxKey = (userId: string) => `renaissance.scrobble.outbox.${userId}`;
/** One play: the song and when it started. */
const listenKey = (input: ListenInput) => `${input.song.id}@${input.listenedAt}`;

/** The song as the services want it, or null when it lacks a title or an artist. */
export function scrobbleSong(track: Track, mediaDuration: number): ScrobbleSong | null {
  const title = track.title.trim();
  const artist = track.artistName.trim();
  const duration = track.duration > 0 ? track.duration : mediaDuration;
  if (!title || !artist || !(duration > 0)) return null;
  return {
    id: track.id,
    title,
    artist,
    ...(track.albumTitle?.trim() ? { album: track.albumTitle.trim() } : {}),
    ...(track.albumArtistName?.trim() ? { albumArtist: track.albumArtistName.trim() } : {}),
    duration,
    ...(track.trackNumber && track.trackNumber > 0 ? { trackNumber: track.trackNumber } : {}),
  };
}

export function readOutbox(userId: string): ListenInput[] {
  try {
    const raw = localStorage.getItem(outboxKey(userId));
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? (parsed as ListenInput[]) : [];
  } catch {
    return [];
  }
}

function writeOutbox(userId: string, items: ListenInput[]): void {
  try {
    if (items.length === 0) localStorage.removeItem(outboxKey(userId));
    else localStorage.setItem(outboxKey(userId), JSON.stringify(items.slice(-OUTBOX_MAX)));
  } catch {
    /* storage full or blocked: the listen is lost, playback is not affected */
  }
}

/** Whether the hub should hear about plays at all: on, and at least one service connected. */
let active: { value: boolean; at: number } | null = null;

/** Settings shares what the hub answered, so a change there applies to the next song at once. */
export function noteScrobbleStatus(status: ScrobbleStatus | null): void {
  active = status
    ? {
        value:
          status.enabled &&
          ((status.lastfm.available && status.lastfm.connected) || status.listenbrainz.connected),
        at: Date.now(),
      }
    : null;
}

async function isActive(): Promise<boolean> {
  const client = hubStore.get().client;
  if (!client) return false;
  if (active && Date.now() - active.at < STATUS_TTL_MS) return active.value;
  try {
    noteScrobbleStatus(await scrobbleClient(client).status());
  } catch {
    // The hub is away: keep listens in the outbox rather than dropping them.
    return active?.value ?? true;
  }
  return active?.value ?? false;
}

/** A failure worth trying again later: no answer, or the hub's own trouble. */
function retryable(error: unknown): boolean {
  return (
    !(error instanceof HubClientError) ||
    error.status >= 500 ||
    error.status === 401 ||
    error.status === 429
  );
}

export interface Feed {
  /** Sends what waits in the outbox now; resolves to how many went. */
  drain(): Promise<number>;
  stop(): void;
}

export function attachScrobbling(player: Pick<Player, 'subscribe' | 'snapshot'>): Feed {
  let retryMs = OUTBOX_RETRY_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let draining: Promise<number> | null = null;

  const userId = (): string | undefined => sessionStore.get().session?.userId;

  function schedule(): void {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void drain();
    }, retryMs);
    retryMs = Math.min(retryMs * 2, OUTBOX_RETRY_MAX_MS);
  }

  function keep(input: ListenInput): void {
    const id = userId();
    if (!id) return;
    const waiting = readOutbox(id);
    if (!waiting.some((w) => listenKey(w) === listenKey(input)))
      writeOutbox(id, [...waiting, input]);
    schedule();
  }

  async function send(input: ListenInput): Promise<boolean> {
    const client = hubStore.get().client;
    if (!client) return false;
    try {
      await scrobbleClient(client).listen(input);
      return true;
    } catch (error) {
      // A listen the hub turned down (a bad body) would be turned down again: let it go.
      return !retryable(error);
    }
  }

  function drain(): Promise<number> {
    if (draining) return draining;
    draining = (async () => {
      const id = userId();
      if (!id) return 0;
      let sent = 0;
      const done = new Set<string>();
      for (const input of readOutbox(id)) {
        if (!(await send(input))) break;
        done.add(listenKey(input));
        sent += 1;
      }
      // Only what this pass sent leaves: listens kept meanwhile, here or in another tab, stay.
      const rest = readOutbox(id).filter((w) => !done.has(listenKey(w)));
      writeOutbox(id, rest);
      if (rest.length > 0) schedule();
      else retryMs = OUTBOX_RETRY_MS;
      return sent;
    })().finally(() => {
      draining = null;
    });
    return draining;
  }

  const tracker = new ScrobbleTracker({
    nowPlaying(song) {
      void isActive().then((on) => {
        const client = hubStore.get().client;
        if (on && client)
          void scrobbleClient(client)
            .nowPlaying({ song })
            .catch(() => undefined);
      });
    },
    listen(input) {
      void isActive().then(async (on) => {
        if (!on) return;
        if (await send(input)) {
          if (readOutbox(userId() ?? '').length > 0) void drain();
        } else keep(input);
      });
    },
  });

  const feed = (snapshot: PlayerSnapshot): void => {
    const track = currentTrack(snapshot.queue);
    const key = snapshot.queue.keys[snapshot.queue.index];
    tracker.update({
      song: track ? scrobbleSong(track, snapshot.duration) : null,
      key: key ?? null,
      status: snapshot.status,
      position: snapshot.position,
    });
  };
  const unsubscribe = player.subscribe(feed);
  feed(player.snapshot);

  const online = (): void => {
    retryMs = OUTBOX_RETRY_MS;
    void drain();
  };
  if (typeof window !== 'undefined') window.addEventListener('online', online);
  // What an earlier visit could not send goes once the hub is there.
  let lastClient = hubStore.get().client;
  const stopHub = hubStore.subscribe(({ client }) => {
    if (client === lastClient) return;
    lastClient = client;
    // Another person (or none): what the last one had switched on says nothing about them.
    active = null;
    if (client) void drain();
  });
  if (hubStore.get().client) void drain();

  return {
    drain,
    stop() {
      unsubscribe();
      stopHub();
      if (timer) clearTimeout(timer);
      if (typeof window !== 'undefined') window.removeEventListener('online', online);
    },
  };
}
