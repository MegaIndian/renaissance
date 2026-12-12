import { formatDuration } from '@renaissance/core';
import type { Track } from '@renaissance/core';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Artwork, colorIndex } from './Artwork';
import { FavoriteButton } from './FavoriteButton';
import { Icon } from './Icon';
import { TrackMenu } from './TrackMenu';
import type { MenuItem } from './Menu';
import { titleOf } from '../lib/names';
import { focusRing } from './focus';

/** Row height in rem: 56 px at the 16 px root, 70 px in simple mode (DESIGN.md rule 5). */
export const TRACK_ROW_HEIGHT_REM = 3.5;

/** The row height in CSS pixels right now, for virtualised lists that need a number. */
export function trackRowHeightPx(): number {
  if (typeof document === 'undefined') return TRACK_ROW_HEIGHT_REM * 16;
  const root = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return TRACK_ROW_HEIGHT_REM * root;
}

/**
 * One song (DESIGN.md rule 8): art or number, title in body-strong, subtitle in caption, duration,
 * heart, menu; hairline below. The whole row is one Play button for the pointer, with the actions
 * beside it reachable by keyboard. The playing row keeps its title in `foreground` and is marked by
 * the pause glyph, the muted fill and a `primary` hairline on its left edge. Mirrored on mobile by
 * name, and reused as is by any list of songs (the Library's "Mine" rows included): pass the
 * `track`, an `onPlay`, and whatever `menuExtra` the context adds. A row too narrow for its title
 * (large text on a phone) drops the heart, then the art or number; the menu has Add to favourites
 * too. The title and the artist line wrap instead of ending in an ellipsis, and when even then the
 * title would get under 6 rem the menu button moves to a line of its own below, so the row grows
 * (styles.css).
 */
export function TrackRow({
  track,
  index,
  onPlay,
  playing = false,
  paused = false,
  showArt = true,
  showNumber = false,
  subtitle,
  menuExtra,
  hideAlbumLink,
  hideArtistLink,
  leading,
  dragHandleProps,
}: {
  track: Track;
  index: number;
  onPlay: () => void;
  /** This row is the current track. */
  playing?: boolean;
  paused?: boolean;
  showArt?: boolean;
  /** Album pages show the track number instead of art. */
  showNumber?: boolean;
  /** Replaces the artist and album line; an empty string leaves the line out. */
  subtitle?: string;
  menuExtra?: MenuItem[];
  hideAlbumLink?: boolean;
  hideArtistLink?: boolean;
  /** A drag handle or a checkbox, rendered before the art. */
  leading?: ReactNode;
  dragHandleProps?: React.HTMLAttributes<HTMLElement>;
}) {
  const { t } = useTranslation();
  const title = titleOf(track, t);
  const sub =
    subtitle ??
    [track.artistName || t('library.unknownArtist'), track.albumTitle].filter(Boolean).join(' · ');
  return (
    <div
      className={`track-row group flex flex-wrap items-center gap-3 border-b border-border px-2 ${
        playing ? 'bg-muted/60 row-playing' : 'hover:bg-muted/40'
      }`}
      style={{ minHeight: `${TRACK_ROW_HEIGHT_REM}rem` }}
      data-playing={playing || undefined}
    >
      {leading}
      {dragHandleProps ? (
        <span
          {...dragHandleProps}
          className={`grid size-6 shrink-0 cursor-grab place-items-center text-muted-foreground ${focusRing}`}
        >
          <Icon name="drag" className="size-4" />
        </span>
      ) : null}
      {showNumber ? (
        <span
          className={`row-art w-6 shrink-0 text-center font-mono text-caption ${playing ? 'text-foreground' : 'text-muted-foreground'}`}
          aria-hidden
        >
          {playing ? (
            <Icon name={paused ? 'play' : 'pause'} className="mx-auto size-3.5" />
          ) : (
            (track.trackNumber ?? index + 1)
          )}
        </span>
      ) : showArt ? (
        <span className="row-art relative shrink-0">
          <Artwork imageId={track.imageId} label={title} index={colorIndex(track.id)} size="xs" />
          {playing ? (
            <span
              aria-hidden
              className="absolute inset-0 grid place-items-center rounded-sm bg-background/60 text-foreground"
            >
              <Icon name={paused ? 'play' : 'pause'} className="size-4" />
            </span>
          ) : null}
        </span>
      ) : null}
      <button
        type="button"
        onClick={onPlay}
        // The name holds every word the button shows, title and subtitle (WCAG 2.5.3).
        aria-label={
          sub
            ? t(playing && !paused ? 'actions.pauseRow' : 'actions.playRow', {
                title,
                details: sub,
              })
            : playing && !paused
              ? t('actions.pause', { title })
              : t('actions.play', { title })
        }
        aria-current={playing ? 'true' : undefined}
        className={`row-play flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-sm py-1 text-left ${focusRing}`}
      >
        <span className="w-full truncate text-body font-medium text-foreground">{title}</span>
        {/* A space between the lines, so the text reads as words and matches the name. */}{' '}
        {sub ? (
          <span className="w-full truncate text-caption text-muted-foreground">{sub}</span>
        ) : null}
      </button>
      <span className="hidden shrink-0 font-mono text-caption text-muted-foreground sm:inline">
        {formatDuration(track.duration)}
      </span>
      <FavoriteButton kind="track" item={track} className="row-heart" />
      <TrackMenu
        className="ml-auto"
        track={track}
        extra={menuExtra ?? []}
        hideAlbumLink={hideAlbumLink ?? false}
        hideArtistLink={hideArtistLink ?? false}
      />
    </div>
  );
}
