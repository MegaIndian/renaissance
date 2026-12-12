import {
  createStore,
  initialPlayerSnapshot,
  next,
  replace,
  setRepeat,
  setShuffle,
} from '@renaissance/core';
import type { QueueState } from '@renaissance/core';
import type { PlayerSnapshot, Settings, Track } from '@renaissance/core';
import type { DjIntro, DjIntroRequest } from '@renaissance/core/dj';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { track } from '../test/fakes';
import { DUCK_LEVEL, PREFETCH_SECONDS, createDj } from './dj';
import { DomAudioPort } from './player';
import { browserSpeaker, pickVoice } from './speech';
import type { Speaker } from './speech';

const songs: Track[] = ['a', 'b', 'c', 'd', 'e'].map((id) =>
  track(id, { title: `Song ${id}`, duration: 200, albumTitle: 'Demo', year: 2014 }),
);

interface Said {
  text: string;
  language: string;
  voice: string | undefined;
  cancelled: boolean;
  end(): void;
}

function harness(
  options: {
    dj?: Partial<Settings['dj']>;
    language?: 'en' | 'gu';
    voices?: string[];
    failIntro?: boolean;
    canDuck?: boolean;
    /** Songs whose words never come back. */
    hang?: string[];
    /** The words the hub answers with, by song. */
    text?: (request: DjIntroRequest) => string;
  } = {},
) {
  const store = createStore<PlayerSnapshot>(initialPlayerSnapshot);
  const player = {
    get snapshot() {
      return store.get();
    },
    subscribe: store.subscribe,
  };
  const said: Said[] = [];
  const voices = options.voices ?? ['en', 'gu'];
  const speaker: Speaker = {
    available: () => true,
    voices: (language) =>
      voices
        .filter((l) => !language || l === language)
        .map((l) => ({ id: `voice-${l}`, name: l, lang: l })),
    onVoicesChanged: () => () => undefined,
    speak(text, { language, voice }) {
      let end = (): void => undefined;
      const done = new Promise<void>((resolve) => {
        end = resolve;
      });
      const entry: Said = { text, language, voice, cancelled: false, end: () => end() };
      said.push(entry);
      return {
        done,
        cancel: () => {
          entry.cancelled = true;
          end();
        },
      };
    },
  };
  const asked: DjIntroRequest[] = [];
  const client = {
    intro: vi.fn(async (request: DjIntroRequest): Promise<DjIntro> => {
      asked.push(request);
      if (options.failIntro) throw new Error('hub down');
      if (options.hang?.includes(request.trackId)) return new Promise<DjIntro>(() => undefined);
      return {
        text: options.text?.(request) ?? `Up next, ${request.title}.`,
        language: request.language,
        source: 'template',
        cached: false,
      };
    }),
  };
  const ducks: number[] = [];
  let dj: Settings['dj'] = { enabled: true, every: 'every', ...options.dj };
  let clock = 0;
  const stop = createDj({
    player,
    speaker,
    client: () => client,
    duck: (level) => ducks.push(level),
    canDuck: () => options.canDuck ?? true,
    settings: () => dj,
    language: () => options.language ?? 'en',
    now: () => clock,
    hour: () => 20,
  });
  const set = (patch: Partial<PlayerSnapshot>) => store.set({ ...store.get(), ...patch });
  const duck = () => ducks.at(-1) ?? 1;
  return {
    said,
    asked,
    client,
    stop,
    duck,
    setDj: (patch: Partial<Settings['dj']>) => {
      dj = { ...dj, ...patch };
    },
    /** A new mix starting on its first song. */
    playMix(list = songs) {
      set({
        queue: replace(store.get().queue, list),
        status: 'playing',
        position: 0,
        duration: 200,
      });
    },
    at(position: number) {
      clock += 1000;
      set({ position, status: 'playing' });
    },
    /** The song plays to its end and the next one starts. */
    endSong() {
      set({ position: 199.6 });
      clock += 180_000;
      set({ queue: next(store.get().queue), position: 0, duration: 200, status: 'playing' });
    },
    /** Next pressed mid-song. */
    pressNext() {
      set({ queue: next(store.get().queue, { manual: true }), position: 0, duration: 200 });
    },
    pause: () => set({ status: 'paused' }),
    queue: (change: (q: QueueState) => QueueState) => set({ queue: change(store.get().queue) }),
  };
}

