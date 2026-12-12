/**
 * The Ask answer's plumbing (F75, F76): the hub client for `POST /ask` and the app's own side of an
 * answer (play, queue, make a playlist), each returning how to undo it. Loaded with the answer
 * chunk only, never with the shell.
 */
import { createAskClient } from '@renaissance/core/ask';
import type { AskAction, AskClient } from '@renaissance/core/ask';
import type { Track } from '@renaissance/core';
import type { TFunction } from 'i18next';

import { addToQueue, cachedAlbumTracks, cachedArtistTracks, playNow } from './actions';
import { hubStore } from './hub';
import { libraryStore } from './library';
import { getPlayer } from './player';
import { createPlaylist, deletePlaylist } from './playlist-actions';
import { sessionStore } from './session';

/** Where the client comes from; tests swap `make`. Null while signed out or with no hub. */
export const askClientSource = {
  make(): AskClient | null {
    const { client } = hubStore.get();
    const { session } = sessionStore.get();
    return client && session ? createAskClient({ url: client.url, token: session.token }) : null;
  },
};

/** The ids an action named, as songs this device holds; an id it does not hold is left out. */
export function tracksFor(action: AskAction): Track[] {
  const input = action.input as { itemId?: unknown; kind?: unknown; trackIds?: unknown };
  const { tracks } = libraryStore.get().snapshot;
  if (action.tool === 'play' && typeof input.itemId === 'string') {
    if (input.kind === 'album') return cachedAlbumTracks(input.itemId);
    if (input.kind === 'artist') return cachedArtistTracks(input.itemId);
    const track = tracks.find((x) => x.id === input.itemId);
    return track ? [track] : [];
  }
  const ids = Array.isArray(input.trackIds)
    ? input.trackIds.filter((x): x is string => typeof x === 'string')
    : [];
  const byId = new Map(tracks.map((x) => [x.id, x]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

export class NotInLibrary extends Error {
  constructor() {
    super('not in library');
    this.name = 'NotInLibrary';
  }
}

/**
 * Does an app action; resolves with its undo. Throws `NotInLibrary` when this device's library
 * does not hold the songs yet (a sync behind the hub).
 */
export async function perform(action: AskAction, t: TFunction): Promise<() => Promise<void>> {
  const tracks = tracksFor(action);
  if (tracks.length === 0) throw new NotInLibrary();
  const player = getPlayer();
  if (action.tool === 'play') {
    const before = player.snapshot;
    playNow(tracks);
    return async () => {
      if (before.queue.items.length > 0) player.restore(before.queue, before.position);
      else player.clear();
    };
  }
  if (action.tool === 'queue') {
    const length = player.snapshot.queue.items.length;
    addToQueue(tracks, t);
    return async () => {
      const now = getPlayer();
      // The queue moved on since (another add, a removal): nothing is taken out blindly.
      if (now.snapshot.queue.items.length !== length + tracks.length)
        throw new Error('queue moved');
      for (let i = 0; i < tracks.length; i++) now.removeAt(length);
    };
  }
  if (action.tool === 'make_playlist') {
    const name = typeof action.input.name === 'string' ? action.input.name : '';
    const playlist = await createPlaylist(
      name,
      tracks.map((x) => x.id),
      t,
    );
    if (!playlist) throw new Error('playlist');
    return async () => {
      if (!(await deletePlaylist(playlist, t, { quiet: true }))) throw new Error('undo');
    };
  }
  throw new Error(`not an app action: ${action.tool}`);
}
