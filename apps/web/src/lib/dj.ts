/**
 * The talking DJ (F85, ADR 0036) on the web: decides which songs get an intro (every song, every
 * few, the start of a mix; at most 20 an hour), asks the hub for the words about 30 seconds before
 * the song, and speaks them over the outgoing song's last seconds with that song turned down. The
 * first song of a mix has no song before it, so its intro is said over its own opening, turned
 * down the same way. Next, Previous, a tapped song or a pause stops the voice and brings the volume
 * back; so does switching the DJ off. Loaded only while the DJ is on (`player.ts`).
 */
import {
  advance,
  createDjClient,
  introRequest,
  newSchedule,
  shouldIntroduce,
  spokenSeconds,
} from '@renaissance/core/dj';
import type { DjClient, DjIntro, DjIntroRequest, DjSchedule } from '@renaissance/core/dj';
import { next } from '@renaissance/core';
import type { PlayerSnapshot, QueueState, Settings, Track } from '@renaissance/core';

import { hubStore } from './hub';
import { i18n } from './i18n';
import { debug } from './log';
import { canDuckPlayback, duckPlayback } from './player';
import { sessionStore } from './session';
import { settingsStore } from './settings';
import { speakerSource } from './speech';
import type { Speaker, Utterance } from './speech';

/** How loud the songs stay while the DJ talks. */
export const DUCK_LEVEL = 0.2;
/** Seconds before the end of a song that the next one's intro is asked for. */
export const PREFETCH_SECONDS = 30;
/** The first song of a mix: its intro is dropped if it is not ready this far in. */
export const START_WINDOW_SECONDS = 8;
/** A song left with less than this to go ended by itself; more, and someone skipped it. */
export const NATURAL_END_SECONDS = 1.5;
/** The longest the DJ talks; the hub's intros stay near 12 seconds, a template can run longer. */
export const MAX_SPOKEN_SECONDS = 20;
/** Steps and milliseconds of a volume ramp, so the duck is a fade and not a jump. */
const RAMP_STEPS = 6;
const RAMP_MS = 50;

export interface PlayerLike {
  readonly snapshot: PlayerSnapshot;
  subscribe(listener: (snapshot: PlayerSnapshot) => void): () => void;
}

export interface DjDeps {
  player: PlayerLike;
  speaker: Speaker;
  /** The hub's intro; null when there is no hub to ask. */
  client: () => Pick<DjClient, 'intro'> | null;
  duck: (level: number) => void;
  /** False where a page cannot set a song's volume (iPhone and iPad Safari): the DJ stays quiet. */
  canDuck?: () => boolean;
  settings: () => Settings['dj'];
  language: () => 'en' | 'gu';
  now?: () => number;
  hour?: () => number;
  /** Why a mix's songs are in it, when the screen that started it said (Discover, a mood). */
  reason?: () => string | undefined;
}

interface Plan {
  /** The queue entry the intro is for (its key, so the same song twice is two entries). */
  key: number;
  speak: boolean;
  /** Said over this song's own opening (the first of a mix), not the song before. */
  atStart: boolean;
  intro?: DjIntro;
  abort: AbortController;
  utterance?: Utterance;
  watchdog?: ReturnType<typeof setTimeout>;
  state: 'waiting' | 'ready' | 'speaking' | 'done';
}

const keyOf = (s: PlayerSnapshot): number | undefined =>
  s.queue.index >= 0 ? s.queue.keys[s.queue.index] : undefined;

/**
 * A new mix is a new queue: `replace` mints new keys for every song, while shuffling, moving,
 * removing or adding songs keeps the keys of the songs that stay.
 */
function isNewMix(before: QueueState, after: QueueState): boolean {
  if (before === after || !after.keys.length) return false;
  const kept = new Set(before.keys);
  return !after.keys.some((k) => kept.has(k));
}

/** The queue entry that plays when this one ends by itself, if it is another one. */
function upcoming(queue: QueueState): { key: number; track: Track } | null {
  const after = next(queue);
  const key = after.keys[after.index];
  const track = after.items[after.index];
  if (after === queue || key === undefined || !track || key === queue.keys[queue.index])
    return null;
  return { key, track };
}