/** Lets the intro's promise land and the volume ramp finish. */
const settle = () => vi.advanceTimersByTimeAsync(500);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the talking DJ', () => {
  it('says the first song’s intro over its opening, turned down, and brings the volume back', async () => {
    const h = harness();
    h.playMix();
    await settle();
    expect(h.asked[0]).toMatchObject({
      trackId: 'a',
      title: 'Song a',
      album: 'Demo',
      year: 2014,
      partOfDay: 'evening',
      language: 'en',
    });
    h.at(0.5);
    await settle();
    expect(h.said.map((s) => s.text)).toEqual(['Up next, Song a.']);
    expect(h.duck()).toBeCloseTo(DUCK_LEVEL);
    h.said[0]!.end();
    await settle();
    expect(h.duck()).toBeCloseTo(1);
  });

  it('asks for the next song’s words near the end and says them over the outgoing tail', async () => {
    const h = harness({ dj: { every: 'every' } });
    h.playMix();
    await settle();
    h.said[0]?.end();
    await settle();
    h.at(100);
    expect(h.asked).toHaveLength(1);
    h.at(200 - PREFETCH_SECONDS);
    await settle();
    expect(h.asked.map((r) => r.trackId)).toEqual(['a', 'b']);
    // Not yet: the words take about 2 seconds; they start with that and a second to spare.
    h.at(190);
    expect(h.said).toHaveLength(1);
    h.at(197.5);
    await settle();
    expect(h.said.map((s) => s.text)).toEqual(['Up next, Song a.', 'Up next, Song b.']);
    expect(h.duck()).toBeCloseTo(DUCK_LEVEL);
    // The hand-over while still talking: the new song stays down until the voice ends.
    h.endSong();
    await settle();
    expect(h.said[1]!.cancelled).toBe(false);
    expect(h.duck()).toBeCloseTo(DUCK_LEVEL);
    h.said[1]!.end();
    await settle();
    expect(h.duck()).toBeCloseTo(1);
  });

  it('stops talking and brings the volume back on Next', async () => {
    const h = harness();
    h.playMix();
    await settle();
    h.said[0]!.end();
    await settle();
    h.at(200 - PREFETCH_SECONDS);
    await settle();
    h.at(197.5);
    await settle();
    expect(h.said).toHaveLength(2);
    h.pressNext();
    await settle();
    expect(h.said[1]!.cancelled).toBe(true);
    expect(h.duck()).toBeCloseTo(1);
  });

  it('stops talking on a pause and does not say it again', async () => {
    const h = harness();
    h.playMix();
    await settle();
    h.at(1);
    await settle();
    expect(h.said).toHaveLength(1);
    h.pause();
    await settle();
    expect(h.said[0]!.cancelled).toBe(true);
    expect(h.duck()).toBeCloseTo(1);
    h.at(2);
    await settle();
    expect(h.said).toHaveLength(1);
  });

  it('every few songs: the first, then every third', async () => {
    const h = harness({ dj: { every: 'few' } });
    h.playMix();
    await settle();
    for (let i = 0; i < 4; i++) {
      h.said.at(-1)?.end();
      h.at(200 - PREFETCH_SECONDS);
      await settle();
      h.at(197);
      await settle();
      h.endSong();
      await settle();
    }
    expect(h.asked.map((r) => r.trackId)).toEqual(['a', 'd']);
  });

  it('only at the start of a mix, and again when a new mix starts', async () => {
    const h = harness({ dj: { every: 'start' } });
    h.playMix();
    await settle();
    h.said[0]!.end();
    h.at(200 - PREFETCH_SECONDS);
    await settle();
    h.endSong();
    await settle();
    expect(h.asked.map((r) => r.trackId)).toEqual(['a']);
    h.playMix([songs[3]!, songs[4]!]);
    await settle();
    expect(h.asked.map((r) => r.trackId)).toEqual(['a', 'd']);
  });

  it('a skipped-to song gets no intro of its own', async () => {
    const h = harness({ dj: { every: 'every' } });
    h.playMix();
    await settle();
    h.said[0]!.end();
    h.at(50);
    h.pressNext();
    await settle();
    h.at(5);
    await settle();
    expect(h.asked.map((r) => r.trackId)).toEqual(['a']);
  });

  it('says nothing when switched off, and stopping it brings the volume back', async () => {
    const h = harness({ dj: { enabled: false } });
    h.playMix();
    await settle();
    h.at(200 - PREFETCH_SECONDS);
    await settle();
    expect(h.client.intro).not.toHaveBeenCalled();
    h.stop();
    expect(h.duck()).toBe(1);
  });

  it('asks in English when the device has no Gujarati voice', async () => {
    const h = harness({ language: 'gu', voices: ['en'] });
    h.playMix();
    await settle();
    expect(h.asked[0]!.language).toBe('en');
    const gu = harness({ language: 'gu' });
    gu.playMix();
    await settle();
    expect(gu.asked[0]!.language).toBe('gu');
  });

  it('carries on quietly when the hub cannot answer', async () => {
    const h = harness({ failIntro: true });
    h.playMix();
    await settle();
    h.at(1);
    await settle();
    expect(h.said).toHaveLength(0);
    expect(h.duck()).toBe(1);
    h.at(200 - PREFETCH_SECONDS);
    await settle();
    expect(h.asked.map((r) => r.trackId)).toEqual(['a', 'b']);
  });

  it('passes the chosen voice to the speaker', async () => {
    const h = harness({ dj: { voice: 'voice-en' } });
    h.playMix();
    await settle();
    h.at(1);
    await settle();
    expect(h.said[0]!.voice).toBe('voice-en');
  });
});

