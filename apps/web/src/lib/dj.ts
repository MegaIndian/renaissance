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
import { peekNext } from '@renaissance/core';
import type { PlayerSnapshot, Settings, Track } from '@renaissance/core';

import { hubStore } from './hub';
import { i18n } from './i18n';
import { debug } from './log';
import { duckPlayback } from './player';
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
  settings: () => Settings['dj'];
  language: () => 'en' | 'gu';
  now?: () => number;
  hour?: () => number;
  /** Why a mix's songs are in it, when the screen that started it said (Discover, a mood). */
  reason?: () => string | undefined;
}

interface Plan {
  /** The song the intro is for. */
  trackId: string;
  speak: boolean;
  /** Said over this song's own opening (the first of a mix), not the song before. */
  atStart: boolean;
  intro?: DjIntro;
  abort: AbortController;
  utterance?: Utterance;
  state: 'waiting' | 'ready' | 'speaking' | 'done';
}

const keyOf = (s: PlayerSnapshot): number | undefined =>
  s.queue.index >= 0 ? s.queue.keys[s.queue.index] : undefined;
const trackOf = (s: PlayerSnapshot): Track | undefined =>
  s.queue.index >= 0 ? s.queue.items[s.queue.index] : undefined;
/** A new mix is a new queue: `replace` gives its first song a new key; adding songs does not. */
const mixOf = (s: PlayerSnapshot): number | undefined => s.queue.keys[0];

export function createDj(deps: DjDeps): () => void {
  const now = deps.now ?? Date.now;
  const hour = deps.hour ?? (() => new Date().getHours());
  let schedule: DjSchedule = newSchedule();
  let plan: Plan | null = null;
  let duckedTo = 1;
  let ramp: ReturnType<typeof setInterval> | undefined;
  const first = deps.player.snapshot;
  let currentKey = keyOf(first);
  let mixKey = mixOf(first);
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

  /** The language the intro is said in: the app's, or English when the device has no voice for it. */
  const speechLanguage = (): 'en' | 'gu' | null => {
    if (!deps.speaker.available()) return null;
    const wanted = deps.language();
    if (deps.speaker.voices(wanted).length) return wanted;
    return deps.speaker.voices('en').length ? 'en' : null;
  };

  const drop = (): void => {
    if (!plan) return;
    plan.abort.abort();
    plan.utterance?.cancel();
    plan.state = 'done';
    plan = null;
    if (duckedTo !== 1) rampTo(1);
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
    void utterance.done.then(() => {
      if (target.state !== 'speaking') return;
      target.state = 'done';
      if (plan === target) plan = null;
      rampTo(1);
    });
  };

  const onTrackChange = (s: PlayerSnapshot): void => {
    const natural = last.duration > 0 && last.duration - last.position <= NATURAL_END_SECONDS;
    const track = trackOf(s);
    const newMix = mixOf(s) !== mixKey;
    mixKey = mixOf(s);
    currentKey = keyOf(s);
    if (newMix) schedule = newSchedule();
    if (plan && !plan.atStart && plan.trackId === track?.id && natural && !newMix) {
      // The intro planned for this song: said over the song before (or still being said); the
      // song stays down until the voice ends. A late intro is said over the opening instead.
      schedule = advance(schedule, plan.speak, now());
      if (!plan.speak) plan = null;
      return;
    }
    // Skipped, a new mix, or a song nobody planned for: the voice stops.
    drop();
    if (!track) return;
    const settings = deps.settings();
    const yes =
      settings.enabled &&
      schedule.songInMix === 0 &&
      shouldIntroduce(settings.every, schedule, now());
    schedule = advance(schedule, yes, now());
    if (!yes) return;
    plan = {
      trackId: track.id,
      speak: true,
      atStart: true,
      abort: new AbortController(),
      state: 'waiting',
    };
    fetchIntro(plan, track);
  };

  const tick = (s: PlayerSnapshot): void => {
    if (keyOf(s) !== currentKey) onTrackChange(s);
    if (s.status === 'paused' || s.status === 'idle' || s.status === 'error') {
      // A pause or a stop silences the voice and the intro is not said again.
      if (plan?.state === 'speaking') drop();
      last = { position: s.position, duration: s.duration };
      return;
    }
    last = { position: s.position, duration: s.duration };
    if (s.status !== 'playing') return;
    const current = trackOf(s);
    if (plan?.atStart) {
      if (!plan.speak) plan = null;
      else if (plan.state === 'ready' && plan.trackId === current?.id) {
        if (s.position <= START_WINDOW_SECONDS) say(plan);
        else drop();
      } else if (plan.state === 'waiting' && s.position > START_WINDOW_SECONDS) drop();
      // Waiting for the words, or saying them: the song's end is planned once they are done.
      if (plan) return;
    }
    if (s.duration <= 0) return;
    const remaining = s.duration - s.position;
    if (!plan && remaining <= PREFETCH_SECONDS) {
      const next = peekNext(s.queue);
      if (!next) return;
      const settings = deps.settings();
      const speak = settings.enabled && shouldIntroduce(settings.every, schedule, now());
      plan = {
        trackId: next.id,
        speak,
        atStart: false,
        abort: new AbortController(),
        state: 'waiting',
      };
      if (speak) fetchIntro(plan, next);
      return;
    }
    if (plan?.state === 'ready' && plan.speak && plan.intro) {
      if (plan.trackId === current?.id) {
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
    settings: () => settingsStore.get().dj,
    language: () => (i18n.language === 'gu' ? 'gu' : 'en'),
  });
}
