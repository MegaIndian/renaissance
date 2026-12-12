import {
  SPEED_MAX,
  SPEED_MIN,
  SPEED_PRESETS,
  SPEED_STEP,
  clampSpeed,
  formatSpeed,
  speedControlShown,
  stepSpeed,
} from '@renaissance/core';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useMode, useSettings } from '../lib/mode';
import { getPlayer } from '../lib/player';
import { usePlayer } from '../lib/usePlayer';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { focusRing } from './focus';

/**
 * Playback speed (F29): a slider from 0.5× to 2× (arrow keys move 0.05), the presets, and on music
 * a switch that keeps the speed for every song. A talk speed is always remembered for the next
 * podcast or audiobook (core `rememberSpeed`); a music speed lasts for this song unless kept.
 */
export function SpeedDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const { rate, contentKind } = usePlayer();
  const settings = useSettings();
  const player = getPlayer();
  const talk = contentKind === 'talk';
  const pinned = settings.musicSpeed !== null;
  const set = (speed: number): void => player.setRate(speed);
  // The keys are handled here, not left to the browser, so every arrow is exactly one 0.05 step.
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    const keys: Record<string, number> = {
      ArrowRight: stepSpeed(rate, 1),
      ArrowUp: stepSpeed(rate, 1),
      ArrowLeft: stepSpeed(rate, -1),
      ArrowDown: stepSpeed(rate, -1),
      PageUp: clampSpeed(rate + 0.25),
      PageDown: clampSpeed(rate - 0.25),
      Home: SPEED_MIN,
      End: SPEED_MAX,
    };
    const next = keys[event.key];
    if (next === undefined) return;
    event.preventDefault();
    set(next);
  };
  return (
    <Dialog
      title={t('speed.title')}
      description={talk ? t('speed.talkNote') : t('speed.musicNote')}
      onClose={onClose}
    >
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-2 text-body">
          <span className="flex items-center justify-between">
            <span>{t('speed.slider')}</span>
            <span aria-hidden className="font-medium tabular-nums">
              {formatSpeed(rate)}
            </span>
          </span>
          <input
            type="range"
            min={SPEED_MIN}
            max={SPEED_MAX}
            step={SPEED_STEP}
            value={rate}
            aria-valuetext={formatSpeed(rate)}
            onKeyDown={onKeyDown}
            onChange={(event) => set(clampSpeed(Number(event.target.value)))}
            className={`w-full accent-primary ${focusRing}`}
          />
        </label>
        <div role="group" aria-label={t('speed.presets')} className="flex flex-wrap gap-2">
          {SPEED_PRESETS.map((preset) => {
            const on = clampSpeed(rate) === preset;
            return (
              <button
                key={preset}
                type="button"
                aria-pressed={on}
                onClick={() => set(preset)}
                className={`min-h-6 min-w-12 rounded-pill border px-3 py-1 text-body tabular-nums ${
                  on
                    ? 'border-primary text-primary'
                    : 'border-border text-foreground hover:bg-muted'
                } ${focusRing}`}
              >
                {formatSpeed(preset)}
              </button>
            );
          })}
        </div>
        {talk ? null : (
          <label className="flex min-h-6 items-center gap-2 text-body">
            <input
              type="checkbox"
              checked={pinned}
              onChange={(event) => player.setRate(rate, event.target.checked)}
              className={`size-4 accent-primary ${focusRing}`}
            />
            <span>{t('speed.pinMusic')}</span>
          </label>
        )}
      </div>
    </Dialog>
  );
}

/**
 * The player bar's speed button, loaded with the `nowPlaying` strings on its own chunk so the shell
 * pays for neither. Shown in advanced mode, and in simple mode on talk (or off 1×).
 */
export function SpeedButton() {
  const { t } = useTranslation();
  const mode = useMode();
  const { rate, contentKind } = usePlayer();
  const [open, setOpen] = useState(false);
  // An open dialog stays: in simple mode on music the button hides at 1×, mid-adjustment.
  if (!open && !speedControlShown(mode, contentKind, rate)) return null;
  const changed = clampSpeed(rate) !== 1;
  return (
    <>
      <button
        type="button"
        aria-label={t('speed.button', { speed: formatSpeed(rate) })}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className={`flex h-8 min-h-6 min-w-6 items-center gap-1 rounded-pill px-2 text-caption tabular-nums ${
          changed ? 'text-primary' : 'text-muted-foreground hover:text-foreground'
        } ${focusRing}`}
      >
        <Icon name="speed" className="size-4" />
        {changed ? <span>{formatSpeed(rate)}</span> : null}
      </button>
      {open ? <SpeedDialog onClose={() => setOpen(false)} /> : null}
    </>
  );
}
