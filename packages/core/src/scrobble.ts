/**
 * Scrobbling (F60): the rule both services share, and the shapes the apps and the hub exchange.
 *
 * Last.fm's and ListenBrainz's rule: a song counts once it has played for half its length or four
 * minutes, whichever comes first, and only when it is longer than 30 seconds. "Now playing" goes
 * out when a song starts. Samples and previews never count. The apps report; the hub holds the
 * accounts, the queue and the retries, so a closed tab loses nothing it already reported.
 */
import { z } from 'zod';

/** Songs this long or shorter never scrobble (seconds). */
export const SCROBBLE_MIN_DURATION_S = 30;
/** A song scrobbles after this much listening even when half its length is longer (seconds). */
export const SCROBBLE_MAX_WAIT_S = 240;
/** A position jump larger than this between two updates is a seek, not listening (seconds). */
export const SCROBBLE_MAX_STEP_S = 5;

/**
 * Seconds of listening a song needs before it scrobbles, or `null` when it never scrobbles (too
 * short, or a length that is not known).
 */
export function scrobbleThreshold(durationS: number): number | null {
  if (!Number.isFinite(durationS) || durationS <= SCROBBLE_MIN_DURATION_S) return null;
  return Math.min(durationS / 2, SCROBBLE_MAX_WAIT_S);
}

/** Whether `playedS` seconds of listening make a scrobble for a song `durationS` long. */
export function shouldScrobble(durationS: number, playedS: number): boolean {
  const threshold = scrobbleThreshold(durationS);
  return threshold !== null && playedS >= threshold;
}

export const SCROBBLE_SERVICES = ['lastfm', 'listenbrainz'] as const;
export const ScrobbleService = z.enum(SCROBBLE_SERVICES);
export type ScrobbleService = z.infer<typeof ScrobbleService>;

/** The song as the apps report it: the names the services match on, never a file path. */
export const ScrobbleSong = z.object({
  /** The library item id; with `listenedAt` it keeps one play from being counted twice. */
  id: z.string().min(1).max(200),
  title: z.string().trim().min(1).max(500),
  artist: z.string().trim().min(1).max(500),
  album: z.string().trim().max(500).optional(),
  albumArtist: z.string().trim().max(500).optional(),
  /** Seconds. */
  duration: z
    .number()
    .positive()
    .max(24 * 60 * 60),
  trackNumber: z.number().int().positive().max(9999).optional(),
});
export type ScrobbleSong = z.infer<typeof ScrobbleSong>;

export const NowPlayingInput = z.object({ song: ScrobbleSong });
export type NowPlayingInput = z.infer<typeof NowPlayingInput>;

export const ListenInput = z.object({
  song: ScrobbleSong,
  /** When the song started playing, Unix seconds (what both services key a scrobble on). */
  listenedAt: z.number().int().positive(),
  /** Seconds actually listened, so the hub can check the rule too. */
  played: z.number().nonnegative(),
});
export type ListenInput = z.infer<typeof ListenInput>;

export const ListenAnswer = z.object({
  /** `queued` for the hub's queue; `duplicate` when this play was already counted; `off` when
   * scrobbling is off or nothing is connected; `skipped` when the play does not meet the rule. */
  result: z.enum(['queued', 'duplicate', 'off', 'skipped']),
});
export type ListenAnswer = z.infer<typeof ListenAnswer>;

/** Why the last send failed, as a code the apps word in plain language. */
export const ScrobbleErrorCode = z.enum([
  /** The service no longer accepts the connection (revoked, expired): connect again. */
  'reconnect',
  /** The service or the network did not answer; the queue retries. */
  'unreachable',
  /** The service asked for fewer requests; the queue retries later. */
  'rate_limited',
  /** The service turned the song down (too old, missing names); it is not retried. */
  'rejected',
  /** The service refused the hub's own API key or secret: the hub's operator must fix it; kept. */
  'hub_config',
  /** Anything else the service said; the queue retries. */
  'failed',
]);
export type ScrobbleErrorCode = z.infer<typeof ScrobbleErrorCode>;

export const ScrobbleAccount = z.object({
  connected: z.boolean(),
  /** The account name on the service, once connected. */
  user: z.string().optional(),
  connectedAt: z.string().optional(),
  lastScrobbleAt: z.string().optional(),
  /** The song last scrobbled, "Title — Artist". */
  lastScrobble: z.string().optional(),
  error: ScrobbleErrorCode.optional(),
  errorAt: z.string().optional(),
});
export type ScrobbleAccount = z.infer<typeof ScrobbleAccount>;

