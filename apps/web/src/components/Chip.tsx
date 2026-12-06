import { focusRing } from './focus';

/** A pill that is on or off (mood chips, Discover's vibes). */
export function Chip({
  on,
  onClick,
  nowrap = false,
  children,
}: {
  on: boolean;
  onClick: () => void;
  /** One line that never shrinks (a row that scrolls sideways); otherwise a long label wraps. */
  nowrap?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`inline-flex min-h-6 items-center ${nowrap ? 'shrink-0 whitespace-nowrap' : ''} rounded-pill border px-3 py-1 text-caption ${focusRing} ${
        on
          ? 'border-primary bg-muted text-foreground'
          : 'border-border bg-secondary text-secondary-foreground'
      }`}
    >
      {children}
    </button>
  );
}
