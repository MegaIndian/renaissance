/**
 * The web half of playback: `DomAudioPort` (two media elements, so the next track is buffered while
 * this one plays and takes over on `ended`, F21), the Player singleton wired to the session and
 * settings, the persisted queue (F22) and the MediaSession bridge for media keys and lock screens (F25).
 */
import {
  Player,
  current as currentTrack,
  parseQueue,
  playbackSettingsFrom,
} from '@renaissance/core';
import type { AudioEvent, AudioPort, QueueState, RepeatMode, Track } from '@renaissance/core';

import { i18n } from './i18n';
import { libraryStore, noteSongStarting } from './library';
import { debug } from './log';
import { networkFor } from './network';
import { sessionStore } from './session';
import { settingsStore } from './settings';
import { reportError } from './errors';
import { onPreviewStart, setPreviewVolume, stopPreview } from './preview';
import { toast } from './toast';

/** A 1-sample silent WAV: enough for a play() that unlocks an element on iPhone Safari. */
const SILENT_WAV =
  'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==';

export class DomAudioPort implements AudioPort {
  private slots: [HTMLAudioElement, HTMLAudioElement];
  private current = 0;
  private listeners = new Set<(event: AudioEvent) => void>();
  private pendingSeek: number | null = null;
  private preloadedUrl: string | null = null;
  /**
   * The next track waits until this one is playing (speed pass, 2026-12-05): started together, the
   * two downloads split the bandwidth and the song tapped took up to twice as long to start.
   */
  private deferredPreload: string | null = null;
  private currentPlaying = false;

  constructor(create: () => HTMLAudioElement = () => new Audio()) {
    this.slots = [create(), create()];
    for (const el of this.slots) {
      // Nothing is fetched until a stream is loaded or preloaded on purpose (a restored queue
      // must not start a transcode on the server).
      el.preload = 'none';
      el.crossOrigin = null;
    }
    this.attach(this.slots[0]);
  }

  private get el(): HTMLAudioElement {
    return this.slots[this.current] as HTMLAudioElement;
  }

  private get spare(): HTMLAudioElement {
    return this.slots[1 - this.current] as HTMLAudioElement;
  }

  private emit(event: AudioEvent): void {
    for (const l of this.listeners) l(event);
  }

  private handlers = {
    timeupdate: () =>
      this.emit({ type: 'time', position: this.el.currentTime, duration: this.el.duration || 0 }),
    durationchange: () =>
      this.emit({ type: 'time', position: this.el.currentTime, duration: this.el.duration || 0 }),
    playing: () => {
      this.currentPlaying = true;
      this.flushPreload();
      this.emit({ type: 'playing' });
    },
    pause: () => {
      if (!this.el.ended) this.emit({ type: 'paused' });
    },
    waiting: () => this.emit({ type: 'waiting' }),
    ended: () => this.emit({ type: 'ended' }),
    error: () => this.emit({ type: 'error', message: this.el.error?.message || 'media' }),
    loadedmetadata: () => {
      if (this.pendingSeek !== null) {
        this.el.currentTime = this.pendingSeek;
        this.pendingSeek = null;
      }
    },
  };

  /**
   * Blesses both audio elements for later playback while a tap is still being handled: iPhone
   * Safari only lets an element start sound from a person's gesture, and a requested song starts
   * playing minutes after the tap on +. Elements holding a song are left alone.
   */
  unlock(): void {
    for (const el of this.slots) {
      if (el.getAttribute('src')) continue;
      el.muted = true;
      el.src = SILENT_WAV;
      const reset = (): void => {
        el.pause();
        el.removeAttribute('src');
        el.load();
        el.muted = false;
      };
      void el.play().then(reset, reset);
    }
  }

  private attach(el: HTMLAudioElement): void {
    for (const [name, handler] of Object.entries(this.handlers)) el.addEventListener(name, handler);
  }

  private detach(el: HTMLAudioElement): void {
    for (const [name, handler] of Object.entries(this.handlers))
      el.removeEventListener(name, handler);
  }

  load(url: string, position = 0): void {
    this.currentPlaying = false;
    this.pendingSeek = position > 0 ? position : null;
    this.el.preload = 'auto';
    this.el.src = url;
    this.el.load();
  }

