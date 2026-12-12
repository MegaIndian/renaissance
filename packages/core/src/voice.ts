/**
 * Voice for the Ask bar (F75, ADR 0039): the recognition state machine both apps share. The app
 * gives it a `SpeechEngine` (iOS `SFSpeechRecognizer` through expo-speech-recognition on the phone,
 * the Web Speech API in Chrome and Safari); the controller asks for permission, shows the words as
 * they come, stops after a pause, and hands the final words to the Ask bar, which sends them to
 * `/ask` exactly as typed words. A subpath of its own (`@renaissance/core/voice`) so the web shell
 * does not carry it.
 */
import { createStore } from './store';
import type { Store } from './store';

/** What the picker offers: English (US, India), Gujarati, Hindi. */
export const voiceLanguages = ['en-US', 'en-IN', 'gu-IN', 'hi-IN'] as const;
export type VoiceLanguage = (typeof voiceLanguages)[number];

export function isVoiceLanguage(value: unknown): value is VoiceLanguage {
  return typeof value === 'string' && (voiceLanguages as readonly string[]).includes(value);
}

/**
 * The first language offered: the stored choice, then the app's language (Gujarati), then the
 * device's region (India), then US English.
 */
export function defaultVoiceLanguage(
  stored: string | null | undefined,
  appLanguage: string,
  deviceLocales: readonly string[] = [],
): VoiceLanguage {
  if (isVoiceLanguage(stored)) return stored;
  if (appLanguage.startsWith('gu')) return 'gu-IN';
  for (const locale of deviceLocales) {
    const tag = locale.replace('_', '-');
    if (isVoiceLanguage(tag)) return tag;
    if (/^gu\b/i.test(tag)) return 'gu-IN';
    if (/^hi\b/i.test(tag)) return 'hi-IN';
    if (/-IN$/i.test(tag)) return 'en-IN';
  }
  return 'en-US';
}

/**
 * Why listening stopped without words: `denied` (the person said no to the microphone or speech
 * recognition), `unavailable` (no recognizer or no microphone here), `language` (this recognizer
 * does not do the chosen language), `network` (the recognizer needed a network it could not reach),
 * `nothingHeard`, `failed` (anything else).
 */
export type VoiceProblem =
  'denied' | 'unavailable' | 'language' | 'network' | 'nothingHeard' | 'failed';

export type VoiceState =
  | { kind: 'idle' }
  /** The permission prompt is up (or being checked). */
  | { kind: 'asking' }
  /** Listening; `text` is what has been heard so far, replaced as the recognizer revises it. */
  | { kind: 'listening'; text: string }
  | { kind: 'failed'; problem: VoiceProblem };

export type PermissionAnswer = 'granted' | 'denied' | 'unavailable';

/** What an engine reports while it listens. `end` comes once, after a final result or an error. */
export interface SpeechListener {
  partial(text: string): void;
  final(text: string): void;
  error(problem: VoiceProblem | 'aborted'): void;
  end(): void;
}

export interface SpeechStart {
  language: VoiceLanguage;
}

/** The platform's recognizer, behind the smallest surface the controller needs. */
export interface SpeechEngine {
  /** Asks for the microphone and speech recognition (a prompt the first time only). */
  requestPermission(): Promise<PermissionAnswer>;
  start(options: SpeechStart, listener: SpeechListener): void;
  /** Finish now with what was heard (the engine sends its final result, then `end`). */
  stop(): void;
  /** Throw away what was heard. */
  abort(): void;
}

export interface VoiceOptions {
  engine: SpeechEngine;
  /** The language listening starts in; `choose` changes it. */
  language?: VoiceLanguage;
  /** The final words, handed to the Ask bar; called once per session with non-empty text. */
  onText: (text: string) => void;
  /** A pause this long after the last words ends listening. */
  silenceMs?: number;
  /** Listening ends this long after starting if no words came at all. */
  firstWordMs?: number;
  /** Listening never runs longer than this. */
  maxMs?: number;
  /** After a stop, how long to wait for the engine's final words before using what was heard. */
  settleMs?: number;
  timers?: {
    set: (fn: () => void, ms: number) => unknown;
    clear: (handle: unknown) => void;
  };
}

