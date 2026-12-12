import { MAX_STARS, stepStars } from '@renaissance/core';
import type { Track } from '@renaissance/core';
import { iconPaths } from '@renaissance/design';
import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { libraryStore } from '../lib/library';
import { titleOf } from '../lib/names';
import { setRating } from '../lib/ratings';
import { useStoreSlice } from '../lib/useStore';
import { Icon } from './Icon';
import { focusRing } from './focus';

const STAR = iconPaths.star;

/** One star drawn full, half or empty; the half is the outline with its left half filled. */
function StarGlyph({ fill, className }: { fill: 'full' | 'half' | 'empty'; className: string }) {
  const clip = useId();
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={className}>
      {fill === 'half' ? (
        <defs>
          <clipPath id={clip}>
            <rect x="0" y="0" width="12" height="24" />
          </clipPath>
        </defs>
      ) : null}
      <path
        d={STAR}
        fill={fill === 'full' ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      {fill === 'half' ? <path d={STAR} fill="currentColor" clipPath={`url(#${clip})`} /> : null}
    </svg>
  );
}

/**
 * Half-star rating as a radio group (F18): ten native radios, two per star, so Tab enters the group
 * once and the arrow keys step half a star without wrapping; Home is half a star, End five, Delete or Backspace
 * clears. Each radio is named "3.5 stars", and the group by `label`. The pointer picks the left or
 * right half of a star, and hovering previews. Mirrored on mobile by name.
 */
export function StarRating({
  value,
  onChange,
  label,
  size = 'md',
}: {
  /** Half stars, or `undefined` when unrated. */
  value: number | undefined;
  /** The new rating, or `null` to clear it. */
  onChange: (stars: number | null) => void;
  label: string;
  size?: 'sm' | 'md' | 'lg';
}) {
  const { t } = useTranslation();
  const name = useId();
  const group = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | undefined>(undefined);
  const shown = hover ?? value;
  const glyph = { sm: 'size-4', md: 'size-5', lg: 'size-6' }[size];
  const pick = (stars: number | null): void => {
    onChange(stars);
    // The focus follows the value, as a native group's arrow keys do.
    const target = stars === null ? 0.5 : stars;
    requestAnimationFrame(() =>
      group.current?.querySelector<HTMLInputElement>(`input[value="${target}"]`)?.focus(),
    );
  };
  return (
    <div className="inline-flex items-center gap-1">
      <div
        ref={group}
        role="radiogroup"
        aria-label={label}
        className="inline-flex items-center"
        onMouseLeave={() => setHover(undefined)}
        onKeyDown={(event) => {
          if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault();
            if (value !== undefined) pick(null);
            return;
          }
          // The arrows are the control's own, not the native group's: a native group wraps from
          // five stars to half a star, and from an unrated group it would skip half a star.
          const next = stepStars(value, event.key);
          if (next === null) return;
          event.preventDefault();
          if (next !== value) pick(next);
        }}
      >
        {Array.from({ length: MAX_STARS }, (_, i) => {
          const whole = i + 1;
          const fill =
            shown === undefined || shown < whole - 0.5 ? 'empty' : shown < whole ? 'half' : 'full';
          return (
            <span
              key={whole}
              className={`relative inline-grid place-items-center ${
                fill === 'empty' ? 'text-muted-foreground' : 'text-foreground'
              }`}
            >
              <StarGlyph fill={fill} className={glyph} />
              {[whole - 0.5, whole].map((stars) => (
                <label
                  key={stars}
                  className={`absolute inset-y-0 min-h-6 cursor-pointer rounded-sm has-focus-visible:outline-solid has-focus-visible:outline-2 has-focus-visible:outline-ring ${
                    stars === whole ? 'right-0 w-1/2' : 'left-0 w-1/2'
                  }`}
                  onMouseEnter={() => setHover(stars)}
                >
                  <input
                    type="radio"
                    name={name}
                    value={stars}
                    checked={value === stars}
                    aria-label={t('rating.stars', { count: stars })}
                    onChange={() => onChange(stars)}
                    // A click on the checked half does nothing natively; it keeps the rating.
                    className="sr-only"
                  />
                </label>
              ))}
            </span>
          );
        })}
      </div>
      {value !== undefined ? (
        <button
          type="button"
          onClick={() => pick(null)}
          aria-label={t('rating.clear')}
          className={`grid size-6 min-h-6 min-w-6 place-items-center rounded-pill text-muted-foreground hover:text-foreground ${focusRing}`}
        >
          <Icon name="close" className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

/** The star control bound to one song: the cache's rating, written through `setRating`. */
export function TrackRating({ track, size }: { track: Track; size?: 'sm' | 'md' | 'lg' }) {
  const { t } = useTranslation();
  const cached = useStoreSlice(libraryStore, (s) =>
    s.snapshot.tracks.find((x) => x.id === track.id),
  );
  const value = cached ? cached.rating : track.rating;
  return (
    <StarRating
      value={value}
      size={size ?? 'md'}
      label={t('rating.label', { title: titleOf(track, t) })}
      onChange={(stars) => setRating(track, stars, t)}
    />
  );
}
