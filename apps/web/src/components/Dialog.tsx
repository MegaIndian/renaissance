import { useEffect, useId, useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { focusableIn, trapTab } from '../lib/focus';
import { Icon } from './Icon';
import { focusRing } from './focus';

/**
 * A small modal card: labelled, Escape, the close button and a click outside dismiss it, Tab stays
 * inside it, focus moves in and back to what opened it on every way out. It always fits the
 * screen (F68): never wider than the viewport less its margins, never taller than the visible
 * height less the safe areas; the title and the close button stay put and the rest scrolls. With
 * large text on a phone it spans the screen's width (styles.css), so its words keep the room.
 */
export function Dialog({
  title,
  description,
  onClose,
  children,
}: {
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const id = useId();
  const card = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  // The latest onClose, so a parent that renders again (a playing song ticks) does not move focus.
  const close = useRef(onClose);
  useLayoutEffect(() => {
    close.current = onClose;
  });

  // The scrolling part is a Tab stop only while it has more to show, so the keyboard can scroll it.
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    const measure = (): void => {
      if (el.scrollHeight > el.clientHeight + 1) el.tabIndex = 0;
      else el.removeAttribute('tabindex');
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  });

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const box = card.current;
    const closeLabel = t('actions.close');
    // The first field or action, not the close button; the scrolling part when it is all there
    // is (the shortcuts list); the card itself otherwise.
    const first = box
      ? focusableIn(box).find(
          (el) => el !== body.current && el.getAttribute('aria-label') !== closeLabel,
        )
      : undefined;
    const scroller = body.current?.tabIndex === 0 ? body.current : undefined;
    (first ?? scroller ?? box)?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close.current();
      }
      if (box) trapTab(box, event);
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      // Back to what opened it, if that is still on the page; the main area otherwise.
      const back =
        previous?.isConnected && previous !== document.body
          ? previous
          : document.querySelector<HTMLElement>('main');
      back?.focus({ preventScroll: true });
    };
    // Once per opening: the strings are ready before a dialog renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div
      className="dialog-overlay fixed inset-0 z-30 flex flex-col items-center justify-end bg-background/60 sm:justify-center"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        // The press would otherwise move focus to the page once the dialog is gone.
        event.preventDefault();
        close.current();
      }}
    >
      <div
        ref={card}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={description ? `${id}-desc` : undefined}
        tabIndex={-1}
        className="dialog-card flex min-h-0 w-full flex-col rounded-md border border-border bg-card shadow-low outline-none"
      >
        {/* The close button floats: the title runs beside it, and a word too wide for the room
            beside it starts below it, whole, rather than breaking. */}
        <div className="dialog-x flow-root shrink-0 pt-4 pb-3">
          <button
            type="button"
            aria-label={t('actions.close')}
            onClick={() => close.current()}
            className={`float-right ml-2 grid size-8 place-items-center rounded-pill text-muted-foreground hover:text-foreground ${focusRing}`}
          >
            <Icon name="close" className="size-4" />
          </button>
          <h2 id={`${id}-title`} className="text-title font-semibold [overflow-wrap:normal]">
            {title}
          </h2>
        </div>
        <div
          ref={body}
          role="group"
          aria-labelledby={`${id}-title`}
          className={`dialog-x flex min-h-0 flex-col gap-3 overflow-y-auto pb-4 outline-none ${focusRing}`}
        >
          {description ? (
            <p id={`${id}-desc`} className="text-body text-muted-foreground">
              {description}
            </p>
          ) : null}
          {children}
        </div>
      </div>
    </div>
  );
}