describe('the talking DJ, from the review', () => {
  it('says the next intro once when the voice ends before the song does, and counts it', async () => {
    const h = harness({ dj: { every: 'few' } });
    h.playMix();
    await settle();
    for (let i = 0; i < 4; i++) {
      h.said.at(-1)?.end();
      await settle();
      h.at(200 - PREFETCH_SECONDS);
      await settle();
      h.at(197);
      await settle();
      h.said.at(-1)?.end();
      await settle();
      h.at(198.5);
      h.at(199.4);
      await settle();
      h.endSong();
      await settle();
    }
    expect(h.asked.map((r) => r.trackId)).toEqual(['a', 'd']);
    expect(h.said.map((s) => s.text)).toEqual(['Up next, Song a.', 'Up next, Song d.']);
  });

  it('asks nothing on repeat one: the same entry comes back', async () => {
    const h = harness();
    h.playMix();
    await settle();
    h.said[0]!.end();
    await settle();
    h.queue((q) => setRepeat(q, 'one'));
    for (let p = 170; p < 200; p += 0.25) h.at(p);
    await settle();
    expect(h.asked.map((r) => r.trackId)).toEqual(['a']);
  });

  it('does not take a shuffle mid-mix for a new mix', async () => {
    const h = harness({ dj: { every: 'start' } });
    h.playMix();
    await settle();
    h.said[0]!.end();
    await settle();
    h.at(200 - PREFETCH_SECONDS);
    h.endSong();
    await settle();
    // Shuffle on during the second song: it moves to the front with its own key.
    h.at(50);
    h.queue((q) => setShuffle(q, true, () => 0.3));
    h.at(200 - PREFETCH_SECONDS);
    await settle();
    h.endSong();
    await settle();
    h.at(1);
    await settle();
    expect(h.asked.map((r) => r.trackId)).toEqual(['a']);
  });

  it('brings the volume back when the voice never says it is done', async () => {
    const h = harness();
    h.playMix();
    await settle();
    h.at(1);
    await settle();
    expect(h.duck()).toBeCloseTo(DUCK_LEVEL);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.said[0]!.cancelled).toBe(true);
    expect(h.duck()).toBeCloseTo(1);
  });

  it('stays quiet where the song cannot be turned down', async () => {
    const h = harness({ canDuck: false });
    h.playMix();
    await settle();
    h.at(1);
    await settle();
    expect(h.client.intro).not.toHaveBeenCalled();
    expect(h.said).toHaveLength(0);
  });
});

