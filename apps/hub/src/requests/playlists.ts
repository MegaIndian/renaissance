/**
 * Import playlists (F62): a song asked for by a Spotify import goes into the playlist that import
 * made once it is Ready, for every profile and playlist that asked. One Jellyfin write at a time,
 * so two songs landing together never race on the same playlist. A link whose write failed (Jellyfin
 * away) stays waiting and `sweep` tries it again; a playlist that is gone is never tried again.
 *
 * Who may write: the hub's key acts for the profile that asked (its Jellyfin user id), and Jellyfin
 * (10.10 or later) adds only for the playlist's owner or a user it is shared with for editing. A
 * playlist id that is someone else's answers 403, which counts as gone.
 */
import type { MusicRequest } from '@renaissance/core';

import type { Stores } from '../db/index.js';
import type { PendingAdd, PlaylistLink } from '../db/requests.js';
import type { JellyfinLibrary } from '../jellyfin/library.js';
import type { Logger } from '../log.js';

/** How often failed playlist writes are tried again. */
export const PLAYLIST_SWEEP_MS = 60 * 60 * 1000;

/** A song already on the server that Jellyfin has not taken in this long is given up on. */
export const PENDING_ADD_MAX_MS = 7 * 24 * 60 * 60 * 1000;

export function importPlaylists(deps: {
  stores: Stores;
  library: JellyfinLibrary;
  log: Pick<Logger, 'warn'>;
  now?: () => number;
}) {
  const { stores, library, log } = deps;
  const now = deps.now ?? Date.now;
  let chain: Promise<void> = Promise.resolve();

  /** Runs `job` after every write before it; never rejects. */
  function serial(job: () => Promise<void>): Promise<void> {
    chain = chain.then(job).catch((error: unknown) => {
      log.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'import playlist write failed',
      );
    });
    return chain;
  }

  async function put(links: readonly PlaylistLink[], itemId: string): Promise<void> {
    for (const link of links) {
      try {
        const result = await library.addToPlaylist(link.playlistId, itemId, link.profile);
        if (result === 'gone')
          log.warn({ request: link.requestId }, 'import playlist is gone; song left out');
        stores.requests.markAppended(link.id);
      } catch (error) {
        log.warn(
          {
            request: link.requestId,
            error: error instanceof Error ? error.message : String(error),
          },
          'could not add the song to its import playlist; tried again later',
        );
      }
    }
  }

  async function putPending(add: PendingAdd): Promise<void> {
    try {
      const result = await library.addToPlaylist(add.playlistId, add.itemId, add.profile);
      if (result === 'gone') log.warn({ playlist: add.playlistId }, 'import playlist is gone');
      stores.requests.addDone(add.id);
    } catch (error) {
      log.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'could not add a song already on the server to its import playlist; tried again later',
      );
    }
  }

  /** The library item a Ready request brought in, by the song that arrived. */
  async function itemFor(request: MusicRequest): Promise<string | undefined> {
    const name = request.matched ?? { title: request.title, artist: request.artist };
    const input: Parameters<JellyfinLibrary['find']>[0] = {
      kind: 'track',
      title: name.title,
      artist: name.artist,
    };
    if (request.recordingId) input.recordingId = request.recordingId;
    const found = await library.find(input).catch(() => undefined);
    return found?.item.Id;
  }

  return {
    /** A request turned Ready: its song goes into each import playlist waiting for it. */
    ready(request: MusicRequest): Promise<void> {
      if (request.kind !== 'track') return Promise.resolve();
      return serial(async () => {
        const links = stores.requests.waitingPlaylists(request.id);
        if (links.length === 0) return;
        const itemId = await itemFor(request);
        if (!itemId) {
          log.warn({ request: request.id }, 'Ready song not listed yet; playlist add waits');
          return;
        }
        await put(links, itemId);
      });
    },

    /**
     * A song the server already had: straight into the playlist, no request needed. Kept in the
     * store until Jellyfin took it, so a write that failed is tried again by `sweep`.
     */
    addNow(link: Omit<PlaylistLink, 'id' | 'requestId' | 'name'>, itemId: string): Promise<void> {
      const id = stores.requests.queueAdd({
        profile: link.profile,
        playlistId: link.playlistId,
        itemId,
      });
      return serial(() =>
        putPending({ id, ...link, itemId, addedAt: new Date(now()).toISOString() }),
      );
    },

    /** Playlist writes that failed earlier (Jellyfin away): try each again. */
    sweep(): Promise<void> {
      return serial(async () => {
        for (const add of stores.requests.pendingAdds()) {
          if (now() - Date.parse(add.addedAt) > PENDING_ADD_MAX_MS) {
            log.warn({ playlist: add.playlistId }, 'gave up adding a song to its import playlist');
            stores.requests.addDone(add.id);
          } else await putPending(add);
        }
        const byRequest = new Map<string, PlaylistLink[]>();
        for (const link of stores.requests.waitingReadyPlaylists())
          byRequest.set(link.requestId, [...(byRequest.get(link.requestId) ?? []), link]);
        for (const [id, links] of byRequest) {
          const request = stores.requests.get(id);
          // Only songs go into a playlist; an album's title would find the wrong track.
          if (request?.kind !== 'track') {
            for (const link of links) stores.requests.markAppended(link.id);
            continue;
          }
          const itemId = await itemFor(request);
          if (itemId) await put(links, itemId);
        }
      });
    },

    /** Resolves once every write asked for so far is done (tests, shutdown). */
    idle(): Promise<void> {
      return chain;
    },
  };
}
export type ImportPlaylists = ReturnType<typeof importPlaylists>;
