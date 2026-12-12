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

type Module = Pick<
  typeof ExpoSpeechRecognitionModule,
  'isRecognitionAvailable' | 'requestPermissionsAsync' | 'addListener' | 'start' | 'stop' | 'abort'
>;

export function expoSpeechEngine(module: Module = ExpoSpeechRecognitionModule): SpeechEngine {
  let subscriptions: { remove(): void }[] = [];
  const clear = (): void => {
    for (const s of subscriptions) s.remove();
    subscriptions = [];
  };
  const begin = (language: string, onDevice: boolean): void =>
    module.start({
      lang: language,
      interimResults: true,
      continuous: false,
      requiresOnDeviceRecognition: onDevice,
      addsPunctuation: false,
      iosTaskHint: 'search',
    });

  return {
    async requestPermission() {
      if (!module.isRecognitionAvailable()) return 'unavailable';
      const answer = await module.requestPermissionsAsync();
      return answer.granted ? 'granted' : 'denied';
    },
    start({ language }: SpeechStart, listener: SpeechListener) {
      clear();
      // On-device first on iOS; a language without an on-device model answers `not-allowed`
      // before any audio is taken, and then Apple's recognizer is asked once instead.
      let onDevice = Platform.OS === 'ios';
      let retrying = false;
      subscriptions = [
        module.addListener('result', (event) => {
          const text = event.results[0]?.transcript.trim() ?? '';
          if (event.isFinal) listener.final(text);
          else listener.partial(text);
        }),
        module.addListener('error', (event) => {
          if (onDevice && event.error === 'not-allowed') {
            onDevice = false;
            retrying = true;
            return;
          }
          listener.error(voiceProblemOf(event.error));
        }),
        module.addListener('end', () => {
          if (retrying) {
            retrying = false;
            begin(language, false);
            return;
          }
          clear();
          listener.end();
        }),
      ];
      begin(language, onDevice);
    },
    stop() {
      module.stop();
    },
    abort() {
      module.abort();
    },
  };
}

/**
 * The Ask bar's voice: the language choice is remembered, and music pauses while listening so the
 * recognizer hears the person, not the song.
 */
export function createVoice(
  onText: (text: string) => void,
  engine: SpeechEngine = expoSpeechEngine(),
): VoiceController {
  const quiet: SpeechEngine = {
    ...engine,
    start(options, listener) {
      const player = getPlayer();
      if (player.snapshot.status === 'playing') player.pause();
      engine.start(options, listener);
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