  play(): Promise<void> {
    stopPreview(); // one sound at a time: the song takes over from a catalogue sample
    return this.el.play();
  }

  pause(): void {
    this.el.pause();
  }

  seek(seconds: number): void {
    if (Number.isFinite(this.el.duration) || this.el.readyState > 0) this.el.currentTime = seconds;
    else this.pendingSeek = seconds;
  }

  setVolume(volume: number): void {
    for (const el of this.slots) el.volume = volume;
    setPreviewVolume(volume);
  }

  preload(url: string | null): void {
    this.preloadedUrl = url;
    this.deferredPreload = null;
    if (url && !this.currentPlaying && this.spare.src !== url) {
      this.deferredPreload = url;
      return;
    }
    this.applyPreload(url);
  }

  private flushPreload(): void {
    const url = this.deferredPreload;
    this.deferredPreload = null;
    if (url && url === this.preloadedUrl) this.applyPreload(url);
  }

  private applyPreload(url: string | null): void {
    if (url) {
      if (this.spare.src !== url) {
        this.spare.preload = 'auto';
        this.spare.src = url;
        this.spare.load();
      }
    } else {
      this.spare.removeAttribute('src');
      this.spare.preload = 'none';
    }
  }

  takeOver(url: string): boolean {
    // A spare whose stream failed (refused while this one was refused too) is not adopted: the
    // caller loads the track afresh instead of inheriting the error.
    if (this.preloadedUrl !== url || this.spare.src !== url || this.spare.error) return false;
    const old = this.el;
    this.detach(old);
    old.pause();
    old.removeAttribute('src');
    this.current = 1 - this.current;
    this.attach(this.el);
    // The adopted element is buffered already; the track after it waits for its 'playing' too.
    this.currentPlaying = false;
    this.deferredPreload = null;
    this.preloadedUrl = null;
    this.pendingSeek = null;
    return true;
  }

  position(): number {
    return this.el.currentTime;
  }

  duration(): number {
    return Number.isFinite(this.el.duration) ? this.el.duration : 0;
  }

