/**
 * The Ask bar's microphone on the web (F75, ADR 0039), loaded only in a browser with speech
 * recognition (Chrome, Safari). The words show in the box as they are heard; a pause or Stop hands
 * them to the Ask bar, which asks the hub exactly as if they were typed.
 */
import { VoiceController, defaultVoiceLanguage, voiceLanguages } from '@renaissance/core/voice';
import type { SpeechEngine, VoiceLanguage } from '@renaissance/core/voice';
import { useEffect, useId } from 'react';
import { useTranslation } from 'react-i18next';

import { webSpeechEngine } from '../lib/speech';
import { useStoreValue } from '../lib/useStore';
import { Button } from './Button';
import { Icon } from './Icon';
import { focusRing } from './focus';

const LANGUAGE_KEY = 'renaissance.voiceLanguage';

function storedLanguage(): string | null {
  try {
    return localStorage.getItem(LANGUAGE_KEY);
  } catch {
    return null;
  }
}

export type Voice = VoiceController;

/** One voice per Ask bar; `onText` gets the final words. The language choice is remembered. */
export function createVoice(
  onText: (text: string) => void,
  appLanguage: string,
  engine: SpeechEngine = webSpeechEngine(),
): Voice {
  const voice = new VoiceController({
    engine,
    onText,
    language: defaultVoiceLanguage(storedLanguage(), appLanguage, navigator.languages),
  });
  voice.language.subscribe((language) => {
    try {
      localStorage.setItem(LANGUAGE_KEY, language);
    } catch {
      /* storage off: the choice lasts this visit */
    }
  });
  return voice;
}

/** The mic in the box: listen, or stop listening. `onHeard` shows the words so far in the box. */
export function MicButton({ voice, onHeard }: { voice: Voice; onHeard: (text: string) => void }) {
  const { t } = useTranslation();
  const state = useStoreValue(voice.state);
  const heard = state.kind === 'listening' ? state.text : null;
  useEffect(() => {
    if (heard) onHeard(heard);
  }, [heard, onHeard]);
  const on = state.kind === 'listening' || state.kind === 'asking';
  return (
    <button
      type="button"
      aria-label={on ? t('answer.voice.stop') : t('answer.voice.speak')}
      aria-pressed={on}
      onClick={(event) => {
        event.stopPropagation();
        if (on) voice.stop();
        else void voice.start();
      }}
      className={`grid size-7 shrink-0 place-items-center rounded-pill ${on ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'} ${focusRing}`}
    >
      <Icon name="mic" className="size-4" />
    </button>
  );
}

/** The line under the box while the mic is on, or why it stopped; with the language picker. */
export function VoiceStatus({ voice }: { voice: Voice }) {
  const { t } = useTranslation();
  const state = useStoreValue(voice.state);
  const language = useStoreValue(voice.language);
  const pickerId = useId();
  if (state.kind === 'idle') return null;
  const name = t(`answer.voice.languages.${language}`);
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-caption text-muted-foreground"
    >
      <span className="min-w-0 flex-1">
        {state.kind === 'asking'
          ? t('answer.voice.asking')
          : state.kind === 'listening'
            ? t('answer.voice.listening', { language: name })
            : t(`answer.voice.problem.${state.problem}`, { language: name })}
      </span>
      <label className="sr-only" htmlFor={pickerId}>
        {t('answer.voice.language')}
      </label>
      <select
        id={pickerId}
        value={language}
        onChange={(e) => voice.choose(e.target.value as VoiceLanguage)}
        className={`rounded-sm border border-border bg-card px-2 py-1 text-caption text-foreground ${focusRing}`}
      >
        {voiceLanguages.map((code) => (
          <option key={code} value={code} lang={code}>
            {t(`answer.voice.languages.${code}`)}
          </option>
        ))}
      </select>
      {state.kind === 'failed' ? (
        <Button onClick={() => voice.dismiss()}>{t('answer.voice.dismiss')}</Button>
      ) : (
        <Button onClick={() => voice.cancel()}>{t('answer.voice.cancel')}</Button>
      )}
    </div>
  );
}