describe('the talking DJ, second review', () => {
  it('plans the song after when the intro was still talking at the hand-over', async () => {
    const h = harness();
    h.playMix();
    await settle();
    h.said[0]!.end();
    await settle();
    h.at(200 - PREFETCH_SECONDS);
    await settle();
    h.at(197.5);
    await settle();
    h.endSong();
    await settle();
    h.said[1]!.end();
    await settle();
    h.at(200 - PREFETCH_SECONDS);
    await settle();
    expect(h.asked.map((r) => r.trackId)).toEqual(['a', 'b', 'c']);
  });

  it('gives up on words that never come once the song is under way', async () => {
    const h = harness({ hang: ['b'] });
    h.playMix();
    await settle();
    h.said[0]!.end();
    await settle();
    h.at(200 - PREFETCH_SECONDS);
    await settle();
    h.endSong();
    await settle();
    h.at(10);
    h.at(200 - PREFETCH_SECONDS);
    await settle();
    expect(h.asked.map((r) => r.trackId)).toEqual(['a', 'b', 'c']);
  });

  it('does not count a pause-cut intro as said', async () => {
    const h = harness({ dj: { every: 'few' } });
    h.playMix();
    await settle();
    h.at(1);
    await settle();
    h.pause();
    await settle();
    // Song a's intro was cut: b, the next song, is the next to get one.
    h.at(2);
    h.at(200 - PREFETCH_SECONDS);
    await settle();
    expect(h.asked.map((r) => r.trackId)).toEqual(['a']);
  });

  it('does not read out words far longer than an intro', async () => {
    const h = harness({ text: () => Array.from({ length: 80 }, () => 'word').join(' ') });
    h.playMix();
    await settle();
    h.at(1);
    await settle();
    expect(h.said).toHaveLength(0);
    expect(h.duck()).toBe(1);
  });
});

describe('the speaker', () => {
  const voice = (voiceURI: string, lang: string, isDefault = false) =>
    ({ voiceURI, lang, name: voiceURI, default: isDefault }) as SpeechSynthesisVoice;

  it('picks the stored voice for the language, else the default, else Indian English or the first', () => {
    const voices = [voice('us', 'en-US'), voice('in', 'en-IN'), voice('gu', 'gu-IN')];
    expect(pickVoice(voices, 'en', 'us')?.voiceURI).toBe('us');
    expect(pickVoice(voices, 'en', 'gu')?.voiceURI).toBe('in');
    expect(pickVoice(voices, 'gu')?.voiceURI).toBe('gu');
    expect(pickVoice([voice('a', 'en-GB'), voice('b', 'en-US', true)], 'en')?.voiceURI).toBe('b');
    expect(pickVoice(voices, 'fr')).toBeUndefined();
  });

  it('speaks through speechSynthesis with the voice, rate and pitch, and ends on cancel', async () => {
    const spoken: SpeechSynthesisUtterance[] = [];
    const synth = {
      getVoices: () => [voice('gu', 'gu-IN')],
      speak: (u: SpeechSynthesisUtterance) => spoken.push(u),
      cancel: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as SpeechSynthesis;
    class Utter {
      voice: SpeechSynthesisVoice | null = null;
      lang = '';
      rate = 1;
      pitch = 1;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(readonly text: string) {}
    }
    const speaker = browserSpeaker(synth, Utter as unknown as typeof SpeechSynthesisUtterance);
    expect(speaker.voices('gu')).toEqual([{ id: 'gu', name: 'gu', lang: 'gu-IN' }]);
    const u = speaker.speak('હવે પછી', { language: 'gu' });
    expect(spoken[0]).toMatchObject({ text: 'હવે પછી', lang: 'gu-IN', rate: 0.95, pitch: 1 });
    u.cancel();
    await expect(u.done).resolves.toBeUndefined();
    expect(browserSpeaker(undefined, undefined).available()).toBe(false);
  });
});

describe('ducking the audio', () => {
  it('turns the songs down without changing the volume the person set', () => {
    const port = new DomAudioPort(() => document.createElement('audio'));
    port.setVolume(0.8);
    port.setDuck(0.25);
    port.setVolume(0.6);
    port.setDuck(1);
    // Both elements follow the volume times the duck.
    const volumes = (port as unknown as { slots: HTMLAudioElement[] }).slots.map((e) => e.volume);
    expect(volumes).toEqual([0.6, 0.6]);
    port.setDuck(0.5);
    expect((port as unknown as { slots: HTMLAudioElement[] }).slots[0]!.volume).toBeCloseTo(0.3);
  });
});