export const ScrobbleStatus = z.object({
  /** The profile's own switch: off sends nothing, connections stay. */
  enabled: z.boolean(),
  lastfm: ScrobbleAccount.extend({
    /** False when the hub has no Last.fm API key and secret configured. */
    available: z.boolean(),
  }),
  listenbrainz: ScrobbleAccount,
  /** Scrobbles waiting to be sent, both services. */
  queued: z.number().int().nonnegative(),
});
export type ScrobbleStatus = z.infer<typeof ScrobbleStatus>;

export const ScrobbleSettingsInput = z.object({ enabled: z.boolean() });
export type ScrobbleSettingsInput = z.infer<typeof ScrobbleSettingsInput>;

export const LastfmConnectInput = z.object({
  /** Where Last.fm sends the browser back; the hub adds `state` to it. */
  callback: z.url({ protocol: /^https?$/ }).max(2000),
});
export const LastfmConnectAnswer = z.object({ url: z.string() });
export type LastfmConnectAnswer = z.infer<typeof LastfmConnectAnswer>;

export const LastfmSessionInput = z.object({
  token: z.string().trim().min(1).max(200),
  state: z.string().trim().min(1).max(200),
});
export type LastfmSessionInput = z.infer<typeof LastfmSessionInput>;

export const ListenBrainzConnectInput = z.object({
  token: z.string().trim().min(1).max(200),
});
export type ListenBrainzConnectInput = z.infer<typeof ListenBrainzConnectInput>;

/** What the tracker reports; the apps send these to the hub. */
export interface ScrobbleSink {
  nowPlaying(song: ScrobbleSong): void;
  listen(input: ListenInput): void;
}

export interface ScrobbleUpdate {
  /** The song playing, or null when nothing is. */
  song: ScrobbleSong | null;
  /** A key that differs for each queued copy of the song (the queue's key), so a repeat is a new play. */
  key: string | number | null;
  status: 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'error';
  /** Seconds into the song. */
  position: number;
  /** A sample or preview: never reported. */
  sample?: boolean;
}

/**
 * Turns the player's updates into "now playing" and scrobbles: one "now playing" when a song first
 * plays, one scrobble once enough of it was actually heard (seeks do not count as listening), and
 * nothing for samples or songs of 30 seconds or less.
 */
export class ScrobbleTracker {
  private play: {
    key: string | number;
    song: ScrobbleSong;
    startedAt: number;
    played: number;
    lastPosition: number;
    announced: boolean;
    counted: boolean;
    ended: boolean;
  } | null = null;

  constructor(
    private readonly sink: ScrobbleSink,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** How much of the current song was heard so far (seconds); for tests and status. */
  get played(): number {
    return this.play?.played ?? 0;
  }

  update(update: ScrobbleUpdate): void {
    const { song, key, status, position, sample } = update;
    if (!song || key === null || sample) {
      this.play = null;
      return;
    }
    // The same queued song again (repeat one, or played from the start after it ended) is a new play.
    const replay =
      this.play !== null &&
      this.play.key === key &&
      status === 'playing' &&
      (this.play.ended ||
        (this.play.counted && position < 1 && this.play.lastPosition > SCROBBLE_MAX_STEP_S));
    if (this.play === null || this.play.key !== key || replay) {
      this.play = {
        key,
        song,
        startedAt: Math.floor(this.now() / 1000),
        played: 0,
        lastPosition: position,
        announced: false,
        counted: false,
        ended: false,
      };
    }
    const play = this.play;
    if (status !== 'playing') {
      if (status === 'ended') play.ended = true;
      play.lastPosition = position;
      return;
    }
    if (!play.announced) {
      play.announced = true;
      // A song that can never count is not announced either: the services ignore it.
      if (scrobbleThreshold(song.duration) !== null) this.sink.nowPlaying(song);
    }
    const step = position - play.lastPosition;
    if (step > 0 && step <= SCROBBLE_MAX_STEP_S) play.played += step;
    play.lastPosition = position;
    if (!play.counted && shouldScrobble(song.duration, play.played)) {
      play.counted = true;
      this.sink.listen({ song, listenedAt: play.startedAt, played: Math.ceil(play.played) });
    }
  }
}
