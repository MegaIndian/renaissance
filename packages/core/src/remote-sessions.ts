/**
 * Jellyfin remote control (F57, ADR 0030): play on another Jellyfin app the user is signed in to (a
 * TV, another phone) through the server's Sessions API, and follow what it plays. Framework-free: the
 * transport is handed in, so web and mobile reuse it and tests drive it with a fake server.
 *
 * - `parseRemoteSessions` turns `GET /Sessions?controllableByUserId=` into the sessions a person can
 *   pick: remote-controllable, able to play audio, not this app itself.
 * - `commandRequest` maps a control (play now, pause, next, seek, volume) to one Sessions call.
 * - `RemoteControl` keeps the picked session's state from polling, applies controls optimistically and
 *   works out where "Play here" picks up.
 */
import { z } from 'zod';

import { createStore } from './store';
import type { Store } from './store';

/** Jellyfin counts time in 100 ns ticks. */
export const TICKS_PER_SECOND = 10_000_000;

/** At most this many songs go to the other app in one play command; the URL carries every id. */
export const MAX_SENT_ITEMS = 100;

/** Sessions quiet for longer than this are left out of the picker (the server's own filter). */
export const ACTIVE_WITHIN_SECONDS = 960;

/** A picked session missing from this many polls in a row is lost (the app was closed). */
export const LOST_AFTER_MISSES = 3;

const nullishString = z.string().nullish();

const JfRemoteItem = z.object({
  Id: z.string(),
  Name: nullishString,
  Artists: z.array(z.string()).nullish(),
  AlbumArtist: nullishString,
  Album: nullishString,
  AlbumId: nullishString,
  AlbumPrimaryImageTag: nullishString,
  ImageTags: z.record(z.string(), z.string()).nullish(),
  RunTimeTicks: z.number().nullish(),
});

const JfRemoteSession = z.object({
  Id: z.string(),
  DeviceId: nullishString,
  DeviceName: nullishString,
  Client: nullishString,
  SupportsRemoteControl: z.boolean().nullish(),
  PlayableMediaTypes: z.array(z.string()).nullish(),
  SupportedCommands: z.array(z.string()).nullish(),
  NowPlayingItem: JfRemoteItem.nullish(),
  PlayState: z
    .object({
      PositionTicks: z.number().nullish(),
      IsPaused: z.boolean().nullish(),
      VolumeLevel: z.number().nullish(),
      IsMuted: z.boolean().nullish(),
      CanSeek: z.boolean().nullish(),
    })
    .nullish(),
});

type JfRemoteItem = z.infer<typeof JfRemoteItem>;

/** What the other app is playing, as far as the server knows. */
export interface RemoteItem {
  id: string;
  title: string;
  artist: string;
  album: string;
  /** Seconds; 0 when the server does not say. */
  duration: number;
  /** The item whose primary image shows it (the song's own, or its album's). */
  imageId: string | null;
}

/** One Jellyfin app this user can control. */
export interface RemoteSession {
  id: string;
  deviceId: string;
  deviceName: string;
  /** The app, e.g. "Jellyfin Android TV". */
  client: string;
  nowPlaying: RemoteItem | null;
  /** Seconds into `nowPlaying` when the server last heard from the app. */
  position: number;
  paused: boolean;
  /** 0 to 1; null when the app does not report it. */
  volume: number | null;
  muted: boolean;
  /** `SupportedCommands`: SetVolume among them means the volume can be set. */
  commands: string[];
}

function toItem(item: JfRemoteItem): RemoteItem {
  const imageId = item.ImageTags?.['Primary']
    ? item.Id
    : item.AlbumPrimaryImageTag && item.AlbumId
      ? item.AlbumId
      : null;
  return {
    id: item.Id,
    title: item.Name ?? '',
    artist: item.Artists?.length ? item.Artists.join(', ') : (item.AlbumArtist ?? ''),
    album: item.Album ?? '',
    duration: item.RunTimeTicks ? item.RunTimeTicks / TICKS_PER_SECOND : 0,
    imageId,
  };
}

/**
 * The sessions a person can pick, sorted by device name. An entry that does not parse is skipped, not
 * fatal: one odd client must not empty the list. Left out: sessions that do not take remote control,
 * that cannot play audio (an app that names no media types is kept: the server leaves the list empty
 * for some clients), and this app's own session (`ownDeviceId`).
 */
