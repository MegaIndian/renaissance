import { useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent } from 'react';

import { focusRing } from './focus';

/** The option an arrow, Home or End key moves to in a radio group of `count`, wrapping at the ends. */
export function radioTarget(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (index + 1) % count;
    case 'ArrowLeft':
    case 'ArrowUp':
      return (index - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/**
 * Pill group on a `muted` track; the active segment sits on `card` with the low shadow (DESIGN.md
 * rule 4). Each segment is at least 24 px tall (30 px in simple mode), the target minimum.
 *
 * Keyboard (F68, the ARIA radio group): the group is one Tab stop, the chosen option. The arrow
 * keys move to the next or previous option and choose it, wrapping at the ends; Home and End
 * choose the first and the last.
 */
export function SegmentedControl<T extends string>({
  label,
  labelledBy,
  value,
  options,
  onChange,
}: {
  label: string;
  /** The id of a visible caption that names the group; `label` is then for sighted readers only. */
  labelledBy?: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  const group = useRef<HTMLDivElement>(null);
  // The option last asked for: keys can come faster than the parent renders the new value (a URL
  // update), and the next key must count from what was asked, not from what is still drawn.
  const asked = useRef(value);
  useLayoutEffect(() => {
    asked.current = value;
  });
  const chosen = options.findIndex((option) => option.value === value);
  // With nothing chosen, the first option is the group's Tab stop.
  const stop = chosen >= 0 ? chosen : 0;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const radios = [...(group.current?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])];
    const from = radios.indexOf(event.target as HTMLElement);
    if (from < 0) return;
    const next = radioTarget(event.key, from, options.length);
    const option = next === null ? undefined : options[next];
    if (next === null || !option) return;
    event.preventDefault();
    radios[next]?.focus();
    if (option.value === asked.current) return;
    asked.current = option.value;
    onChange(option.value);
  };

  return (
    <div
      ref={group}
      className="inline-flex rounded-md bg-muted p-0.5"
      role="radiogroup"
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      onKeyDown={onKeyDown}
    >
      {options.map((option, i) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={i === stop ? 0 : -1}
            onClick={() => onChange(option.value)}
            className={`min-h-6 min-w-6 rounded-sm px-2 py-1.5 text-caption ${focusRing} ${
              active
                ? 'bg-card text-foreground shadow-low'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
