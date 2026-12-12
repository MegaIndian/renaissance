import { formatDuration } from '@renaissance/core';
import type { RepeatMode } from '@renaissance/core';
import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { getPlayer, hardwareVolume } from '../lib/player';
import { useMode, useSettings } from '../lib/mode';
import { usePlayer } from '../lib/usePlayer';
import { Icon } from './Icon';
import { focusRing } from './focus';

const iconButton = `grid min-h-6 min-w-6 shrink-0 place-items-center rounded-pill ${focusRing}`;

/**
 * Previous, play or pause, next, with shuffle and repeat around them when asked (F23, F24). The bar
 * keeps the five on one row at every width it shows them; the now-playing screen on a phone may
 * `wrap` them, so a 25 px root at 390 px still fits.
 */
export function TransportControls({
  size = 'md',
  withModes = false,
  wrap = false,
}: {
  size?: 'sm' | 'md' | 'lg';
  withModes?: boolean;
  wrap?: boolean;
}) {
  const { t } = useTranslation();
  const { status, queue } = usePlayer();
  const settings = useSettings();
  const player = getPlayer();
  const hasTrack = queue.index >= 0;
  const playing = status === 'playing' || status === 'loading';
  const play = { sm: 'size-8', md: 'size-10', lg: 'size-14' }[size];
  const glyph = { sm: 'size-4', md: 'size-5', lg: 'size-7' }[size];
  const skip = { sm: 'size-8', md: 'size-9', lg: 'size-11' }[size];
  const repeatLabel: Record<RepeatMode, string> = {
    off: t('player.repeatOff'),
    all: t('player.repeatAll'),
    one: t('player.repeatOne'),
  };
  return (
    <div
      className={`flex ${wrap ? 'flex-wrap' : 'flex-nowrap'} items-center justify-center gap-2 sm:gap-3`}
    >
      {withModes ? (
        <button
          type="button"
          aria-pressed={queue.shuffle}
          aria-label={queue.shuffle ? t('player.shuffleOn') : t('player.shuffleOff')}
          onClick={() => player.setShuffle(!queue.shuffle, settings.albumAwareShuffle)}
          className={`${iconButton} ${skip} ${queue.shuffle ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
        >
          <Icon name="shuffle" className="size-4" />
        </button>
      ) : null}
      <button
        type="button"
        aria-label={t('player.previous')}
        disabled={!hasTrack}
        onClick={() => player.previous()}
        className={`${iconButton} ${skip} text-foreground disabled:text-muted-foreground`}
      >
        <Icon name="previous" className={glyph} />
      </button>
      <button
        type="button"
        aria-label={playing ? t('player.pause') : t('player.play')}
        disabled={!hasTrack}
        onClick={() => player.toggle()}
        className={`${iconButton} ${play} ${
          hasTrack
            ? 'bg-primary text-primary-foreground hover:opacity-90'
            : 'bg-muted text-muted-foreground disabled:cursor-not-allowed'
        }`}
      >
        <Icon name={playing ? 'pause' : 'play'} className={glyph} />
      </button>
      <button
        type="button"
        aria-label={t('player.next')}
        disabled={!hasTrack}
        onClick={() => player.next()}
        className={`${iconButton} ${skip} text-foreground disabled:text-muted-foreground`}
      >
        <Icon name="next" className={glyph} />
      </button>
      {withModes ? (
        <button
          type="button"
          aria-label={repeatLabel[queue.repeat]}
          onClick={() => player.cycleRepeat()}
          className={`${iconButton} ${skip} ${queue.repeat !== 'off' ? 'text-primary' : 'text-muted-foreground hover:text-foreground'}`}
        >
          <Icon name={queue.repeat === 'one' ? 'repeatOne' : 'repeat'} className="size-4" />
        </button>
      ) : null}
    </div>
  );
}

/** Where a control that needs a wide bar appears: from the desktop breakpoint, or one wider. */
export type WideFrom = 'lg' | 'xl';

/**
 * The scrubber (F24): a range input, so arrow keys, Home and End seek as well as the pointer. The
 * times can be kept for wide screens only (`timesFrom`), where the bar has room for them.
 */
export function Scrubber({
  withTimes = true,
  timesFrom,
  className = '',
}: {
  withTimes?: boolean;
  /** Show the times from this breakpoint up; below it the track alone is the scrubber. */
  timesFrom?: WideFrom;
  className?: string;
}) {
  const { t } = useTranslation();
  const { position, duration, queue } = usePlayer();
  const player = getPlayer();
  const max = Math.max(1, Math.round(duration || queue.items[queue.index]?.duration || 0));
  const value = Math.min(max, Math.round(position));
  const shown = { lg: 'hidden lg:inline', xl: 'hidden xl:inline' };
  const time = `${timesFrom ? shown[timesFrom] : ''} w-10 shrink-0 font-mono text-caption text-muted-foreground`;
  return (
    <div className={`flex w-full items-center gap-2 ${className}`}>
      {withTimes ? <span className={`${time} text-right`}>{formatDuration(value)}</span> : null}
      <input
        type="range"
        min={0}
        max={max}
        step={1}
        value={value}
        disabled={queue.index < 0}
        aria-label={t('player.seek')}
        aria-valuetext={`${formatDuration(value)} / ${formatDuration(max)}`}
        onChange={(event) => player.seek(Number(event.target.value))}
        className={`h-6 min-w-0 flex-1 accent-primary ${focusRing}`}
      />
      {withTimes ? <span className={time}>-{formatDuration(Math.max(0, max - value))}</span> : null}
    </div>
  );
}

/** The volume slider, from the breakpoint where the bar has room for it. */
export function VolumeControl({ from = 'lg' }: { from?: WideFrom }) {
  const { t } = useTranslation();
  const { volume } = usePlayer();
  const player = getPlayer();
  // Bit-perfect output in the desktop app (ADR 0035): the device's own volume is the only one.
  const note = useSyncExternalStore(hardwareVolume.subscribe, hardwareVolume.get);
  const fixed = note !== null;
  const shown = { lg: 'hidden lg:flex', xl: 'hidden xl:flex' };
  return (
    <div className={`${shown[from]} items-center gap-2`} title={note ? t(note) : undefined}>
      <Icon name="volume" className="size-4 text-muted-foreground" />
      <input
        type="range"
        min={0}
        max={100}
        step={1}
        value={fixed ? 100 : Math.round(volume * 100)}
        disabled={fixed}
        aria-label={t('player.volume')}
        aria-description={note ? t(note) : undefined}
        onChange={(event) => player.setVolume(Number(event.target.value) / 100)}
        className={`h-6 w-24 accent-primary ${focusRing}`}
      />
    </div>
  );
}

/**
 * Direct or transcoded, codec and bitrate: advanced mode only. A transcoded stream is MP3 at the cap
 * the player asked for (or the source bitrate when the cap is above it), not the file's own figures.
 */
export function PlaybackDetails() {
  const { t } = useTranslation();
  const mode = useMode();
  const { method, quality, queue } = usePlayer();
  const track = queue.items[queue.index];
  if (mode !== 'advanced' || !track || !method) return null;
  const transcoded = method === 'transcode';
  const cap = quality && quality !== 'original' ? quality.maxBitrate : undefined;
  const bitrate = transcoded
    ? cap && track.bitrate
      ? Math.min(cap, track.bitrate)
      : (cap ?? track.bitrate)
    : track.bitrate;
  const parts = [
    transcoded ? t('player.transcode') : t('player.direct'),
    transcoded ? 'MP3' : track.codec?.toUpperCase(),
    bitrate ? `${Math.round(bitrate / 1000)} kbps` : undefined,
    track.sampleRate ? `${(track.sampleRate / 1000).toFixed(1)} kHz` : undefined,
  ].filter(Boolean);
  return <p className="text-caption text-muted-foreground">{parts.join(' · ')}</p>;
}
