/**
 * An added sample that turns Ready while it plays is swapped for the full song from the library
 * (hub.ts). The list it came from (Discover, the search results) stays around that song: when the
 * song ends, or Next is pressed on it, the next sample in the list plays, and Previous in its first
 * three seconds plays the sample before it. Anything else played in the player, or another sample,
 * lets the list go.
 */
import { current as currentTrack } from '@renaissance/core';
import type { CatalogueSong, Player } from '@renaissance/core';

import { onPreviewStart, playSample } from './preview';

interface Held {
  trackId: string;
  at: number;
  list: readonly CatalogueSong[];
  release: () => void;
}

let held: Held | null = null;

/** Lets the held list go: the player plays on as a plain player. */
export function releaseSampleList(): void {
  held?.release();
  held = null;
}

/** Plays the sample `by` places from the held song; false when there is none there. */
function stepFrom(by: 1 | -1): boolean {
  const from = held;
  releaseSampleList();
  const song = from ? from.list[from.at + by] : undefined;
  if (!from || !song) return false;
  void playSample(song, from.list);
  return true;
}

/**
 * Keeps `list` around the full song `trackId`, now playing in place of `song`'s sample. Call it
 * after the song has started, so the player's own hand-over is not taken for a move away.
 */
export function holdSampleList(
  player: Player,
  trackId: string,
  song: CatalogueSong,
  list: readonly CatalogueSong[],
): void {
  releaseSampleList();
  const at = list.findIndex((s) => s.id === song.id);
  if (at === -1 || list.length < 2) return;
  let last = player.snapshot.status;
  const stopPlayer = player.subscribe((snapshot) => {
    const was = last;
    last = snapshot.status;
    if (currentTrack(snapshot.queue)?.id !== trackId) {
      releaseSampleList();
      return;
    }
    // The song ended, or Next was pressed on the last song of the queue: the list goes on.
    if (snapshot.status === 'ended' && was !== 'ended') stepFrom(1);
  });
  // Any other sample starting (a row's play glyph, the bar) takes over with its own list.
  const stopSample = onPreviewStart(() => releaseSampleList());
  held = {
    trackId,
    at,
    list,
    release: () => {
      stopPlayer();
      stopSample();
    },
  };
}

/**
 * Previous for the player's buttons and the media keys: on a held song in its first three seconds
 * it plays the sample before it in the list; otherwise the player's own previous.
 */
export function previousTrack(player: Player): void {
  const { queue, position } = player.snapshot;
  if (
    held &&
    position <= 3 &&
    currentTrack(queue)?.id === held.trackId &&
    held.at > 0 &&
    stepFrom(-1)
  )
    return;
  player.previous();
}