const defaultTimers = {
  set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clear: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * One microphone button's state. `start` → `asking` → `listening` (text grows) → back to `idle`
 * with the words handed on, or `failed` with the reason. A pause (`silenceMs`) stops listening the
 * way a tap on Stop does; `cancel` throws the words away.
 */
export class VoiceController {
  readonly state: Store<VoiceState> = createStore<VoiceState>({ kind: 'idle' });
  /** The language the picker shows and the next listening uses. */
  readonly language: Store<VoiceLanguage>;
  private readonly engine: SpeechEngine;
  private readonly onText: (text: string) => void;
  private readonly silenceMs: number;
  private readonly firstWordMs: number;
  private readonly maxMs: number;
  private readonly settleMs: number;
  private readonly timers: NonNullable<VoiceOptions['timers']>;
  /** The live session; callbacks from an older one are ignored. */
  private session: object | null = null;
  private heard = '';
  private finalText = '';
  private silence: unknown = null;
  private limit: unknown = null;

  constructor(options: VoiceOptions) {
    this.engine = options.engine;
    this.language = createStore<VoiceLanguage>(options.language ?? 'en-US');
    this.onText = options.onText;
    this.silenceMs = options.silenceMs ?? 1800;
    this.firstWordMs = options.firstWordMs ?? 6000;
    this.maxMs = options.maxMs ?? 30_000;
    this.settleMs = options.settleMs ?? 1500;
    this.timers = options.timers ?? defaultTimers;
  }

  get busy(): boolean {
    const { kind } = this.state.get();
    return kind === 'asking' || kind === 'listening';
  }

  /** Pick a language; listening that was on starts again in it. */
  choose(language: VoiceLanguage): void {
    this.language.set(language);
    if (!this.busy) return;
    this.cancel();
    void this.start();
  }

  async start(language: VoiceLanguage = this.language.get()): Promise<void> {
    if (this.busy) return;
    this.language.set(language);
    const session = {};
    this.session = session;
    this.heard = '';
    this.finalText = '';
    this.state.set({ kind: 'asking' });
    let answer: PermissionAnswer;
    try {
      answer = await this.engine.requestPermission();
    } catch {
      answer = 'unavailable';
    }
    if (this.session !== session) return;
    if (answer !== 'granted') {
      this.finish(session, { kind: 'failed', problem: answer });
      return;
    }
    this.state.set({ kind: 'listening', text: '' });
    this.arm(session, this.firstWordMs);
    this.limit = this.timers.set(() => this.stop(), this.maxMs);
    try {
      this.engine.start({ language }, this.listener(session));
    } catch {
      this.finish(session, { kind: 'failed', problem: 'unavailable' });
    }
  }

  /** Done talking: what was heard goes on to the Ask bar once the engine has its final words. */
  stop(): void {
    if (!this.session) return;
    if (this.state.get().kind === 'asking') {
      this.cancel();
      return;
    }
    this.clearTimers();
    const session = this.session;
    // An engine that never says `end` after a stop still hands on what it heard.
    this.limit = this.timers.set(() => {
      if (this.session !== session) return;
      this.end(session);
      // The recognizer may still hold the microphone: let it go before anyone listens again.
      this.engine.abort();
    }, this.settleMs);
    this.engine.stop();
  }

  /** Throw away what was heard and go back to idle. */
  cancel(): void {
    const session = this.session;
    if (!session) return;
    this.finish(session, { kind: 'idle' });
    this.engine.abort();
  }

  /** Clear a failure line once it has been read. */
  dismiss(): void {
    if (this.state.get().kind === 'failed') this.state.set({ kind: 'idle' });
  }

  private listener(session: object): SpeechListener {
    return {
      partial: (text) => {
        if (this.session !== session) return;
        this.heard = text;
        this.state.set({ kind: 'listening', text });
        if (text.trim()) this.arm(session, this.silenceMs);
      },
      final: (text) => {
        if (this.session !== session) return;
        this.finalText = text;
        this.heard = text;
        this.state.set({ kind: 'listening', text });
      },
      error: (problem) => {
        if (this.session !== session) return;
        // Words already heard still count: a recognizer that says "no speech" after a pause, or is
        // cut off by a call, has given what it had.
        if (problem === 'aborted' || (problem === 'nothingHeard' && this.words())) {
          this.end(session);
          return;
        }
        this.finish(session, { kind: 'failed', problem });
      },
      end: () => {
        if (this.session !== session) return;
        this.end(session);
      },
    };
  }

  private words(): string {
    return (this.finalText || this.heard).trim();
  }

  private end(session: object): void {
    if (this.session !== session) return;
    const text = this.words();
    if (!text) {
      this.finish(session, { kind: 'failed', problem: 'nothingHeard' });
      return;
    }
    this.finish(session, { kind: 'idle' });
    this.onText(text);
  }

  private finish(session: object, next: VoiceState): void {
    if (this.session !== session) return;
    this.session = null;
    this.clearTimers();
    this.state.set(next);
  }

  private arm(session: object, ms: number): void {
    if (this.silence !== null) this.timers.clear(this.silence);
    this.silence = this.timers.set(() => {
      if (this.session === session) this.stop();
    }, ms);
  }

  private clearTimers(): void {
    if (this.silence !== null) this.timers.clear(this.silence);
    if (this.limit !== null) this.timers.clear(this.limit);
    this.silence = null;
    this.limit = null;
  }
}

/** The engine's error codes (Web Speech and expo-speech-recognition share them) in our words. */
export function voiceProblemOf(code: string): VoiceProblem | 'aborted' {
  switch (code) {
    case 'aborted':
      return 'aborted';
    case 'not-allowed':
      return 'denied';
    case 'service-not-allowed':
    case 'audio-capture':
      return 'unavailable';
    case 'no-speech':
    case 'speech-timeout':
      return 'nothingHeard';
    case 'language-not-supported':
      return 'language';
    case 'network':
      return 'network';
    default:
      return 'failed';
  }
}
