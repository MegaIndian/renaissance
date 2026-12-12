/**
 * The talking DJ's voice (F85): the browser's own `speechSynthesis`, free and on the device, with a
 * voice picked per language and a natural rate and pitch. `speakerSource` is the seam for a voice
 * the hub renders later: anything with the `Speaker` shape can stand in, and the DJ never knows.
 * Loaded with the DJ and the Settings screen, never with the shell.
 */
export interface VoiceChoice {
  /** `SpeechSynthesisVoice.voiceURI`, what Settings stores. */
  id: string;
  name: string;
  lang: string;
}

export interface Utterance {
  /** Resolves when the words are said, cut off or refused; never rejects. */
  done: Promise<void>;
  cancel(): void;
}

export interface Speaker {
  /** False when this device cannot speak at all. */
  available(): boolean;
  /** The voices for a language (`en`, `gu`), the device's default first; every voice without one. */
  voices(language?: string): VoiceChoice[];
  /** Calls back when the device's voices change (they load late in Chrome). */
  onVoicesChanged(listener: () => void): () => void;
  speak(text: string, options: { language: string; voice?: string | undefined }): Utterance;
}

/** A natural pace: a touch slower for Gujarati, whose voices tend to run fast. */
export const RATE: Record<string, number> = { en: 1, gu: 0.95 };
export const PITCH = 1;

/** Picks the stored voice when it speaks this language, else the first voice that does. */
export function pickVoice<V extends { voiceURI: string; lang: string; default?: boolean }>(
  voices: V[],
  language: string,
  wanted?: string,
): V | undefined {
  const fits = voices.filter((v) => v.lang.toLowerCase().split(/[-_]/)[0] === language);
  return (
    fits.find((v) => v.voiceURI === wanted) ??
    fits.find((v) => v.default) ??
    fits.find((v) => v.lang.toLowerCase() === `${language}-in`) ??
    fits[0]
  );
}

/**
 * Utterances being said, held until they end: Chrome can collect one nobody references and then
 * never fire its `end`, which would leave the music turned down.
 */
const live = new Set<SpeechSynthesisUtterance>();

export function browserSpeaker(
  synth: SpeechSynthesis | undefined = typeof window === 'undefined'
    ? undefined
    : window.speechSynthesis,
  Make: typeof SpeechSynthesisUtterance | undefined = typeof window === 'undefined'
    ? undefined
    : window.SpeechSynthesisUtterance,
): Speaker {
  const all = (): SpeechSynthesisVoice[] => {
    try {
      return synth?.getVoices() ?? [];
    } catch {
      return [];
    }
  };
  return {
    available: () => Boolean(synth && Make),
    voices(language) {
      const voices = all();
      const fits = language
        ? voices.filter((v) => v.lang.toLowerCase().split(/[-_]/)[0] === language)
        : voices;
      return [...fits]
        .sort((a, b) => Number(b.default) - Number(a.default))
        .map((v) => ({ id: v.voiceURI, name: v.name, lang: v.lang }));
    },
    onVoicesChanged(listener) {
      if (!synth) return () => undefined;
      synth.addEventListener('voiceschanged', listener);
      return () => synth.removeEventListener('voiceschanged', listener);
    },
    speak(text, { language, voice }) {
      if (!synth || !Make) return { done: Promise.resolve(), cancel: () => undefined };
      const utterance = new Make(text);
      const chosen = pickVoice(all(), language, voice);
      if (chosen) utterance.voice = chosen;
      utterance.lang = chosen?.lang ?? language;
      utterance.rate = RATE[language] ?? 1;
      utterance.pitch = PITCH;
      let finish = (): void => undefined;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const settle = (): void => {
        live.delete(utterance);
        finish();
      };
      utterance.onend = settle;
      utterance.onerror = settle;
      live.add(utterance);
      // One voice at a time: whatever was still talking (a sample, an older intro) stops.
      synth.cancel();
      synth.speak(utterance);
      return {
        done,
        cancel: () => {
          synth.cancel();
          settle();
        },
      };
    },
  };
}

/** The speaker in use: the browser's, unless a hub-side voice has been put in its place. */
export const speakerSource: { current: Speaker | null; get(): Speaker } = {
  current: null,
  get() {
    this.current ??= browserSpeaker();
    return this.current;
  },
};
