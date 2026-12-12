import type { CrashReporting as CrashReportingAnswer } from '@renaissance/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { crashConsent, setCrashConsent } from '../lib/crash-consent';
import type { CrashConsent } from '../lib/crash-consent';
import { hubStore } from '../lib/hub';
import { toast } from '../lib/toast';
import { useStoreValue } from '../lib/useStore';
import { Button } from './Button';
import { focusRing } from './focus';

/**
 * Settings, Crash reports (F71): asked once, off until the person says yes, per device. Says in
 * plain words what a report holds and where it goes: the error service the hub is set up with, or
 * the hub's own error log alone when it has none.
 */
export function CrashReporting() {
  const { t } = useTranslation();
  const hub = useStoreValue(hubStore);
  const [consent, setConsent] = useState<CrashConsent | null>(() => crashConsent());
  const [playing, setPlaying] = useState(false);
  const [where, setWhere] = useState<CrashReportingAnswer | null>(null);

  useEffect(() => {
    let live = true;
    if (!hub.client) return;
    hub.client
      .crashReporting()
      .then((answer) => live && setWhere(answer))
      .catch(() => live && setWhere({ forwarding: false }));
    return () => {
      live = false;
    };
  }, [hub.client]);

  const choose = (next: CrashConsent): void => {
    setCrashConsent(next);
    setConsent(next);
    toast(t(next === 'off' ? 'settings.crashSavedOff' : 'settings.crashSavedOn'), {
      undo: () => {
        setCrashConsent(consent);
        setConsent(consent);
      },
    });
  };

  const whereText =
    where?.forwarding && where.host
      ? t('settings.crashWhere', { host: where.host })
      : t('settings.crashHubOnly');
  const on = consent === 'errors' || consent === 'playing';

  return (
    <div className="flex flex-col gap-3">
      {consent === null ? (
        <>
          <p className="text-body">{t('settings.crashAsk')}</p>
          <p className="text-caption text-muted-foreground">{t('settings.crashWhat')}</p>
          <p className="text-caption text-muted-foreground">{whereText}</p>
          <PlayingBox checked={playing} onChange={setPlaying} />
          <div className="flex flex-wrap gap-2">
            <Button tone="secondary" onClick={() => choose(playing ? 'playing' : 'errors')}>
              {t('settings.crashYes')}
            </Button>
            <Button tone="ghost" onClick={() => choose('off')}>
              {t('settings.crashNo')}
            </Button>
          </div>
        </>
      ) : (
        <>
          <label className="flex items-start gap-3 text-body" htmlFor="crash-reports">
            <span className="grid size-6 shrink-0 place-items-center">
              <input
                id="crash-reports"
                type="checkbox"
                checked={on}
                onChange={(e) => choose(e.target.checked ? 'errors' : 'off')}
                className={`size-4 accent-primary ${focusRing}`}
              />
            </span>
            <span className="flex flex-col">
              <span className="font-medium">{t('settings.crashOn')}</span>
              <span className="text-caption text-muted-foreground">{t('settings.crashWhat')}</span>
            </span>
          </label>
          {on ? (
            <PlayingBox
              checked={consent === 'playing'}
              onChange={(v) => choose(v ? 'playing' : 'errors')}
            />
          ) : null}
          <p className="text-caption text-muted-foreground">{whereText}</p>
        </>
      )}
    </div>
  );
}

function PlayingBox({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <label className="flex items-start gap-3 text-body" htmlFor="crash-playing">
      <span className="grid size-6 shrink-0 place-items-center">
        <input
          id="crash-playing"
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          className={`size-4 accent-primary ${focusRing}`}
        />
      </span>
      <span className="flex flex-col">
        <span className="font-medium">{t('settings.crashPlaying')}</span>
        <span className="text-caption text-muted-foreground">{t('settings.crashPlayingHelp')}</span>
      </span>
    </label>
  );
}
