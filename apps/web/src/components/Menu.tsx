import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { Icon } from './Icon';
import type { IconName } from './Icon';
import { useScrollContainer } from './ScrollContainer';
import { focusRing } from './focus';

export interface MenuItem {
  key: string;
  label: string;
  icon?: IconName | undefined;
  onSelect: () => void;
  disabled?: boolean | undefined;
  /** A hint shown under the label, for disabled items that arrive in a later phase. */
  hint?: string | undefined;
  tone?: 'default' | 'danger' | undefined;
}

/**
 * A popover menu with full keyboard support: arrows move, Home and End jump, Escape and outside
 * clicks close, focus returns to the trigger. Items are plain buttons with `role="menuitem"`. The
 * list opens below the trigger, or above it when the scroll container's visible area has no room
 * below (the last rows of a phone list) and more room above, and it is moved sideways to stay
 * inside the screen. A screen too narrow for the list's 12 rem (large text on a phone) gets a
 * sheet along the bottom edge instead; item labels wrap rather than clip in both.
 */
export function Menu({
  label,
  items,
  icon = 'more',
  align = 'end',
  trigger,
  className = '',
}: {
  label: string;
  items: MenuItem[];
  icon?: IconName;
  align?: 'start' | 'end';
  /** Replace the default icon button with custom trigger content. */
  trigger?: ReactNode;
  className?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  /** Opened above the trigger (no room below in the scroll container, more room above). */
  const [above, setAbove] = useState(false);
  /** Pixels the popover moves sideways to stay inside the screen. */
  const [shift, setShift] = useState(0);
  /** Shown as a sheet along the bottom: the screen is narrower than the popover. */
  const [sheet, setSheet] = useState(false);
  /** Where the sheet is drawn: the trigger's landmark, outside any row that boxes fixed content. */
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [active, setActive] = useState(0);
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const scroller = useScrollContainer();

  // Measured before paint: the list must exist to be measured, and a state change inside a layout
  // effect re-renders synchronously, so the list is never painted below first.
  useLayoutEffect(() => {
    if (!open || sheet) return;
    setAbove(flipsAbove(button.current, list.current, scroller?.current ?? null));
    setShift(shiftInside(button.current, list.current, align));
  }, [open, sheet, scroller, align]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent | TouchEvent): void => {
      const target = event.target as Node;
      if (!list.current?.contains(target) && !button.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    // A scroll of the container or a resize moves the trigger: the list is placed again, so it
    // follows the row instead of keeping a stale place. It stays open: a list taller than the room
    // below is reached by scrolling, and closing it there would put its items out of reach.
    const place = (): void => {
      setSheet(needsSheet());
      setAbove(flipsAbove(button.current, list.current, scroller?.current ?? null));
      setShift(shiftInside(button.current, list.current, align));
    };
    const container = scroller?.current;
    container?.addEventListener('scroll', place, { passive: true });
    window.addEventListener('resize', place);
    const first = list.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])');
    first?.focus();
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      container?.removeEventListener('scroll', place);
      window.removeEventListener('resize', place);
    };
  }, [open, scroller, sheet, align]);

  const enabled = items.filter((i) => !i.disabled);

  const onKeyDown = (event: React.KeyboardEvent): void => {
    const focusAt = (index: number): void => {
      const next = (index + enabled.length) % enabled.length;
      setActive(next);
      list.current
        ?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])')
        [next]?.focus();
    };
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusAt(active + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusAt(active - 1);
        break;
      case 'Home':
        event.preventDefault();
        focusAt(0);
        break;
      case 'End':
        event.preventDefault();
        focusAt(enabled.length - 1);
        break;
      case 'Escape':
      case 'Tab':
        event.preventDefault();
        setOpen(false);
        button.current?.focus();
        break;
    }
  };

  const menu = (
    <div
      ref={list}
      id={id}
      role="menu"
      aria-label={label}
      onKeyDown={onKeyDown}
      className={
        sheet
          ? 'menu-sheet fixed inset-x-0 bottom-0 z-40 flex flex-col overflow-y-auto rounded-t-md border-t border-border bg-card p-2 shadow-low'
          : `menu-popover absolute z-20 flex min-w-48 flex-col rounded-md border border-border bg-card p-1 shadow-low ${
              above ? 'bottom-full mb-1' : 'mt-1'
            } ${align === 'end' ? 'right-0' : 'left-0'}`
      }
      style={sheet || !shift ? undefined : { transform: `translateX(${shift}px)` }}
      data-placement={sheet ? 'sheet' : above ? 'above' : 'below'}
    >
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          aria-disabled={item.disabled}
          onClick={() => {
            setOpen(false);
            button.current?.focus();
            item.onSelect();
          }}
          className={`flex min-h-6 w-full items-start gap-2 rounded-sm px-2 py-1.5 text-left text-body ${focusRing} ${
            item.disabled
              ? 'cursor-not-allowed text-muted-foreground'
              : item.tone === 'danger'
                ? 'text-danger hover:bg-muted'
                : 'text-foreground hover:bg-muted'
          }`}
        >
          {item.icon ? <Icon name={item.icon} className="mt-0.5 size-4 shrink-0" /> : null}
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="break-words">{item.label}</span>
            {item.hint ? (
              <span className="text-caption text-muted-foreground">{item.hint}</span>
            ) : null}
          </span>
        </button>
      ))}
      <span className="sr-only">{t('actions.menu')}</span>
    </div>
  );
  // The sheet dims the screen behind it; a tap there closes it (the outside-click handler above).
  const backdrop = <div aria-hidden className="fixed inset-0 z-40 bg-background/60" />;

  return (
    <div className={`relative ${className}`}>
      <button
        ref={button}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          setActive(0);
          setSheet(needsSheet());
          setHost(button.current?.closest<HTMLElement>(LANDMARKS) ?? document.body);
          setOpen((o) => !o);
        }}
        className={
          trigger
            ? `inline-flex min-h-6 items-center gap-1 rounded-sm text-body ${focusRing}`
            : `grid size-8 min-h-6 min-w-6 shrink-0 place-items-center rounded-pill text-muted-foreground hover:bg-muted hover:text-foreground ${focusRing}`
        }
      >
        {trigger ?? <Icon name={icon} className="size-4" />}
      </button>
      {open
        ? sheet && host
          ? createPortal(
              <>
                {backdrop}
                {menu}
              </>,
              host,
            )
          : menu
        : null}
    </div>
  );
}

