/**
 * The Apple Watch remote, the phone's wiring (F54, ADR 0028): the player and the library go out to
 * the watch as a `WatchState`, and the watch's presses come back as commands to the same player and
 * the same heart the phone's screens use. The bridge runs from startup for the life of the app, so it
 * keeps working while the phone plays in the background. Without the native module (Android, web,
 * Jest without a stand-in) it does nothing.
 */
import type { Track } from '@renaissance/core';
import { useEffect, useState } from 'react';

import { RenaissanceWatch } from '../../modules/renaissance-watch';
import type { RenaissanceWatchModule, WatchLinkStatus } from '../../modules/renaissance-watch';
import { setFavorite } from './actions';
import { i18n } from './i18n';
import { libraryStore } from './library';
import { titleOf } from './names';
import { artworkUrl, getPlayer } from './player';
import {
  applyWatchCommand,
  parseWatchCommand,
  shouldSendWatchState,
  toWatchState,
} from './watch-protocol';
import type { WatchCommandTarget, WatchState } from './watch-protocol';

/** The artwork size asked of the server; the phone shrinks it to the watch's size itself. */
const ARTWORK_REQUEST_PX = 240;

/** Start the bridge; returns a stop function (for tests). Safe to call once at startup. */
export function startWatchBridge(
  module: RenaissanceWatchModule | null = RenaissanceWatch,
): () => void {
  if (!module) return () => undefined;
  const player = getPlayer();
  let last: WatchState | null = null;
  let ack = 0;

  // The library's heart is the truth (a like on another device arrives there); the queue's copy of a
  // song can be older. The id index is rebuilt only when the library's track list changes. A like
  // from the watch the server has not answered yet wins over both, so the state that acknowledges
  // the press carries it; a song the library does not hold keeps the server's answer.
  let index: { tracks: readonly Track[]; liked: Map<string, boolean> } | null = null;
  const inFlight = new Map<string, boolean>();
  const outsideLibrary = new Map<string, boolean>();
  const liked = (track: Track): boolean => {
    const { tracks } = libraryStore.get().snapshot;
    if (index?.tracks !== tracks) {
      index = { tracks, liked: new Map(tracks.map((x) => [x.id, x.isFavorite])) };
    }
    return (
      inFlight.get(track.id) ??
      index.liked.get(track.id) ??
      outsideLibrary.get(track.id) ??
      track.isFavorite
    );
  };

  const send = (force = false) => {
    const state = toWatchState(player.snapshot, {
      now: Date.now(),
      artworkUrl: (track) => artworkUrl(track, ARTWORK_REQUEST_PX),
      title: (track) => titleOf(track, i18n.t),
      artist: (track) => track.artistName || i18n.t('library.unknownArtist'),
      liked,
      ack,
    });
    if (!force && !shouldSendWatchState(last, state)) return;
    last = state;
    module.setState({ ...state });
  };

  const target: WatchCommandTarget = {
    play: () => void player.play(),
    pause: () => player.pause(),
    next: () => player.next(),
    previous: () => player.previous(),
    setVolume: (volume) => player.setVolume(volume),
    currentTrackId: () => {
      const { queue } = player.snapshot;
      return queue.items[queue.index]?.id ?? null;
    },
    // The heart changes at once; the server's answer (a failure puts it back) is sent when it comes.
    setLiked: (trackId, value) => {
      inFlight.set(trackId, value);
      void setFavorite('track', trackId, value).then((ok) => {
        inFlight.delete(trackId);
        outsideLibrary.set(trackId, ok ? value : !value);
        send(true);
      });
    },
  };

  const unsubscribePlayer = player.subscribe(() => send());
  const unsubscribeLibrary = libraryStore.subscribe(() => send());
  const onLanguage = () => send(true);
  i18n.on('languageChanged', onLanguage);
  const commands = module.addListener('onCommand', (raw) => {
    const command = parseWatchCommand(raw);
    // A press older than one already applied arrived late: doing it now would undo the newer one.
    // It, and a press for a song already gone, still get an answer: the state as it is now.
    if (!command || command.id <= ack) {
      send(true);
      return;
    }
    ack = command.id;
    if (!applyWatchCommand(command, target)) send(true);
    else send();
  });
  send(true);

  return () => {
    unsubscribePlayer();
    unsubscribeLibrary();
    i18n.off('languageChanged', onLanguage);
    commands.remove();
  };
}

const NO_WATCH: WatchLinkStatus = {
  supported: false,
  paired: false,
  installed: false,
  reachable: false,
};

/** Whether a watch is paired, has the app and can hear the phone; live, for Settings. */
export function useWatchStatus(
  module: RenaissanceWatchModule | null = RenaissanceWatch,
): WatchLinkStatus {
  const [status, setStatus] = useState<WatchLinkStatus>(() => module?.status() ?? NO_WATCH);
  useEffect(() => {
    if (!module) return undefined;
    setStatus(module.status());
    const subscription = module.addListener('onStatus', setStatus);
    return () => subscription.remove();
  }, [module]);
  return status;
}
