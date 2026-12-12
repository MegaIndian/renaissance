import { useLayoutEffect, useRef, useState } from 'react';
import { NavLink } from 'react-router';
import { useTranslation } from 'react-i18next';

import { useMode } from '../lib/mode';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { focusRing } from './focus';
import { navFor } from './navigation';
import type { NavItem } from './navigation';

/**
 * Phone navigation (under 768 px): three tabs in simple mode, four with Search in advanced. Mirrored
 * on mobile. The tabs share the width equally, each an icon over its label.
 *
 * When a label is wider than its tab (the text at 200 % on a phone, a long Gujarati word), the bar
 * turns compact: the tabs show their icons only, each still named by its full label, and a More
 * tab opens a sheet listing every destination with its icon and its whole label. One-word labels
 * cannot wrap, and cutting them to "H…" or stacking the tabs over two rows (a fifth of a phone
 * screen at that size) both read worse than a one-row bar with a place where every word is shown.
 */
export function TabBar() {
  const { t, i18n } = useTranslation();
  const mode = useMode();
  const items = navFor(mode);
  const nav = useRef<HTMLElement>(null);
  const [compact, setCompact] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  useLayoutEffect(() => {
    const el = nav.current;
    if (!el) return;
    // A label's natural width (its scrollWidth, also while it is visually hidden) against the room
    // one tab of the full bar gives it, so the answer is the same in both layouts.
    const measure = (): void => {
      const labels = [...el.querySelectorAll<HTMLElement>('[data-tab-label]')];
      const link = el.querySelector<HTMLElement>('[data-tab]');
      if (!link || labels.length === 0) return;
      const bar = getComputedStyle(el);
      const tab = getComputedStyle(link);
      const inner = el.clientWidth - parseFloat(bar.paddingLeft) - parseFloat(bar.paddingRight);
      const room =
        inner / labels.length - parseFloat(tab.paddingLeft) - parseFloat(tab.paddingRight);
      setCompact(labels.some((label) => label.scrollWidth > room + 0.5));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    void document.fonts?.ready.then(measure);
    return () => observer.disconnect();
  }, [items.length, i18n.language]);

  const tab = (isActive: boolean): string =>
    `flex min-w-0 flex-1 flex-col items-center gap-1 rounded-sm px-2 py-1 text-caption ${focusRing} ${
      isActive ? 'text-foreground' : 'text-muted-foreground'
    }`;
  const mark = (isActive: boolean): string =>
    `grid size-6 place-items-center rounded-sm ${isActive ? 'bg-primary text-primary-foreground' : ''}`;

  return (
    <nav
      data-dock
      ref={nav}
      aria-label={t('nav.primary')}
      data-compact={compact || undefined}
      className="flex justify-around border-t border-border bg-card px-2 pt-2 pb-3"
    >
      {items.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.to === '/'}
          data-tab
          className={({ isActive }) => tab(isActive)}
        >
          {({ isActive }) => (
            <>
              <span className={mark(isActive)}>
                <Icon name={item.icon} />
              </span>
              <span data-tab-label className={compact ? 'sr-only' : 'whitespace-nowrap'}>
                {t(item.key)}
              </span>
            </>
          )}
        </NavLink>
      ))}
      {compact ? (
        <button
          type="button"
          aria-label={t('nav.more')}
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          onClick={() => setSheetOpen(true)}
          className={tab(false)}
        >
          <span className={mark(false)}>
            <Icon name="more" />
          </span>
        </button>
      ) : null}
      {sheetOpen ? <PlacesSheet items={items} onClose={() => setSheetOpen(false)} /> : null}
    </nav>
  );
}

/** Every destination with its icon and its whole label, one per line, for the compact bar. */
function PlacesSheet({ items, onClose }: { items: readonly NavItem[]; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Dialog title={t('nav.places')} onClose={onClose}>
      <ul className="flex flex-col gap-1">
        {items.map((item) => (
          <li key={item.to}>
            <NavLink
              to={item.to}
              end={item.to === '/'}
              onClick={onClose}
              className={({ isActive }) =>
                // A label too long to sit beside its icon goes under it, never cut.
                `flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 rounded-sm px-2 py-2 text-body ${focusRing} ${
                  isActive ? 'bg-muted text-foreground' : 'text-foreground hover:bg-muted'
                }`
              }
            >
              <Icon name={item.icon} className="size-5 shrink-0" />
              <span className="min-w-0 break-words">{t(item.key)}</span>
            </NavLink>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
