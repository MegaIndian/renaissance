/**
 * Import playlists (F62): a song asked for by a Spotify import goes into the playlist that import
 * made once it is Ready, for every profile and playlist that asked. One Jellyfin write at a time,
 * so two songs landing together never race on the same playlist. A link whose write failed (Jellyfin
 * away) stays waiting and `sweep` tries it again; a playlist that is gone is never tried again.
 */
import type { MusicRequest } from '@renaissance/core';

import type { Stores } from '../db/index.js';
import type { PlaylistLink } from '../db/requests.js';
import type { JellyfinLibrary } from '../jellyfin/library.js';
import type { Logger } from '../log.js';

export function importPlaylists(deps: {
  stores: Stores;
  library: JellyfinLibrary;
  log: Pick<Logger, 'warn'>;
}) {
  const { stores, library, log } = deps;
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

    /** A song the server already had: straight into the playlist, no request needed. */
    addNow(link: Omit<PlaylistLink, 'id' | 'requestId'>, itemId: string): Promise<void> {
      return serial(async () => {
        try {
          await library.addToPlaylist(link.playlistId, itemId, link.profile);
        } catch (error) {
          log.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'could not add a song already on the server to its import playlist',
          );
        }
      });
    },

    /** Ready requests whose playlist write failed earlier: try each again. */
    sweep(): Promise<void> {
      return serial(async () => {
        const byRequest = new Map<string, PlaylistLink[]>();
        for (const link of stores.requests.waitingReadyPlaylists())
          byRequest.set(link.requestId, [...(byRequest.get(link.requestId) ?? []), link]);
        for (const [id, links] of byRequest) {
          const request = stores.requests.get(id);
          const itemId = request ? await itemFor(request) : undefined;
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
