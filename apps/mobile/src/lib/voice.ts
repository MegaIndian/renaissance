/**
 * Voice on the phone (F75, ADR 0039): Apple's `SFSpeechRecognizer` (Android's recognizer on
 * Android) through expo-speech-recognition, as core's `SpeechEngine`. Recognition stays on the
 * phone where the language has an on-device model; where it has none (Gujarati on most iPhones),
 * Apple's recognizer is used instead. The microphone is used only while the mic button is on.
 */
import { VoiceController, defaultVoiceLanguage, voiceProblemOf } from '@renaissance/core/voice';
import type { SpeechEngine, SpeechListener, SpeechStart } from '@renaissance/core/voice';
import { getLocales } from 'expo-localization';
import { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';
import { Platform } from 'react-native';

import { i18n } from './i18n';
import { getItem, setItem } from './kv';
import { getPlayer } from './player';

const LANGUAGE_KEY = 'renaissance.voiceLanguage';
/** How long a new start waits for the aborted session's end. */
const ABORT_SETTLE_MS = 1000;

type Module = Pick<
  typeof ExpoSpeechRecognitionModule,
  | 'isRecognitionAvailable'
  | 'requestPermissionsAsync'
  | 'addListener'
  | 'start'
  | 'stop'
  | 'abort'
  | 'setCategoryIOS'
>;

interface Listening {
  language: string;
  listener: SpeechListener;
  onDevice: boolean;
  /** The on-device try was refused for this language; Apple's recognizer goes next. */
  retrying: boolean;
}

/**
 * The native recognizer's events carry no session, so the engine keeps one session at a time:
 * events go to `active` only, and a start while an aborted session is still ending waits for that
 * session's `end`.
 */
export function expoSpeechEngine(module: Module = ExpoSpeechRecognitionModule): SpeechEngine {
  let subscribed = false;
  /** A native session is running (started and not yet ended). */
  let running = false;
  let active: Listening | null = null;
  let waiting: Listening | null = null;

  const launch = (session: Listening): void => {
    active = session;
    running = true;
    module.start({
      lang: session.language,
      interimResults: true,
      continuous: false,
      requiresOnDeviceRecognition: session.onDevice,
      addsPunctuation: false,
      iosTaskHint: 'search',
    });
  };

  const subscribe = (): void => {
    if (subscribed) return;
    subscribed = true;
    module.addListener('result', (event) => {
      const text = event.results[0]?.transcript.trim() ?? '';
      if (event.isFinal) active?.listener.final(text);
      else active?.listener.partial(text);
    });
    module.addListener('error', (event) => {
      if (!active) return;
      // A language with no on-device model is refused before any audio is taken.
      if (active.onDevice && event.error === 'not-allowed') {
        active.onDevice = false;
        active.retrying = true;
        return;
      }
      active.listener.error(voiceProblemOf(event.error));
    });
    module.addListener('end', () => {
      running = false;
      const ended = active;
      if (ended?.retrying) {
        ended.retrying = false;
        launch(ended);
        return;
      }
      active = null;
      // The recognizer leaves the session in playAndRecord; music goes back to plain playback.
      if (Platform.OS === 'ios') {
        try {
          module.setCategoryIOS({ category: 'playback', categoryOptions: [], mode: 'default' });
        } catch {
          /* the player sets its own category on the next play */
        }
      }
      ended?.listener.end();
      const next = waiting;
      waiting = null;
      if (next) launch(next);
    });
  };

  return {
    async requestPermission() {
      if (!module.isRecognitionAvailable()) return 'unavailable';
      const answer = await module.requestPermissionsAsync();
      return answer.granted ? 'granted' : 'denied';
    },
    start({ language }: SpeechStart, listener: SpeechListener) {
      subscribe();
      // On-device first on iOS; Apple's recognizer once if the language has no on-device model.
      const session: Listening = {
        language,
        listener,
        onDevice: Platform.OS === 'ios',
        retrying: false,
      };
      if (running) {
        active = null;
        waiting = session;
        // An aborted session that never reports its end does not hold the next one back.
        setTimeout(() => {
          if (waiting !== session) return;
          waiting = null;
          launch(session);
        }, ABORT_SETTLE_MS);
        return;
      }
      launch(session);
    },
    stop() {
      if (active) active.retrying = false;
      module.stop();
    },
    abort() {
      active = null;
      waiting = null;
      module.abort();
    },
  };
}

let shared: SpeechEngine | null = null;
/** One engine for the app: the native recognizer is one, whichever screen's Ask bar listens. */
export function sharedSpeechEngine(): SpeechEngine {
  shared ??= expoSpeechEngine();
  return shared;
}

export function resetSpeechEngineForTests(): void {
  shared = null;
}

/**
 * The Ask bar's voice: the language choice is remembered, and music pauses while listening so the
 * recognizer hears the person, not the song.
 */
export function createVoice(
  onText: (text: string) => void,
  engine: SpeechEngine = sharedSpeechEngine(),
): VoiceController {
  let paused = false;
  const resume = (): void => {
    if (!paused) return;
    paused = false;
    const player = getPlayer();
    if (player.snapshot.status === 'paused') void player.play();
  };
  const quiet: SpeechEngine = {
    requestPermission: () => engine.requestPermission(),
    start(options, listener) {
      const player = getPlayer();
      if (player.snapshot.status === 'playing') {
        player.pause();
        paused = true;
      }
      // The music comes back when listening ends, before an answer may start something else.
      engine.start(options, {
        partial: (text) => listener.partial(text),
        final: (text) => listener.final(text),
        error: (problem) => {
          resume();
          listener.error(problem);
        },
        end: () => {
          resume();
          listener.end();
        },
      });
    },
    stop: () => engine.stop(),
    abort() {
      engine.abort();
      resume();
    },
  };
  const voice = new VoiceController({
    engine: quiet,
    onText,
    language: defaultVoiceLanguage(
      getItem(LANGUAGE_KEY),
      i18n.language,
      getLocales().map((x) => x.languageTag ?? x.languageCode ?? ''),
    ),
  });
  voice.language.subscribe((language) => setItem(LANGUAGE_KEY, language));
  return voice;
}