/** The gap between the trigger and the list, in CSS pixels (`mt-1` / `mb-1`). */
const GAP_PX = 4;

/**
 * Whether the list fits better above the trigger: it would cross the scroll container's visible
 * bottom (the viewport's when there is no container) and the room above is larger.
 */
export function flipsAbove(
  trigger: HTMLElement | null,
  menu: HTMLElement | null,
  container: HTMLElement | null,
): boolean {
  if (!trigger || !menu) return false;
  const anchor = trigger.getBoundingClientRect();
  const height = menu.getBoundingClientRect().height;
  const bounds = container?.getBoundingClientRect();
  const top = bounds?.top ?? 0;
  const bottom = bounds?.bottom ?? window.innerHeight;
  const roomBelow = bottom - anchor.bottom;
  const roomAbove = anchor.top - top;
  return height + GAP_PX > roomBelow && roomAbove > roomBelow;
}

/**
 * A song row is a size container, which boxes `position: fixed` content inside it, so the sheet is
 * drawn into the landmark around the trigger instead: still inside a landmark for screen readers.
 */
const LANDMARKS = 'main, header, footer, nav, aside, [role="dialog"]';

/** Space kept between a popover and the screen's edge, in CSS pixels. */
const EDGE_PX = 8;

/** The layout viewport's width without a scrollbar; the window's where there is no layout. */
function viewportWidth(): number {
  return document.documentElement.clientWidth || window.innerWidth;
}

/** The popover's minimum width (`min-w-48`) plus its margins does not fit across the screen. */
export function needsSheet(): boolean {
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return viewportWidth() < 12 * rem + 2 * EDGE_PX;
}

/**
 * How far the list moves sideways so it stays inside the screen: it hangs from the trigger's right
 * edge (`align="end"`) or left edge, and a list that would cross either side of the viewport is
 * moved back in, keeping 8 px from the edge.
 */
export function shiftInside(
  trigger: HTMLElement | null,
  menu: HTMLElement | null,
  align: 'start' | 'end',
): number {
  if (!trigger || !menu) return 0;
  const anchor = trigger.getBoundingClientRect();
  const width = menu.offsetWidth;
  const viewport = viewportWidth();
  const left = align === 'end' ? anchor.right - width : anchor.left;
  if (left < EDGE_PX) return EDGE_PX - left;
  if (left + width > viewport - EDGE_PX)
    return Math.max(EDGE_PX - left, viewport - EDGE_PX - (left + width));
  return 0;
}
