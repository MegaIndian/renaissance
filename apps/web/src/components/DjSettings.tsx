import type { Settings } from '@renaissance/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ensureCatalog } from '../lib/i18n';
import { canDuckPlayback } from '../lib/player';
import { updateSettings } from '../lib/settings';
import { speakerSource } from '../lib/speech';
import type { VoiceChoice } from '../lib/speech';
import { Button } from './Button';
import { SegmentedControl } from './SegmentedControl';
import { focusRing } from './focus';

/**
 * The talking DJ's settings (F85): on or off (off by default), how often it speaks, and the voice,
 * from the voices this device has for the app's language. A sample says one line with that voice.
 */
export function DjSettings({ dj }: { dj: Settings['dj'] }) {
  const { t, i18n } = useTranslation();
  const language = i18n.language === 'gu' ? 'gu' : 'en';
  const speaker = speakerSource.get();
  const [voices, setVoices] = useState<VoiceChoice[]>(() => speaker.voices(language));
  useEffect(() => {
    const read = (): void => setVoices(speaker.voices(language));
    read();
    return speaker.onVoicesChanged(read);
  }, [speaker, language]);
  const patch = (next: Partial<Settings['dj']>): void => updateSettings({ dj: { ...dj, ...next } });
  // A device without a voice for Gujarati speaks the English intro; its English voices are offered.
  const offered = voices.length ? voices : speaker.voices('en');
  const canSpeak = speaker.available() && offered.length > 0;
  const canDuck = canDuckPlayback();

  return (
    <>
      <label className="flex items-start gap-3 text-body" htmlFor="dj-on">
        <span className="grid size-6 shrink-0 place-items-center">
          <input
            id="dj-on"
            type="checkbox"
            checked={dj.enabled}
            onChange={(e) => patch({ enabled: e.target.checked })}
            className={`size-4 accent-primary ${focusRing}`}
          />
        </span>
        <span className="flex flex-col">
          <span className="font-medium">{t('settings.djOn')}</span>
          <span className="text-caption text-muted-foreground">{t('settings.djHelp')}</span>
        </span>
      </label>
      {!canSpeak ? (
        <p className="text-caption text-muted-foreground">{t('settings.djNoVoices')}</p>
      ) : !canDuck ? (
        <p className="text-caption text-muted-foreground">{t('settings.djNoDuck')}</p>
      ) : null}
      {dj.enabled ? (
        <>
          <div className="flex flex-col gap-1">
            <span id="dj-every-label" className="text-label font-medium">
              {t('settings.djEvery')}
            </span>
            <SegmentedControl
              label={t('settings.djEvery')}
              labelledBy="dj-every-label"
              value={dj.every}
              options={[
                { value: 'every', label: t('settings.djEverySong') },
                { value: 'few', label: t('settings.djEveryFew') },
                { value: 'start', label: t('settings.djEveryStart') },
              ]}
              onChange={(every: Settings['dj']['every']) => patch({ every })}
            />
          </div>
          {canSpeak ? (
            <label className="flex flex-col gap-1 text-label font-medium" htmlFor="dj-voice">
              {t('settings.djVoice')}
              <select
                id="dj-voice"
                value={dj.voice ?? ''}
                onChange={(e) => {
                  const { voice: _old, ...rest } = dj;
                  void _old;
                  updateSettings({
                    dj: e.target.value ? { ...rest, voice: e.target.value } : rest,
                  });
                }}
                className={`min-h-6 min-w-0 max-w-full rounded-sm border border-input-border bg-background px-2 py-1.5 text-body font-normal text-foreground ${focusRing}`}
              >
                <option value="">{t('settings.djVoiceAuto')}</option>
                {offered.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} ({v.lang})
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {canSpeak ? (
            <div className="flex flex-wrap gap-2">
              <Button
                tone="secondary"
                onClick={() => {
                  // No voice for the app's language: the DJ speaks English here, and so does the sample.
                  if (voices.length) {
                    void speaker.speak(t('settings.djSample'), { language, voice: dj.voice });
                    return;
                  }
                  void ensureCatalog('en', 'settings').then(() =>
                    speaker.speak(i18n.getFixedT('en')('settings.djSample'), {
                      language: 'en',
                      voice: dj.voice,
                    }),
                  );
                }}
              >
                {t('settings.djTry')}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
    </>
  );
}