export function parseRemoteSessions(
  json: unknown,
  { ownDeviceId }: { ownDeviceId: string },
): RemoteSession[] {
  if (!Array.isArray(json)) return [];
  const out: RemoteSession[] = [];
  const seen = new Set<string>();
  for (const raw of json) {
    const parsed = JfRemoteSession.safeParse(raw);
    if (!parsed.success) continue;
    const s = parsed.data;
    if (!s.SupportsRemoteControl) continue;
    if (s.DeviceId && s.DeviceId === ownDeviceId) continue;
    const media = s.PlayableMediaTypes ?? [];
    if (media.length && !media.includes('Audio')) continue;
    if (seen.has(s.Id)) continue;
    seen.add(s.Id);
    const state = s.PlayState ?? {};
    out.push({
      id: s.Id,
      deviceId: s.DeviceId ?? '',
      deviceName: s.DeviceName || s.Client || s.Id,
      client: s.Client ?? '',
      nowPlaying: s.NowPlayingItem ? toItem(s.NowPlayingItem) : null,
      position: state.PositionTicks ? state.PositionTicks / TICKS_PER_SECOND : 0,
      paused: state.IsPaused ?? !s.NowPlayingItem,
      volume: typeof state.VolumeLevel === 'number' ? clamp01(state.VolumeLevel / 100) : null,
      muted: state.IsMuted ?? false,
      commands: s.SupportedCommands ?? [],
    });
  }
  return out.sort((a, b) => a.deviceName.localeCompare(b.deviceName));
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** One call to the server: path and query relative to its base URL, an optional JSON body. */
export interface RemoteRequest {
  method: 'GET' | 'POST';
  path: string;
  params?: Record<string, string>;
  body?: unknown;
}

/** The listing call: the sessions this user may control, active recently. */
export function sessionsRequest(userId: string): RemoteRequest {
  return {
    method: 'GET',
    path: '/Sessions',
    params: { controllableByUserId: userId, activeWithinSeconds: String(ACTIVE_WITHIN_SECONDS) },
  };
}

export type RemoteCommand =
  | { type: 'playNow'; itemIds: string[]; startIndex: number; position: number }
  | { type: 'pause' }
  | { type: 'unpause' }
  | { type: 'next' }
  | { type: 'previous' }
  | { type: 'stop' }
  | { type: 'seek'; position: number }
  | { type: 'volume'; volume: number };

/**
 * At most `max` ids around `index`, and where `index` lands in them: a long queue goes as the songs
 * from a little before the current one on, so the other app still has Previous and a long Next.
 */
export function sendWindow(
  ids: readonly string[],
  index: number,
  max = MAX_SENT_ITEMS,
): { ids: string[]; startIndex: number; offset: number } {
  const at = Math.min(Math.max(0, index), Math.max(0, ids.length - 1));
  if (ids.length <= max) return { ids: [...ids], startIndex: at, offset: 0 };
  const before = Math.min(at, Math.floor(max / 10));
  const offset = Math.min(at - before, ids.length - max);
  return { ids: ids.slice(offset, offset + max), startIndex: at - offset, offset };
}

function ticks(seconds: number): string {
  return String(Math.max(0, Math.round(seconds * TICKS_PER_SECOND)));
}

/** The Sessions call for one control of session `sessionId`. */
export function commandRequest(sessionId: string, command: RemoteCommand): RemoteRequest {
  const base = `/Sessions/${encodeURIComponent(sessionId)}`;
  switch (command.type) {
    case 'playNow':
      return {
        method: 'POST',
        path: `${base}/Playing`,
        params: {
          PlayCommand: 'PlayNow',
          ItemIds: command.itemIds.join(','),
          StartIndex: String(command.startIndex),
          StartPositionTicks: ticks(command.position),
        },
      };
    case 'pause':
      return { method: 'POST', path: `${base}/Playing/Pause` };
    case 'unpause':
      return { method: 'POST', path: `${base}/Playing/Unpause` };
    case 'next':
      return { method: 'POST', path: `${base}/Playing/NextTrack` };
    case 'previous':
      return { method: 'POST', path: `${base}/Playing/PreviousTrack` };
    case 'stop':
      return { method: 'POST', path: `${base}/Playing/Stop` };
    case 'seek':
      return {
        method: 'POST',
        path: `${base}/Playing/Seek`,
        params: { SeekPositionTicks: ticks(command.position) },
      };
    case 'volume':
      return {
        method: 'POST',
        path: `${base}/Command`,
        body: {
          Name: 'SetVolume',
          Arguments: { Volume: String(Math.round(clamp01(command.volume) * 100)) },
        },
      };
  }
}

/** What a control does to the state shown, before the next poll confirms it. */
export function applyCommand(session: RemoteSession, command: RemoteCommand): RemoteSession {
  switch (command.type) {
    case 'pause':
      return { ...session, paused: true };
    case 'unpause':
      return { ...session, paused: false };
    case 'seek':
      return { ...session, position: Math.max(0, command.position) };
    case 'volume':
      return { ...session, volume: clamp01(command.volume), muted: false };
    default:
      return session;
  }
}

/**
 * Where the other app is now: the last reported position plus the time since, while it plays,
 * never past the song's end.
 */
export function positionAt(session: RemoteSession, observedAt: number, now: number): number {
  const moved = session.paused || !session.nowPlaying ? 0 : Math.max(0, now - observedAt) / 1000;
  const position = session.position + moved;
  const duration = session.nowPlaying?.duration ?? 0;
  return duration > 0 ? Math.min(position, duration) : position;
}

/**
 * Apps report their position every few seconds, so a poll often carries one a little behind the
 * clock. While the same song plays on, the shown time keeps counting instead of jumping back; a
 * report more than `JITTER_SECONDS` behind (a seek elsewhere) or ahead wins.
 */
export const JITTER_SECONDS = 12;

export function steady(
  before: RemoteSession | null,
  observedAt: number,
  reported: RemoteSession,
  now: number,
): RemoteSession {
  if (!before || before.paused || reported.paused) return reported;
  if (!before.nowPlaying || before.nowPlaying.id !== reported.nowPlaying?.id) return reported;
  const counted = positionAt(before, observedAt, now);
  const behind = counted - reported.position;
  return behind > 0 && behind <= JITTER_SECONDS ? { ...reported, position: counted } : reported;
}

/** How long a control's shown effect outlives polls that do not show it yet (the app reports late). */
export const CONFIRM_GRACE_MS = 6000;

/** What a control should make the next reports show; `at` is when it was sent (ms). */
export interface Expectation {
  at: number;
  itemId?: string;
  paused?: boolean;
  /** Seconds at `at`; it moves on with the clock unless `paused`. */
  position?: number;
  volume?: number;
}

/** Does this report show what the control asked for? */
export function confirms(expected: Expectation, reported: RemoteSession, now: number): boolean {
  if (expected.itemId !== undefined && reported.nowPlaying?.id !== expected.itemId) return false;
  if (expected.paused !== undefined && reported.paused !== expected.paused) return false;
  if (expected.volume !== undefined) {
    if (reported.volume === null || Math.abs(reported.volume - expected.volume) > 0.02)
      return false;
  }
  if (expected.position !== undefined) {
    const moved = expected.paused ? 0 : Math.max(0, now - expected.at) / 1000;
    const want = expected.position + moved;
    if (reported.position < want - JITTER_SECONDS || reported.position > want + 3) return false;
  }
  return true;
}

/**
 * Where "Play here" picks up: the other app's song in this app's queue (the copy nearest where the
 * queue was sent from), or, when it moved to a song this queue does not hold, that song on its own.
 */
export type HandBack =
  | { kind: 'queue'; index: number; position: number }
  | { kind: 'item'; itemId: string; position: number }
  | { kind: 'none' };

export function handBackPlan(
  session: RemoteSession | null,
  position: number,
  queueIds: readonly string[],
  near: number,
): HandBack {
  const item = session?.nowPlaying;
  if (!item) return { kind: 'none' };
  let best = -1;
  queueIds.forEach((id, i) => {
    if (id === item.id && (best === -1 || Math.abs(i - near) < Math.abs(best - near))) best = i;
  });
  const at = Math.max(0, position);
  return best === -1
    ? { kind: 'item', itemId: item.id, position: at }
    : { kind: 'queue', index: best, position: at };
}

/** What the reports should show after `command`, from the state it was shown with. */
function expectationOf(
  command: RemoteCommand,
  shown: RemoteSession,
  now: number,
): Expectation | null {
  switch (command.type) {
    case 'pause':
    case 'unpause':
      return { at: now, paused: shown.paused };
    case 'seek':
      return { at: now, paused: shown.paused, position: shown.position };
    case 'volume':
      return { at: now, volume: shown.volume ?? 0 };
    default:
      // Next, previous and stop change the song to one only the other app knows.
      return null;
  }
}

/** Sends one call; resolves with the parsed JSON body (undefined when empty). */
export type RemoteTransport = (request: RemoteRequest) => Promise<unknown>;

export interface RemoteTarget {
  id: string;
  deviceName: string;
}

export interface RemoteState {
  /** `remote`: controlling `target`. `lost`: it stopped showing up in the session list. */
  mode: 'idle' | 'remote' | 'lost';
  target: RemoteTarget | null;
  /** The target's last state, with controls applied on top until the next poll. */
  session: RemoteSession | null;
  /** When `session` was observed (ms, the injected clock). */
  observedAt: number;
  /** Every controllable session from the last listing. */
  sessions: RemoteSession[];
  /** The listing has answered at least once. */
  listed: boolean;
  /** Index in the local queue the songs were sent from, for `handBackPlan`. */
  sentFrom: number;
}

const idle: RemoteState = {
  mode: 'idle',
  target: null,
  session: null,
  observedAt: 0,
  sessions: [],
  listed: false,
  sentFrom: -1,
};

export interface RemoteControlDeps {
  transport: RemoteTransport;
  userId: string;
  ownDeviceId: string;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** Poll while controlling (ms). */
  fastMs?: number;
  /** Poll while only watching for sessions (ms). */
  slowMs?: number;
  /** False pauses the slow poll (a hidden tab); checked before each slow poll. */
  visible?: () => boolean;
}

/**
 * One user's remote control. `watch()` keeps the session list fresh (slowly; quickly once a session
 * is picked) and `dispose()` stops it. Every method that talks to the server rejects on failure and
 * leaves the state as it was, except the optimistic part of `send`, which the next poll corrects.
 */
export class RemoteControl {
  readonly store: Store<RemoteState> = createStore<RemoteState>(idle);
  private readonly deps: Required<Omit<RemoteControlDeps, 'visible'>> & {
    visible: () => boolean;
  };
  private timer: unknown = null;
  private watching = false;
  private misses = 0;
  private listing: Promise<RemoteSession[]> | null = null;
  /** Bumped by every call that changes the controlled session; see `refresh`. */
  private generation = 0;
  private listingGeneration = -1;
  /** What the last control should show; polls that do not show it yet are held off a moment. */
  private expected: Expectation | null = null;

  constructor(deps: RemoteControlDeps) {
    this.deps = {
      now: () => Date.now(),
      setTimer: (run, ms) => setTimeout(run, ms),
      clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      fastMs: 2000,
      slowMs: 30_000,
      visible: () => true,
      ...deps,
    };
  }

  get state(): RemoteState {
    return this.store.get();
  }

  /**
   * Ask the server for the sessions now; a second call while one is out shares it. A listing asked
   * for before the last control (or start, or release) still refreshes the list, but not the
   * controlled session: it may predate what the control did.
   */
  refresh(): Promise<RemoteSession[]> {
    if (this.listing && this.listingGeneration === this.generation) return this.listing;
    const generation = this.generation;
    this.listingGeneration = generation;
    const listing: Promise<RemoteSession[]> = this.deps
      .transport(sessionsRequest(this.deps.userId))
      .then((json) => {
        const sessions = parseRemoteSessions(json, { ownDeviceId: this.deps.ownDeviceId });
        this.absorb(sessions, generation === this.generation);
        return sessions;
      })
      .finally(() => {
        if (this.listing === listing) this.listing = null;
      });
    this.listing = listing;
    return listing;
  }

  private absorb(sessions: RemoteSession[], fresh: boolean): void {
    const state = this.state;
    const next: RemoteState = { ...state, sessions, listed: true };
    if (fresh && state.target && state.mode !== 'idle') {
      const found = sessions.find((s) => s.id === state.target?.id);
      if (found) {
        this.misses = 0;
        const now = this.deps.now();
        next.mode = 'remote';
        next.target = { id: found.id, deviceName: found.deviceName };
        const waiting =
          this.expected !== null &&
          now - this.expected.at < CONFIRM_GRACE_MS &&
          !confirms(this.expected, found, now);
        if (!waiting) {
          // Confirmed, or given up on: the report is the truth again.
          this.expected = null;
          next.session = steady(state.session, state.observedAt, found, now);
          next.observedAt = now;
        }
      } else if (++this.misses >= LOST_AFTER_MISSES) {
        next.mode = 'lost';
      }
    }
    this.store.set(next);
  }

  /** Keep polling until `dispose()`: every `fastMs` while controlling, every `slowMs` otherwise. */
  watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.schedule(0);
  }

  private schedule(ms: number): void {
    if (!this.watching) return;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      const controlling = this.state.mode === 'remote';
      if (!controlling && !this.deps.visible()) {
        this.schedule(this.deps.slowMs);
        return;
      }
      void this.refresh()
        .catch(() => undefined)
        .finally(() =>
          this.schedule(this.state.mode === 'remote' ? this.deps.fastMs : this.deps.slowMs),
        );
    }, ms);
  }

  dispose(): void {
    this.watching = false;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  /**
   * Send the queue to `target` and start controlling it: the songs around `index` (see
   * `sendWindow`), starting at `position` seconds. `shown` is the song as this app knows it, shown
   * until the other app reports its own.
   */
  async start(
    target: RemoteSession,
    queueIds: readonly string[],
    index: number,
    position: number,
    shown?: RemoteItem,
  ): Promise<void> {
    const window = sendWindow(queueIds, index);
    if (!window.ids.length) throw new Error('nothing to send');
    this.generation++;
    await this.deps.transport(
      commandRequest(target.id, {
        type: 'playNow',
        itemIds: window.ids,
        startIndex: window.startIndex,
        position,
      }),
    );
    const sent = queueIds[index];
    const known = this.state.sessions.find((s) => s.id === target.id) ?? target;
    const item = sent
      ? ((known.nowPlaying?.id === sent ? known.nowPlaying : null) ??
        (shown?.id === sent ? shown : null) ?? {
          id: sent,
          title: '',
          artist: '',
          album: '',
          duration: 0,
          imageId: null,
        })
      : known.nowPlaying;
    this.misses = 0;
    const now = this.deps.now();
    this.expected = { at: now, paused: false, position, ...(sent ? { itemId: sent } : {}) };
    this.store.set({
      ...this.state,
      mode: 'remote',
      target: { id: target.id, deviceName: target.deviceName },
      session: { ...known, nowPlaying: item, position, paused: false },
      observedAt: now,
      sentFrom: index,
    });
    this.schedule(this.deps.fastMs);
  }

  /** One control of the session being controlled; shown at once, confirmed by the next poll. */
  async send(command: RemoteCommand): Promise<void> {
    const { target, session } = this.state;
    if (!target) throw new Error('not controlling a session');
    this.generation++;
    const now = this.deps.now();
    if (session) {
      // Bank the time played so far, so a pause or seek does not jump the shown position back.
      const banked = { ...session, position: positionAt(session, this.state.observedAt, now) };
      const shown = applyCommand(banked, command);
      this.expected = expectationOf(command, shown, now);
      this.store.set({ ...this.state, session: shown, observedAt: now });
    }
    await this.deps.transport(commandRequest(target.id, command));
    // Next and previous change the song: ask soon rather than at the next tick.
    if (command.type === 'next' || command.type === 'previous') this.schedule(500);
  }

  /**
   * Control `target` again without sending it anything (the undo of a release that left it
   * playing): it is shown as it last reported.
   */
  rejoin(target: RemoteSession): void {
    this.generation++;
    this.misses = 0;
    this.expected = null;
    this.store.set({
      ...this.state,
      mode: 'remote',
      target: { id: target.id, deviceName: target.deviceName },
      session: target,
      observedAt: this.deps.now(),
      sentFrom: -1,
    });
    this.schedule(this.deps.fastMs);
  }

  /** Where the other app is now, by the clock. */
  position(): number {
    const { session, observedAt } = this.state;
    return session ? positionAt(session, observedAt, this.deps.now()) : 0;
  }

  /**
   * Stop controlling and say where this app picks up. The other app is paused (best effort: a lost
   * one cannot answer); `pauseRemote: false` leaves it playing.
   */
  async release(
    queueIds: readonly string[],
    { pauseRemote = true }: { pauseRemote?: boolean } = {},
  ): Promise<HandBack> {
    const { target, session, mode, sentFrom } = this.state;
    const plan = handBackPlan(session, this.position(), queueIds, sentFrom);
    this.generation++;
    this.expected = null;
    this.store.set({ ...this.state, mode: 'idle', target: null, session: null, sentFrom: -1 });
    this.misses = 0;
    this.schedule(this.deps.slowMs);
    if (pauseRemote && target && mode === 'remote' && session && !session.paused) {
      await this.deps
        .transport(commandRequest(target.id, { type: 'pause' }))
        .catch(() => undefined);
    }
    return plan;
  }
}
