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
import { sessionStore } from './session';
import { titleOf } from './names';
import { artworkUrl, getPlayer } from './player';
import {
  applyWatchCommand,
  parseWatchCommand,
  shouldSendWatchState,
  toWatchState,
} from './watch-protocol';
import type { WatchCommand, WatchCommandTarget, WatchState } from './watch-protocol';

/** The artwork size asked of the server; the phone shrinks it to the watch's size itself. */
const ARTWORK_REQUEST_PX = 240;
/** How long a press that needs a song waits for the saved queue after the app starts. */
const HOLD_MS = 15_000;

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
  const inFlight = new Map<string, { value: boolean; id: number }>();
  const outsideLibrary = new Map<string, boolean>();
  // Likes for one song go to the server one after another, in the order pressed.
  const likeChains = new Map<string, Promise<unknown>>();
  const liked = (track: Track): boolean => {
    const { tracks } = libraryStore.get().snapshot;
    if (index?.tracks !== tracks) {
      index = { tracks, liked: new Map(tracks.map((x) => [x.id, x.isFavorite])) };
    }
    return (
      inFlight.get(track.id)?.value ??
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
      const current = player.snapshot.queue.items[player.snapshot.queue.index];
      const before = current?.id === trackId ? liked(current) : !value;
      const id = ack;
      inFlight.set(trackId, { value, id });
      const chain = (likeChains.get(trackId) ?? Promise.resolve())
        .then(() => setFavorite('track', trackId, value))
        .then((ok) => {
          // A later press for this song is still on its way: its answer is the one to show.
          if (inFlight.get(trackId)?.id !== id) return;
          inFlight.delete(trackId);
          likeChains.delete(trackId);
          outsideLibrary.set(trackId, ok ? value : before);
          send(true);
        });
      likeChains.set(trackId, chain);
    },
  };

  const unsubscribePlayer = player.subscribe(() => send());
  const unsubscribeLibrary = libraryStore.subscribe(() => send());
  const onLanguage = () => send(true);
  i18n.on('languageChanged', onLanguage);
  // A press that woke the app can come before the session and the saved queue are back. Presses that
  // need a song wait for them (up to HOLD_MS), then run in order; the queue's arrival is the cue.
  const held: { command: WatchCommand; at: number }[] = [];
  const needsSong = (command: WatchCommand) =>
    command.command !== 'pause' && command.command !== 'volume';
  const starting = () => {
    const { status } = sessionStore.get();
    return status === 'loading' || (status === 'signedIn' && !player.snapshot.queue.items.length);
  };
  const apply = (command: WatchCommand) => {
    // A press older than one already applied arrived late: doing it now would undo the newer one.
    // It, and a press for a song already gone, still get an answer: the state as it is now.
    if (command.id <= ack) {
      send(true);
      return;
    }
    ack = command.id;
    if (!applyWatchCommand(command, target)) send(true);
    else send();
  };
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  const releaseHeld = () => {
    const first = held[0];
    if (!first) return;
    const waited = Date.now() - first.at;
    if (starting() && waited < HOLD_MS) {
      holdTimer ??= setTimeout(() => {
        holdTimer = undefined;
        releaseHeld();
      }, HOLD_MS - waited);
      return;
    }
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = undefined;
    for (const { command } of held.splice(0)) apply(command);
  };
  // Another person's hearts are not this one's: forget what the watch set when the user changes.
  let userKey: string | null = null;
  const unsubscribeSession = sessionStore.subscribe((state) => {
    const key = state.session ? `${state.session.server.id}:${state.session.userId}` : null;
    if (key === userKey) return;
    userKey = key;
    outsideLibrary.clear();
    inFlight.clear();
    likeChains.clear();
  });
  const commands = module.addListener('onCommand', (raw) => {
    const command = parseWatchCommand(raw);
    if (command && (held.length || (needsSong(command) && starting()))) {
      held.push({ command, at: Date.now() });
      releaseHeld();
      return;
    }
    if (!command) {
      send(true);
      return;
    }
    apply(command);
  });
  const unsubscribeRelease = player.subscribe(releaseHeld);
  send(true);

  return () => {
    unsubscribePlayer();
    unsubscribeLibrary();
    unsubscribeSession();
    unsubscribeRelease();
    if (holdTimer) clearTimeout(holdTimer);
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
