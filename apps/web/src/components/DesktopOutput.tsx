import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import type { DesktopAudioDevice, DesktopAudioSettings } from '../lib/desktop-bridge';
import { desktopBridge } from '../lib/desktop-bridge';
import {
  applyOutputSettings,
  formatParts,
  outputStatus,
  subscribeOutputStatus,
} from '../lib/desktop-output';
import { SegmentedControl } from './SegmentedControl';
import { focusRing } from './focus';

/**
 * Settings > Playback > Output, in the desktop app only (ADR 0035): normal or bit-perfect, the
 * device, and while a song plays the format it went out at, or why it went to normal output.
 * Its own chunk with the `desktop` strings; Settings renders it only when the shell has the engine.
 */
export function DesktopOutput() {
  const { t } = useTranslation();
  const audio = desktopBridge()?.audio;
  const [supported, setSupported] = useState(false);
  const [settings, setSettings] = useState<DesktopAudioSettings | null>(null);
  const [devices, setDevices] = useState<DesktopAudioDevice[]>([]);
  const [failed, setFailed] = useState(false);
  const status = useSyncExternalStore(subscribeOutputStatus, outputStatus, outputStatus);

  useEffect(() => {
    if (!audio) return;
    let live = true;
    // Read again on focus: a DAC plugged in while Settings stayed open shows up.
    const read = (): void => {
      audio.settings().then(
        (options) => {
          if (!live) return;
          setSupported(options.supported);
          setSettings(options.settings);
          setDevices(options.devices);
        },
        () => undefined,
      );
    };
    read();
    window.addEventListener('focus', read);
    return () => {
      live = false;
      window.removeEventListener('focus', read);
    };
  }, [audio]);

  if (!audio || !supported || !settings) return null;

  const change = (next: DesktopAudioSettings): void => {
    const before = settings;
    setSettings(next);
    setFailed(false);
    applyOutputSettings(audio, next).then(setSettings, () => {
      setSettings(before);
      setFailed(true);
    });
  };

  const bitPerfect = settings.mode === 'bitPerfect';
  const systemName = devices.find((d) => d.default)?.name;
  let line: string;
  if (status.fallback) {
    line = t('desktop.output.fallback', {
      reason: t(`desktop.output.reasons.${status.fallback}`, {
        defaultValue: t('desktop.output.reasons.device-refused'),
      }),
    });
  } else if (status.format) {
    const { bits, khz } = formatParts(status.format);
    line = t('desktop.output.playing', {
      format:
        bits === null
          ? t('desktop.output.rate', { khz })
          : t('desktop.output.bitsRate', { bits, khz }),
    });
  } else {
    line = t('desktop.output.on');
  }

  return (
    <div className="flex flex-col gap-2">
      <span id="output-label" className="text-label font-medium">
        {t('desktop.output.title')}
      </span>
      <SegmentedControl
        label={t('desktop.output.title')}
        labelledBy="output-label"
        value={settings.mode}
        options={[
          { value: 'normal', label: t('desktop.output.normal') },
          { value: 'bitPerfect', label: t('desktop.output.bitPerfect') },
        ]}
        onChange={(mode: DesktopAudioSettings['mode']) => change({ ...settings, mode })}
      />
      <p className="text-caption text-muted-foreground">{t('desktop.output.help')}</p>
      {bitPerfect ? (
        <>
          <p className="text-caption text-muted-foreground">{t('desktop.output.note')}</p>
          <label className="flex flex-col gap-1 text-label font-medium" htmlFor="output-device">
            {t('desktop.output.device')}
            <select
              id="output-device"
              value={settings.device ?? ''}
              onChange={(e) => change({ ...settings, device: e.target.value || null })}
              className={`min-h-6 min-w-0 max-w-full rounded-sm border border-input-border bg-background px-2 py-1.5 text-body font-normal text-foreground ${focusRing}`}
            >
              <option value="">
                {systemName
                  ? `${t('desktop.output.systemDevice')} (${systemName})`
                  : t('desktop.output.systemDevice')}
              </option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <p className="text-caption text-foreground" aria-live="polite">
            {line}
          </p>
        </>
      ) : null}
      {failed ? (
        <p role="alert" className="text-caption text-danger">
          {t('desktop.output.changeFailed')}
        </p>
      ) : null}
    </div>
  );
}
