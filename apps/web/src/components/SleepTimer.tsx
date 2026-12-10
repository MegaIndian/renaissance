import { formatCountdown, parseSleepMinutes, SLEEP_PRESETS } from '@renaissance/core';
import type { SleepMode } from '@renaissance/core';
import { moonPath } from '@renaissance/design';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useMode } from '../lib/mode';
import { cancelSleepTimer, setSleepTimer, useSleepTimer } from '../lib/sleep';
import { Dialog } from './Dialog';
import { focusRing } from './focus';

/**
 * The sleep timer (F28) where it is offered: the now-playing screen and the queue. Simple mode is one
 * big "Stop in 30 minutes" button and, once set, the countdown with Cancel. Advanced opens the
 * panel with the presets, the end of this song or album, and a custom number of minutes.
 */
export function SleepTimerControl({ place }: { place: 'nowPlaying' | 'queue' }) {
  const { t } = useTranslation();
  const mode = useMode();
  const state = useSleepTimer();
  const [open, setOpen] = useState(false);
  const countdown = state.mode
    ? t('sleep.stopsIn', { time: formatCountdown(state.remainingMs) })
    : '';

  let control: React.ReactNode;
  if (mode === 'simple') {
    control = state.mode ? (
      <Countdown text={countdown} wide={place === 'nowPlaying'} />
    ) : (
      <Button
        tone="secondary"
        className={place === 'nowPlaying' ? 'w-full' : ''}
        onClick={() => setSleepTimer({ kind: 'minutes', minutes: 30 })}
      >
        <Moon className="size-5" />
        <span>{t('sleep.stopIn30')}</span>
      </Button>
    );
  } else if (place === 'nowPlaying') {
    control = (
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={state.mode ? `${t('sleep.title')}: ${countdown}` : undefined}
        className={`flex min-h-6 min-w-6 flex-col items-center gap-1 rounded-sm px-2 py-1 text-caption ${
          state.mode ? 'text-primary' : 'text-foreground'
        } ${focusRing}`}
      >
        <Moon className="size-5" />
        <span className="tabular-nums">
          {state.mode ? formatCountdown(state.remainingMs) : t('sleep.title')}
        </span>
      </button>
    );
  } else {
    control = (
      <Button tone="ghost" className="text-caption" onClick={() => setOpen(true)}>
        <Moon className="size-4" />
        <span className="tabular-nums">{state.mode ? countdown : t('sleep.title')}</span>
      </Button>
    );
  }
  return (
    <>
      {control}
      {open ? <SleepTimerPanel onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/**
 * `Button`'s classes for the three tones used here. Importing `Button` from this chunk makes the
 * bundler move it out of the shell's entry chunk into a chunk of its own, 0.25 kB more on the first
 * load, which the 218 kB budget does not have; keep these in step with `Button.tsx`.
 */
const tones = {
  primary: 'bg-primary text-primary-foreground hover:opacity-90',
  secondary: 'border border-border bg-secondary text-secondary-foreground hover:bg-muted',
  ghost: 'text-muted-foreground hover:text-foreground',
} as const;

function Button({
  tone = 'secondary',
  className = '',
  ...props
}: React.ComponentProps<'button'> & { tone?: keyof typeof tones }) {
  const look = props.disabled ? 'cursor-not-allowed bg-muted text-muted-foreground' : tones[tone];
  return (
    <button
      type="button"
      {...props}
      className={`inline-flex min-h-6 items-center justify-center gap-2 rounded-sm px-3 py-2 text-body font-medium ${focusRing} ${look} ${className}`}
    />
  );
}

/** The moon glyph, drawn as `Icon` draws the shell's glyphs. */
function Moon({ className }: { className: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 ${className}`}
    >
      <path d={moonPath} />
    </svg>
  );
}

/** The running countdown on a flat card, with Cancel. */
function Countdown({ text, wide = true }: { text: string; wide?: boolean }) {
  const { t } = useTranslation();
  return (
    <div
      className={`flex ${wide ? 'w-full' : ''} items-center gap-2 rounded-md border border-border bg-card pl-3`}
    >
      <Moon className="size-5 text-muted-foreground" />
      <span role="timer" className="min-w-0 flex-1 truncate text-body tabular-nums">
        {text}
      </span>
      <Button tone="ghost" onClick={cancelSleepTimer}>
        {t('sleep.cancel')}
      </Button>
    </div>
  );
}

export function SleepTimerPanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const state = useSleepTimer();
  const [custom, setCustom] = useState('');
  const minutes = parseSleepMinutes(custom);
  const choose = (mode: SleepMode): void => {
    setSleepTimer(mode);
    onClose();
  };
  const presets: Array<{ key: string; label: string; mode: SleepMode }> = [
    ...SLEEP_PRESETS.map((count) => ({
      key: String(count),
      label: t('sleep.minutes', { count }),
      mode: { kind: 'minutes', minutes: count } as const,
    })),
    { key: 'song', label: t('sleep.endOfSong'), mode: { kind: 'song' } },
    { key: 'album', label: t('sleep.endOfAlbum'), mode: { kind: 'album' } },
  ];
  return (
    <Dialog title={t('sleep.title')} onClose={onClose}>
      {state.mode ? (
        <Countdown text={t('sleep.stopsIn', { time: formatCountdown(state.remainingMs) })} />
      ) : null}
      <div className="grid grid-cols-2 gap-2">
        {presets.map((preset) => (
          <Button key={preset.key} tone="secondary" onClick={() => choose(preset.mode)}>
            {preset.label}
          </Button>
        ))}
      </div>
      <form
        className="flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (minutes !== null) choose({ kind: 'minutes', minutes });
        }}
      >
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-caption text-muted-foreground">
          {t('sleep.custom')}
          <input
            type="text"
            inputMode="numeric"
            value={custom}
            onChange={(event) => setCustom(event.target.value)}
            className={`min-h-6 rounded-sm border border-border bg-background px-3 py-2 text-body text-foreground ${focusRing}`}
          />
        </label>
        <Button type="submit" tone="primary" disabled={minutes === null}>
          {t('sleep.start')}
        </Button>
      </form>
    </Dialog>
  );
}