export function createDj(deps: DjDeps): () => void {
  const now = deps.now ?? Date.now;
  const hour = deps.hour ?? (() => new Date().getHours());
  const canDuck = deps.canDuck ?? (() => true);
  let schedule: DjSchedule = newSchedule();
  let plan: Plan | null = null;
  let duckedTo = 1;
  let ramp: ReturnType<typeof setInterval> | undefined;
  const first = deps.player.snapshot;
  let currentKey = keyOf(first);
  let lastQueue = first.queue;
  let last = { position: first.position, duration: first.duration };
  // A song already playing when the DJ starts is counted, without an intro.
  if (currentKey !== undefined) schedule = advance(schedule, false, now());

  const rampTo = (level: number): void => {
    if (ramp) clearInterval(ramp);
    const from = duckedTo;
    let step = 0;
    duckedTo = level;
    ramp = setInterval(() => {
      step += 1;
      deps.duck(from + ((level - from) * step) / RAMP_STEPS);
      if (step >= RAMP_STEPS) {
        clearInterval(ramp);
        ramp = undefined;
      }
    }, RAMP_MS);
  };

  /**
   * The language the intro is said in: the app's, or English when the device has no voice for it;
   * null when it cannot speak, or cannot turn the song down (the voice would be over it at full volume).
   */
  const speechLanguage = (): 'en' | 'gu' | null => {
    if (!deps.speaker.available() || !canDuck()) return null;
    const wanted = deps.language();
    if (deps.speaker.voices(wanted).length) return wanted;
    return deps.speaker.voices('en').length ? 'en' : null;
  };

  /** Stops the plan's call and voice for good and brings the volume back; the plan stays known. */
  const silence = (target: Plan): void => {
    target.abort.abort();
    if (target.watchdog) clearTimeout(target.watchdog);
    const wasSpeaking = target.state === 'speaking';
    target.state = 'done';
    if (wasSpeaking) target.utterance?.cancel();
    if (duckedTo !== 1) rampTo(1);
  };

  /**
   * A finished plan is let go once its song is playing (or it was the opening's): before the
   * hand-over a tail intro stays known, so it is neither asked for nor said twice.
   */
  const release = (target: Plan): void => {
    if (plan === target && (target.atStart || target.key === currentKey)) plan = null;
  };

  const drop = (): void => {
    if (!plan) return;
    silence(plan);
    plan = null;
  };

  const fetchIntro = (target: Plan, track: Track): void => {
    const language = speechLanguage();
    const client = deps.client();
    if (!language || !client) {
      target.speak = false;
      return;
    }
    const reason = deps.reason?.();
    const request: DjIntroRequest = introRequest(track, {
      language,
      hour: hour(),
      ...(reason ? { reason } : {}),
    });
    client.intro(request, target.abort.signal).then(
      (intro) => {
        if (plan !== target || target.state !== 'waiting') return;
        target.intro = intro;
        target.state = 'ready';
        tick(deps.player.snapshot);
      },
      (error: unknown) => {
        if (plan === target) target.speak = false;
        debug('dj intro failed', error);
      },
    );
  };

  const say = (target: Plan): void => {
    if (!target.intro) return;
    target.state = 'speaking';
    rampTo(DUCK_LEVEL);
    const utterance = deps.speaker.speak(target.intro.text, {
      language: target.intro.language,
      voice: deps.settings().voice,
    });
    target.utterance = utterance;
    // A voice that never says it is done (a stalled engine) must not keep the music down.
    target.watchdog = setTimeout(
      () => {
        if (target.state === 'speaking') utterance.cancel();
      },
      (spokenSeconds(target.intro.text) * 2 + 3) * 1000,
    );
    void utterance.done.then(() => {
      if (target.state !== 'speaking') return;
      target.state = 'done';
      if (target.watchdog) clearTimeout(target.watchdog);
      release(target);
      rampTo(1);
    });
  };

  const onTrackChange = (s: PlayerSnapshot): void => {
    const natural = last.duration > 0 && last.duration - last.position <= NATURAL_END_SECONDS;
    const key = keyOf(s);
    const track = s.queue.index >= 0 ? s.queue.items[s.queue.index] : undefined;
    const newMix = isNewMix(lastQueue, s.queue);
    currentKey = key;
    if (newMix) schedule = newSchedule();
    if (plan && !plan.atStart && plan.key === key && natural && !newMix) {
      // The intro planned for this song: said over the song before (or still being said); the
      // song stays down until the voice ends. A late intro is said over the opening instead.
      schedule = advance(schedule, plan.speak, now());
      if (!plan.speak || plan.state === 'done') plan = null;
      return;
    }
    // Skipped, a new mix, or a song nobody planned for: the voice stops.
    drop();
    if (!track || key === undefined) return;
    const settings = deps.settings();
    const yes =
      settings.enabled &&
      schedule.songInMix === 0 &&
      shouldIntroduce(settings.every, schedule, now());
    schedule = advance(schedule, yes, now());
    if (!yes) return;
    plan = { key, speak: true, atStart: true, abort: new AbortController(), state: 'waiting' };
    fetchIntro(plan, track);
  };

  const tick = (s: PlayerSnapshot): void => {
    if (keyOf(s) !== currentKey) onTrackChange(s);
    lastQueue = s.queue;
    last = { position: s.position, duration: s.duration };
    if (s.status === 'paused' || s.status === 'idle' || s.status === 'error') {
      // A pause or a stop silences the voice, and that intro is not said again; cut off, it does
      // not count as said.
      if (plan?.state === 'speaking') {
        plan.speak = false;
        silence(plan);
        release(plan);
      }
      return;
    }
    if (s.status !== 'playing') return;
    const key = keyOf(s);
    if (plan?.atStart) {
      if (plan.intro && spokenSeconds(plan.intro.text) > MAX_SPOKEN_SECONDS) plan.speak = false;
      if (!plan.speak || plan.state === 'done') plan = null;
      else if (plan.state === 'ready' && plan.key === key) {
        if (s.position <= START_WINDOW_SECONDS) say(plan);
        else drop();
      } else if (plan.state === 'waiting' && s.position > START_WINDOW_SECONDS) drop();
      // Waiting for the words, or saying them: the song's end is planned once they are done.
      if (plan) return;
    }
    // The next song is playing and its words never came in time: it goes without.
    if (plan && plan.key === key && plan.state === 'waiting' && s.position > START_WINDOW_SECONDS)
      drop();
    if (s.duration <= 0) return;
    const remaining = s.duration - s.position;
    if (!plan && remaining <= PREFETCH_SECONDS) {
      const coming = upcoming(s.queue);
      if (!coming) return;
      const settings = deps.settings();
      const speak = settings.enabled && shouldIntroduce(settings.every, schedule, now());
      plan = {
        key: coming.key,
        speak,
        atStart: false,
        abort: new AbortController(),
        state: 'waiting',
      };
      if (speak) fetchIntro(plan, coming.track);
      return;
    }
    // Words far longer than an intro (a template for a very long title) are not said.
    if (
      plan?.state === 'ready' &&
      plan.intro &&
      spokenSeconds(plan.intro.text) > MAX_SPOKEN_SECONDS
    )
      plan.speak = false;
    if (plan?.state === 'ready' && plan.speak && plan.intro) {
      if (plan.key === key) {
        // The words came after the hand-over: said over this song's opening, if still early.
        if (s.position <= START_WINDOW_SECONDS) say(plan);
        else drop();
      } else if (remaining <= spokenSeconds(plan.intro.text) + 1) say(plan);
    }
  };

  const unsubscribe = deps.player.subscribe(tick);
  return () => {
    unsubscribe();
    drop();
    if (ramp) clearInterval(ramp);
    ramp = undefined;
    duckedTo = 1;
    deps.duck(1);
  };
}

/** The DJ for the page's player, with the hub, the speaker and the settings in force. */
export function startDj(player: PlayerLike): () => void {
  return createDj({
    player,
    speaker: speakerSource.get(),
    client: () => {
      const { client } = hubStore.get();
      const { session } = sessionStore.get();
      return client && session ? createDjClient({ url: client.url, token: session.token }) : null;
    },
    duck: duckPlayback,
    canDuck: canDuckPlayback,
    settings: () => settingsStore.get().dj,
    language: () => (i18n.language === 'gu' ? 'gu' : 'en'),
  });
}