  on(listener: (event: AudioEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  destroy(): void {
    for (const el of this.slots) {
      this.detach(el);
      el.pause();
      el.removeAttribute('src');
    }
    this.listeners.clear();
  }
}

const QUEUE_KEY = 'renaissance.queue';
const POSITION_KEY = 'renaissance.position';

const VOLUME_KEY = 'renaissance.volume';

/**
 * A saved volume comes back at least this loud: phones and narrow windows show no volume slider, so
 * a muted level carried into one would leave songs silent with no way to raise them in the app.
 */
const MIN_RESTORED_VOLUME = 0.05;

/**
 * The volume last set on this browser, raised to 0.05 when lower; `null` when none was saved or it
 * is not a number from 0 to 1.
 */
export function loadVolume(): number | null {
  try {
    const raw = localStorage.getItem(VOLUME_KEY);
    if (raw === null || raw.trim() === '') return null;
    const volume = Number(raw);
    if (!Number.isFinite(volume) || volume < 0 || volume > 1) return null;
    return Math.max(volume, MIN_RESTORED_VOLUME);
  } catch {
    return null;
  }
}

/** Keep the volume for the next visit (a setting of this browser, like the speakers it plays on). */
export function saveVolume(volume: number): void {
  try {
    localStorage.setItem(VOLUME_KEY, String(volume));
  } catch (error) {
    debug('volume save failed', error);
  }
}

const PLAYING_KEY = 'renaissance.playing';

function playingKey(userId: string): string {
  return `${PLAYING_KEY}.${userId}`;
}

/**
 * Whether this user's song was playing when the page was last left. Kept for the browser tab only
 * (sessionStorage): a refresh carries on, a tab or app opened later comes back paused.
 */
export function loadWasPlaying(userId: string): boolean {
  try {
    return sessionStorage.getItem(playingKey(userId)) === '1';
  } catch {
    return false;
  }
}

/** Keep whether the song is playing, so a refresh carries on the same way. */
export function saveWasPlaying(userId: string, playing: boolean): void {
  try {
    sessionStorage.setItem(playingKey(userId), playing ? '1' : '0');
  } catch (error) {
    debug('play state save failed', error);
  }
}

/**
 * The persisted queue (F22): the id of the song behind each key, with the queue's keys and
 * bookkeeping, never the songs themselves. A 20,000-song shuffle of the whole library is under a
 * megabyte this way and about 16 MB as songs, which no browser's localStorage holds (func AA). The
 * songs come back from the library snapshot on restore; one the library no longer has is dropped.
 */
interface SavedQueue {
  userId: string;
  version: 2;
  /** The song behind each key, aligned with `keys`. */
  ids: string[];
  keys: number[];
  orderKeys: number[];
  index: number;
  history: number[];
  nextKey: number;
  shuffle: boolean;
  albumAware: boolean;
  repeat: RepeatMode;
  position: number;
}

/** The shape before version 2, whole songs; still read once so an upgrade keeps the queue. */
interface LegacySavedQueue {
  userId: string;
  queue: unknown;
  position: number;
}

function queueKey(userId: string): string {
  return `${QUEUE_KEY}.${userId}`;
}

/**
 * The position lives under its own key: it changes every few seconds while the queue, a megabyte
 * for a 20,000-song shuffle, changes only when the user touches it (prod AK). The queue record
 * keeps a position too, for the reload that follows a queue change before the next tick.
 */
function positionKey(userId: string): string {
  return `${POSITION_KEY}.${userId}`;
}

/** Write only the position for this user; false when the browser refused. */
export function savePosition(userId: string, position: number): boolean {
  try {
    localStorage.setItem(positionKey(userId), String(Math.floor(position)));
    return true;
  } catch (error) {
    debug('position save failed', error);
    return false;
  }
}

/** Write the queue for this user; false when the browser refused (quota, private window). */
export function saveQueue(userId: string, queue: QueueState, position: number): boolean {
  try {
    const saved: SavedQueue = {
      userId,
      version: 2,
      ids: queue.items.map((t) => t.id),
      keys: queue.keys,
      orderKeys: queue.orderKeys,
      index: queue.index,
      history: queue.history,
      nextKey: queue.nextKey,
      shuffle: queue.shuffle,
      albumAware: queue.albumAware,
      repeat: queue.repeat,
      position,
    };
    localStorage.setItem(queueKey(userId), JSON.stringify(saved));
    localStorage.setItem(positionKey(userId), String(position));
    return true;
  } catch (error) {
    debug('queue save failed', error);
    return false;
  }
}

/** Remove a user's saved queue and position from this browser (sign-out, F86). */
export function forgetQueue(userId: string): void {
  try {
    localStorage.removeItem(queueKey(userId));
    localStorage.removeItem(positionKey(userId));
    sessionStorage.removeItem(playingKey(userId));
    localStorage.removeItem(playingKey(userId));
  } catch {
    /* nothing to forget */
  }
}

const isInts = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((v) => Number.isInteger(v));

/**
 * Read a user's saved queue, with the songs looked up in the library by id. A song the library no
 * longer holds is left out; when the current song is one of them, the song after it is current and
 * the position starts from zero. Nothing left, or garbage, is `null`.
 */
export function loadQueue(
  userId: string,
  lookup: (id: string) => Track | undefined,
): { queue: QueueState; position: number } | null {
  try {
    const raw = localStorage.getItem(queueKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedQueue & LegacySavedQueue>;
    const fromRecord =
      typeof parsed.position === 'number' && parsed.position >= 0 ? parsed.position : 0;
    if (parsed.version !== 2) {
      const queue = parseQueue(parsed.queue);
      return queue.items.length ? { queue, position: fromRecord } : null;
    }
    // The position key is written more often than the record; it wins when it parses.
    const ownRaw = localStorage.getItem(positionKey(userId));
    const own = ownRaw === null || ownRaw === '' ? Number.NaN : Number(ownRaw);
    const position = Number.isFinite(own) && own >= 0 ? own : fromRecord;
    const rehydrated = rehydrate(parsed, lookup);
    if (!rehydrated || !rehydrated.queue.items.length) return null;
    return { queue: rehydrated.queue, position: rehydrated.currentKept ? position : 0 };
  } catch {
    return null;
  }
}

function rehydrate(
  saved: Partial<SavedQueue>,
  lookup: (id: string) => Track | undefined,
): { queue: QueueState; currentKept: boolean } | null {
  const { ids, keys, orderKeys, history, index } = saved;
  if (
    !Array.isArray(ids) ||
    !isInts(keys) ||
    !isInts(orderKeys) ||
    !isInts(history) ||
    ids.length !== keys.length ||
    orderKeys.length !== keys.length ||
    !Number.isInteger(index) ||
    (index as number) < -1 ||
    (index as number) >= ids.length
  ) {
    return null;
  }
  const at = index as number;
  const byKey = new Map<number, Track>();
  const items: Track[] = [];
  const keptKeys: number[] = [];
  let keptBefore = 0;
  let currentKept = false;
  ids.forEach((id, i) => {
    const key = keys[i] as number;
    const track = typeof id === 'string' ? lookup(id) : undefined;
    if (!track) return;
    byKey.set(key, track);
    items.push(track);
    keptKeys.push(key);
    if (i < at) keptBefore += 1;
    if (i === at) currentKept = true;
  });
  const keptOrderKeys = orderKeys.filter((key) => byKey.has(key));
  const queue: QueueState = {
    items,
    index: at < 0 ? -1 : currentKept ? keptBefore : Math.min(keptBefore, items.length - 1),
    order: keptOrderKeys.map((key) => byKey.get(key) as Track),
    keys: keptKeys,
    orderKeys: keptOrderKeys,
    history: history.filter((key) => byKey.has(key)),
    nextKey:
      typeof saved.nextKey === 'number' ? saved.nextKey : Math.max(-1, ...keys, ...orderKeys) + 1,
    shuffle: saved.shuffle === true,
    albumAware: saved.albumAware === true,
    repeat: saved.repeat === 'all' || saved.repeat === 'one' ? saved.repeat : 'off',
  };
  return { queue, currentKept };
}

/**
 * The user whose saved queue has been put back on this page. Until then the play state and the
 * position are not written: the paused state of the restore itself would overwrite "was playing".
 */
let restoredFor: string | null = null;
/** Set once the page is being left (pagehide): the browser stopping the audio is not the user pausing. */
let leaving = false;
/** A refresh found the song playing; it carries on as soon as the browser allows sound. */
let resumePending = false;
const pageCleanups: Array<() => void> = [];

let player: Player | null = null;
let domAudio: DomAudioPort | null = null;

/** See `DomAudioPort.unlock`; call it from a tap. */
export function unlockAudio(): void {
  getPlayer();
  domAudio?.unlock();
}

/** The one Player for the page, created on first use and kept across sign-ins (the session is read live). */
export function getPlayer(): Player {
  if (player) return player;
  domAudio = new DomAudioPort();
  const created = new Player({
    audio: domAudio,
    adapter: new Proxy({} as never, {
      get: (_target, prop) => {
        const adapter = sessionStore.get().adapter;
        if (!adapter) return () => '';
        const value = adapter[prop as keyof typeof adapter];
        return typeof value === 'function' ? value.bind(adapter) : value;
      },
    }),
    session: () => sessionStore.get().session,
    network: () => networkFor(settingsStore.get()),
    settings: () => playbackSettingsFrom(settingsStore.get()),
    onReportError: (error) =>
      reportError('report', 'Jellyfin did not take a play report', {}, error),
  });
  player = created;
  // The saved volume goes on before anything listens: a change seen by the queue's saver before
  // the queue is restored would write the empty queue over the saved one.
  attachVolume(created);
  onPreviewStart(() => created.pause()); // a no-op unless a song is playing or loading
  // A song that would not play goes on the error log, once per song and reason.
  let lastError: string | null = null;
  created.subscribe((snapshot) => {
    if (!snapshot.error) {
      lastError = null;
      return;
    }
    const track = currentTrack(snapshot.queue);
    const key = `${track?.id ?? ''}|${snapshot.error}`;
    if (key === lastError) return;
    lastError = key;
    reportError('playback', 'a song would not play', {
      song: track ? `${track.title} — ${track.artistName}` : undefined,
      id: track?.id,
      reason: snapshot.error,
      method: snapshot.method,
    });
  });
  attachPersistence(created);
  attachPlayState(created);
  attachMediaSession(created);
  // The library's startup refresh waits while a song is loading (first-load pass, 2026-12-06).
  created.subscribe((snapshot) => noteSongStarting(snapshot.status === 'loading'));
  return created;
}

/** The volume comes back from the last visit and every change is kept. */
function attachVolume(p: Player): void {
  const saved = loadVolume();
  if (saved !== null) p.setVolume(saved);
  let last = p.snapshot.volume;
  p.subscribe((snapshot) => {
    if (snapshot.volume === last) return;
    last = snapshot.volume;
    saveVolume(last);
  });
}

/** A save that fails is said once per page: the queue still works, it just lasts the session. */
let saveFailureReported = false;

function persist(userId: string, queue: QueueState, position: number): void {
  if (saveQueue(userId, queue, position) || saveFailureReported) return;
  saveFailureReported = true;
  toast(i18n.t('queue.saveFailed'), { tone: 'danger' });
}

function attachPersistence(p: Player): void {
  let positionTimer: ReturnType<typeof setTimeout> | undefined;
  // The queue the player starts with is not a change to save (it is empty until the restore).
  let lastQueue: QueueState = p.snapshot.queue;
  let lastUserId: string | undefined = sessionStore.get().session?.userId;
  const clearTimer = (): void => {
    if (positionTimer) clearTimeout(positionTimer);
    positionTimer = undefined;
  };
  // A sign-out or a change of user ends the tick: it must not write the previous user's key back
  // after `forgetQueue` removed it (prod AL).
  sessionStore.subscribe((state) => {
    const userId = state.session?.userId;
    if (userId === lastUserId) return;
    lastUserId = userId;
    // Only a change made after this point is saved for the new user: a volume change or a tick
    // before their queue is restored must not write the queue on screen over theirs.
    lastQueue = p.snapshot.queue;
    clearTimer();
  });
  p.subscribe((snapshot) => {
    const userId = sessionStore.get().session?.userId;
    if (!userId || leaving) return;
    if (snapshot.queue !== lastQueue) {
      // A queue change is saved at once; a reload a moment later must find it.
      lastQueue = snapshot.queue;
      persist(userId, snapshot.queue, Math.floor(snapshot.position));
      return;
    }
    // The position alone, at most every five seconds, without postponing itself (prod AK). An empty
    // queue has no position worth keeping: a volume change before the restore must not save 0.
    if (positionTimer || !snapshot.queue.items.length) return;
    positionTimer = setTimeout(() => {
      positionTimer = undefined;
      // The user is read again now: the one from five seconds ago may have signed out.
      const now = sessionStore.get().session?.userId;
      if (!now || leaving) return;
      savePosition(now, p.snapshot.position);
    }, 5000);
  });
}

function listen(target: EventTarget, type: string, handler: (event: Event) => void): () => void {
  target.addEventListener(type, handler);
  return () => target.removeEventListener(type, handler);
}

/** Playing or paused is kept as it changes, and the exact position is kept when the page is left. */
function attachPlayState(p: Player): void {
  p.subscribe((snapshot) => {
    const userId = sessionStore.get().session?.userId;
    if (snapshot.status === 'playing' || snapshot.status === 'loading') resumePending = false;
    if (!userId || userId !== restoredFor || leaving || resumePending) return;
    if (snapshot.status === 'playing' || snapshot.status === 'loading')
      saveWasPlaying(userId, true);
    else if (snapshot.status !== 'error') saveWasPlaying(userId, false);
    // A song that failed keeps the last state: a refresh tries it again the same way.
  });
  if (typeof window === 'undefined') return;
  pageCleanups.push(
    listen(window, 'pagehide', () => {
      const userId = sessionStore.get().session?.userId;
      if (!userId || userId !== restoredFor) return;
      if (p.snapshot.queue.items.length) savePosition(userId, p.snapshot.position);
      leaving = true;
    }),
    // Back from the back/forward cache: the page is live again.
    listen(window, 'pageshow', () => {
      leaving = false;
    }),
  );
}

/**
 * Whether this page may start sound without a tap. Chrome allows it on a site the person plays
 * music on often; Safari (and every iPhone) does not, so the song waits for the first tap.
 */
function canAutoplay(): Promise<boolean> {
  const nav = navigator as Navigator & { getAutoplayPolicy?: (type: string) => string };
  try {
    if (typeof nav.getAutoplayPolicy === 'function')
      return Promise.resolve(nav.getAutoplayPolicy('mediaelement') === 'allowed');
  } catch {
    /* fall through to the probe */
  }
  return new Promise((resolve) => {
    const probe = new Audio();
    const done = (allowed: boolean): void => {
      clearTimeout(timer);
      probe.pause();
      probe.removeAttribute('src');
      resolve(allowed);
    };
    const timer = setTimeout(() => done(false), 2000);
    try {
      probe.src = SILENT_WAV;
      const started = probe.play();
      if (started && typeof started.then === 'function')
        started.then(
          () => done(true),
          () => done(false),
        );
      else done(true);
    } catch {
      done(false);
    }
  });
}

const INTERACTIVE = 'button, a, input, select, textarea, label, [role="button"], [role="slider"]';

/**
 * The song was playing before the refresh: play it again from where it was, now if the browser
 * allows sound, otherwise on the first tap or key on a plain part of the page. A tap on a control
 * (Play, a song row, a sample, a link) is the user choosing something else: it ends the wait.
 */
function resumeAfterReload(p: Player): void {
  cancelResume();
  resumePending = true;
  const gestureCleanups: Array<() => void> = [];
  const unlisten = (): void => {
    while (gestureCleanups.length) gestureCleanups.pop()?.();
  };
  // Watching one try to see whether the browser let it play.
  let watch: (() => void) | null = null;
  const stop = (): void => {
    resumePending = false;
    unlisten();
    watch?.();
    watch = null;
  };
  // Where the last touch began: a touch that moved was a scroll, which a browser does not take as
  // leave to play.
  let touchStart: { x: number; y: number } | null = null;
  // Tries the browser refused: the player then sits in 'error' until the next one.
  let refused = 0;
  const arm = (): void => {
    const onGesture = (event: Event): void => {
      if (!resumePending) {
        stop();
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(INTERACTIVE)) {
        // A key or touch on a control is followed by its click, which ends the wait.
        if (event.type === 'click') stop();
        return;
      }
      if (event.type === 'keyup' && (event as KeyboardEvent).key === 'Escape') return;
      if (event.type === 'touchend') {
        const touch = (event as TouchEvent).changedTouches?.[0];
        if (
          touch &&
          touchStart &&
          Math.hypot(touch.clientX - touchStart.x, touch.clientY - touchStart.y) > 10
        )
          return;
      }
      playIfStillPaused();
    };
    gestureCleanups.push(
      listen(document, 'touchstart', (event: Event) => {
        const touch = (event as TouchEvent).touches?.[0];
        touchStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
      }),
    );
    for (const type of ['click', 'keyup', 'touchend'])
      gestureCleanups.push(listen(document, type, onGesture));
  };
  const playIfStillPaused = (): void => {
    const wanted = resumePending;
    unlisten();
    const status = p.snapshot.status;
    if (!wanted || !(status === 'paused' || (refused > 0 && status === 'error'))) {
      stop();
      return;
    }
    // The browser may still say no (a gesture it does not count): then wait for the next one.
    watch?.();
    watch = p.subscribe((snapshot) => {
      if (snapshot.status === 'loading') return;
      watch?.();
      watch = null;
      // Only the browser asking for a gesture is worth another tap; a broken song is not, and three
      // refusals are enough.
      if (snapshot.status === 'error' && wantsGesture(snapshot.error) && refused < 3) {
        refused += 1;
        resumePending = true;
        arm();
      } else stop();
    });
    void p.play();
  };
  activeResume = stop;
  pageCleanups.push(stop);
  void canAutoplay().then((allowed) => {
    if (!resumePending) return; // the user already played or chose something
    if (allowed) playIfStillPaused();
    else arm();
  });
}

/** The resume waiting for a tap, if any; ended on a sign-out so it never plays the next person's. */
let activeResume: (() => void) | null = null;

export function cancelResume(): void {
  activeResume?.();
  activeResume = null;
}

/** The browser's "play only after a tap" refusal (Chrome, Safari, Firefox wording), not a broken song. */
function wantsGesture(error: string | null | undefined): boolean {
  return /not allowed|interact|gesture/i.test(error ?? '');
}

/**
 * Restore the saved queue for a user once, after sign-in, at the saved position; it plays on if it
 * was playing when the page was left (refresh) and stays paused if it was paused. The songs come
 * from the library snapshot, so this waits for the cache to be read (and, on a first sign-in, for
 * the first sync) and gives up if the user signs out meanwhile.
 */
export function restoreQueue(userId: string): void {
  const p = getPlayer();
  if (p.snapshot.queue.items.length) {
    restoredFor = userId;
    return;
  }
  const wasPlaying = loadWasPlaying(userId);
  const attempt = (): boolean => {
    const { snapshot, ready, sync } = libraryStore.get();
    const firstSync =
      !ready || sync.status === 'loading' || (sync.status === 'syncing' && !snapshot.syncedAt);
    if (firstSync) return false;
    const byId = new Map(snapshot.tracks.map((t) => [t.id, t]));
    const saved = loadQueue(userId, (id) => byId.get(id));
    const restored = Boolean(saved && !p.snapshot.queue.items.length);
    if (saved && restored) p.restore(saved.queue, saved.position);
    restoredFor = userId;
    if (restored && wasPlaying) resumeAfterReload(p);
    return true;
  };
  if (attempt()) return;
  const unsubscribe = libraryStore.subscribe(() => {
    if (sessionStore.get().session?.userId !== userId || attempt()) unsubscribe();
  });
}

export function artworkUrl(track: Track, width: number): string | null {
  const { adapter, session } = sessionStore.get();
  if (!adapter || !session || !track.imageId) return null;
  return adapter.imageUrl(session, track.imageId, width);
}

function attachMediaSession(p: Player): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', () => void p.play());
  ms.setActionHandler('pause', () => p.pause());
  ms.setActionHandler('previoustrack', () => p.previous());
  ms.setActionHandler('nexttrack', () => p.next());
  ms.setActionHandler('seekto', (details) => {
    if (typeof details.seekTime === 'number') p.seek(details.seekTime);
  });
  ms.setActionHandler('seekbackward', (details) =>
    p.seek(p.snapshot.position - (details.seekOffset ?? 10)),
  );
  ms.setActionHandler('seekforward', (details) =>
    p.seek(p.snapshot.position + (details.seekOffset ?? 10)),
  );
  let lastTrack: Track | undefined;
  p.subscribe((snapshot) => {
    const track = snapshot.queue.items[snapshot.queue.index];
    if (track !== lastTrack) {
      lastTrack = track;
      if (!track) {
        ms.metadata = null;
      } else {
        const art = [192, 512].flatMap((size) => {
          const src = artworkUrl(track, size);
          return src ? [{ src, sizes: `${size}x${size}`, type: 'image/jpeg' }] : [];
        });
        ms.metadata = new MediaMetadata({
          title: track.title || i18n.t('library.untitled'),
          artist: track.artistName,
          album: track.albumTitle ?? '',
          artwork: art,
        });
      }
    }
    ms.playbackState =
      snapshot.status === 'playing' || snapshot.status === 'loading'
        ? 'playing'
        : snapshot.status === 'paused'
          ? 'paused'
          : 'none';
    if (track && snapshot.duration > 0 && typeof ms.setPositionState === 'function') {
      try {
        ms.setPositionState({
          duration: snapshot.duration,
          position: Math.min(snapshot.position, snapshot.duration),
          playbackRate: 1,
        });
      } catch {
        /* a position past the duration during a seek is harmless */
      }
    }
  });
}

/** For tests. */
export function resetPlayerForTests(): void {
  player?.destroy();
  player = null;
  saveFailureReported = false;
  while (pageCleanups.length) pageCleanups.pop()?.();
  restoredFor = null;
  leaving = false;
  resumePending = false;
}
