/**
 * The Web Speech API as core's `SpeechEngine` (F75, ADR 0039). Chrome and Safari have it (Chrome
 * sends the audio to Google's recognizer, Safari to Apple's or on the device); Firefox does not,
 * and the mic stays hidden there. Loaded with the voice chunk only.
 */
import { voiceProblemOf } from '@renaissance/core/voice';
import type { SpeechEngine, SpeechListener, SpeechStart } from '@renaissance/core/voice';

interface RecognitionAlternative {
  transcript: string;
}
interface RecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: RecognitionAlternative;
}
interface RecognitionResultEvent {
  results: { readonly length: number; [index: number]: RecognitionResult };
}
interface RecognitionErrorEvent {
  error: string;
}
export interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((event: RecognitionResultEvent) => void) | null;
  onerror: ((event: RecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
export type RecognitionConstructor = new () => Recognition;

/** The browser's recognizer, prefixed in Chrome and Safari; null where there is none. */
export function recognitionConstructor(
  scope: Record<string, unknown> = window as unknown as Record<string, unknown>,
): RecognitionConstructor | null {
  const ctor = scope['SpeechRecognition'] ?? scope['webkitSpeechRecognition'];
  return typeof ctor === 'function' ? (ctor as RecognitionConstructor) : null;
}

/** The words so far across the recognizer's results, and whether the last of them is final. */
export function transcriptOf(event: RecognitionResultEvent): { text: string; final: boolean } {
  let text = '';
  let final = false;
  for (let i = 0; i < event.results.length; i++) {
    const result = event.results[i];
    if (!result) continue;
    text += result[0]?.transcript ?? '';
    final = result.isFinal;
  }
  return { text: text.trim(), final };
}

export function webSpeechEngine(ctor = recognitionConstructor()): SpeechEngine {
  let current: Recognition | null = null;
  return {
    // The browser asks for the microphone itself when listening starts; a "no" arrives as the
    // `not-allowed` error.
    requestPermission: () => Promise.resolve(ctor ? 'granted' : 'unavailable'),
    start({ language }: SpeechStart, listener: SpeechListener) {
      if (!ctor) throw new Error('no recognizer');
      const recognition = new ctor();
      recognition.lang = language;
      recognition.interimResults = true;
      recognition.continuous = false;
      recognition.maxAlternatives = 1;
      recognition.onresult = (event) => {
        const { text, final } = transcriptOf(event);
        if (final) listener.final(text);
        else listener.partial(text);
      };
      recognition.onerror = (event) => listener.error(voiceProblemOf(event.error));
      recognition.onend = () => {
        if (current === recognition) current = null;
        listener.end();
      };
      current = recognition;
      recognition.start();
    },
    stop() {
      current?.stop();
    },
    abort() {
      current?.abort();
      current = null;
    },
  };
}
