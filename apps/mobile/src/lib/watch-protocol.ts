/**
 * The Apple Watch remote's messages (F54, ADR 0028), the phone's half. The phone sends the watch one
 * `WatchState` (what is playing, where, how loud, liked); the watch sends back one `WatchCommand` per
 * press or Digital Crown turn. Both are plain property lists, so WatchConnectivity carries them as
 * they are. The watch's own copy of this shape is `targets/watch/Model/RemoteModel.swift`; the two
 * change together and `version` says which shape a message has.
 */
import type { PlayerSnapshot, Track } from '@renaissance/core';
import { z } from 'zod';

export const WATCH_PROTOCOL_VERSION = 1;

export interface WatchState {
  v: typeof WATCH_PROTOCOL_VERSION;
  /** The song in the player, or null when the queue is empty (the watch says nothing is playing). */
  trackId: string | null;
  title: string;
  artist: string;
  /** Seconds into the song when this state was taken (`at`), and the song's length in seconds. */
  position: number;
  duration: number;
  /** Milliseconds since 1970 when `position` was read; the watch counts on from there while playing. */
  at: number;
  playing: boolean;
  /** Playing but waiting for audio: the watch shows Pause and does not count the position on. */
  buffering: boolean;
  /** The player's own volume, 0 to 1 (not the phone's system volume, which an app cannot set). */
  volume: number;
  liked: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  /** A small square image of the album; the phone fetches it and hands the watch the bytes. */
  artworkUrl: string | null;
  /**
   * The id of the last watch command the phone applied (0 before any). The watch ignores a state
   * whose `ack` is behind its own last press: that state was taken before the press landed.
   */
  ack: number;
}

const trackId = z.string().min(1).max(200);

const base = {
  v: z.literal(WATCH_PROTOCOL_VERSION),
  /** Rising with every press (the watch uses the time in ms), so the phone can tell old from new. */
  id: z.number().int().nonnegative(),
};

const commandSchema = z.discriminatedUnion('command', [
  z.object({ ...base, command: z.literal('play') }),
  z.object({ ...base, command: z.literal('pause') }),
  z.object({ ...base, command: z.literal('next') }),
  z.object({ ...base, command: z.literal('previous') }),
  z.object({ ...base, command: z.literal('volume'), value: z.number().finite() }),
  z.object({ ...base, command: z.literal('like'), trackId, value: z.boolean() }),
]);

/**
 * What the watch asks for. Play and pause are separate (not a toggle) and like carries the state it
 * wants and the song it saw, so a press that arrives late or twice does the same thing once.
 */
export type WatchCommand = z.infer<typeof commandSchema>;

/** A message from the watch, checked; anything else (an older or newer watch app, junk) is null. */
export function parseWatchCommand(raw: unknown): WatchCommand | null {
  const parsed = commandSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The state the watch shows for this player snapshot. */
export function toWatchState(
  snapshot: PlayerSnapshot,
  options: {
    now: number;
    artworkUrl: (track: Track) => string | null;
    title: (track: Track) => string;
    artist: (track: Track) => string;
    /** The library's word on the heart, which can be newer than the queue's copy of the song. */
    liked: (track: Track) => boolean;
    ack: number;
  },
): WatchState {
  const { queue } = snapshot;
  const track = queue.items[queue.index];
  const playing = !!track && (snapshot.status === 'playing' || snapshot.status === 'loading');
  return {
    v: WATCH_PROTOCOL_VERSION,
    trackId: track?.id ?? null,
    title: track ? options.title(track) : '',
    artist: track ? options.artist(track) : '',
    position: track ? Math.max(0, snapshot.position) : 0,
    duration: track ? snapshot.duration || track.duration || 0 : 0,
    at: options.now,
    playing,
    buffering: playing && snapshot.status === 'loading',
    volume: snapshot.volume,
    liked: track ? options.liked(track) : false,
    hasPrevious: !!track,
    hasNext: !!track && (queue.index < queue.items.length - 1 || queue.repeat === 'all'),
    artworkUrl: track ? options.artworkUrl(track) : null,
    ack: options.ack,
  };
}

/** How far the position may drift from where the watch thinks it is before a new state is sent. */
const DRIFT_SECONDS = 2;

/**
 * Whether the watch needs this state. The watch counts the position on by itself while playing, so
 * a state that only moved the clock forward is not sent: that keeps WatchConnectivity quiet while a
 * song plays. A seek, a new song or any other change is sent.
 */
export function shouldSendWatchState(previous: WatchState | null, next: WatchState): boolean {
  if (!previous) return true;
  if (
    previous.trackId !== next.trackId ||
    previous.title !== next.title ||
    previous.artist !== next.artist ||
    previous.playing !== next.playing ||
    previous.buffering !== next.buffering ||
    previous.liked !== next.liked ||
    previous.hasNext !== next.hasNext ||
    previous.hasPrevious !== next.hasPrevious ||
    previous.artworkUrl !== next.artworkUrl ||
    previous.ack !== next.ack ||
    Math.abs(previous.volume - next.volume) > 0.001 ||
    Math.abs(previous.duration - next.duration) > 0.5
  ) {
    return true;
  }
  const moving = previous.playing && !previous.buffering;
  const elapsed = moving ? (next.at - previous.at) / 1000 : 0;
  const expected = previous.position + elapsed;
  return Math.abs(next.position - expected) > DRIFT_SECONDS;
}

/** What a command does to the phone's player; the bridge passes the real player and library. */
export interface WatchCommandTarget {
  play(): void;
  pause(): void;
  next(): void;
  previous(): void;
  setVolume(volume: number): void;
  currentTrackId(): string | null;
  setLiked(trackId: string, liked: boolean): void;
}

/**
 * Do what the watch asked. A like for a song that is no longer playing is dropped: the watch saw an
 * older state, and the heart it pressed belongs to a song the person has already skipped.
 */
export function applyWatchCommand(command: WatchCommand, target: WatchCommandTarget): boolean {
  switch (command.command) {
    case 'play':
      target.play();
      return true;
    case 'pause':
      target.pause();
      return true;
    case 'next':
      target.next();
      return true;
    case 'previous':
      target.previous();
      return true;
    case 'volume':
      target.setVolume(Math.min(1, Math.max(0, command.value)));
      return true;
    case 'like':
      if (target.currentTrackId() !== command.trackId) return false;
      target.setLiked(command.trackId, command.value);
      return true;
  }
}
