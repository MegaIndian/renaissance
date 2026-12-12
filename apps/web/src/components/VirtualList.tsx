import { useVirtualizer } from '@tanstack/react-virtual';
import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { controlsIn, rovingTarget } from '../lib/focus';
import { isTypingTarget } from '../lib/shortcuts';
import { useScrollContainer } from './ScrollContainer';

const FALLBACK_RECT = { width: 1024, height: 1200 };

/**
 * A list that renders only the rows in view, scrolling with the shell's `main` (F14: 20,000 songs
 * scroll smoothly). `rowHeight` is each row's height on the token grid and its least; a row whose
 * text wraps (large text on a phone) is measured and grows. `columns` turns it into a grid.
 *
 * Keyboard (F68): the list is one Tab stop, the row last used. ↑ and ↓ move a row (← and → an item
 * in a grid), Home and End go to the ends, Page Up and Page Down ten rows, landing on the same
 * control (play, heart, menu) as the row left; the row is scrolled into view and rendered first.
 */
export function VirtualList<T>({
  items,
  rowHeight,
  columns = 1,
  gap = 0,
  renderItem,
  keyOf,
  role = 'list',
  label,
  className = '',
}: {
  items: readonly T[];
  rowHeight: number;
  columns?: number;
  gap?: number;
  renderItem: (item: T, index: number) => ReactNode;
  keyOf: (item: T, index: number) => string;
  role?: 'list' | 'grid';
  label?: string;
  className?: string;
}) {
  const container = useScrollContainer();
  const outer = useRef<HTMLDivElement>(null);
  const [margin, setMargin] = useState(0);
  const rows = Math.ceil(items.length / columns);
  const active = useRef(0);

  useLayoutEffect(() => {
    const scroller = container?.current;
    const el = outer.current;
    if (!scroller || !el) return;
    const measure = (): void => {
      const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      setMargin(Math.max(0, Math.round(top + scroller.scrollTop)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [container]);

  // TanStack Virtual's hook returns a mutable instance; the React Compiler must leave it alone.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows,
    getScrollElement: () => container?.current ?? null,
    estimateSize: () => rowHeight + gap,
    // Rows are measured once rendered: text that wraps makes them taller than the estimate. A row
    // that measures zero (no layout yet, or a test DOM) keeps the estimate.
    indexAttribute: 'data-row',
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : rowHeight + gap;
    },
    overscan: 6,
    scrollMargin: margin,
    initialRect: FALLBACK_RECT,
    // A container that measures zero (not laid out yet, or a test DOM) is treated as a tall viewport.
    observeElementRect: (instance, callback) => {
      const el = instance.scrollElement;
      if (!el) return undefined;
      const measure = (): void => {
        const rect = el.getBoundingClientRect();
        callback(rect.height > 0 ? { width: rect.width, height: rect.height } : FALLBACK_RECT);
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      return () => observer.disconnect();
    },
  });

  // One Tab stop: the controls of every rendered item but the active one leave the Tab order. When
  // the active item is scrolled out of the rendered range, the first rendered one stands in.
  const applyStops = (): void => {
    const el = outer.current;
    if (!el) return;
    const cells = [...el.querySelectorAll<HTMLElement>('[data-index]')];
    const indices = cells.map((cell) => Number(cell.dataset['index']));
    const stop = indices.includes(active.current) ? active.current : indices[0];
    for (const [i, cell] of cells.entries()) {
      const isStop = indices[i] === stop;
      for (const control of controlsIn(cell)) {
        if (isStop) control.removeAttribute('tabindex');
        else control.setAttribute('tabindex', '-1');
      }
    }
  };
  useLayoutEffect(applyStops);

  const focusItem = (index: number, slot: number, tries = 12): void => {
    const cell = outer.current?.querySelector<HTMLElement>(`[data-index="${index}"]`);
    const controls = cell ? controlsIn(cell) : [];
    const control = controls[Math.min(slot, controls.length - 1)];
    if (control) {
      active.current = index;
      applyStops();
      control.focus();
      return;
    }
    if (tries > 0) requestAnimationFrame(() => focusItem(index, slot, tries - 1));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (isTypingTarget(target) || target.closest('[role="menu"]')) return;
    const cell = target.closest<HTMLElement>('[data-index]');
    if (!cell || !outer.current?.contains(cell)) return;
    const index = Number(cell.dataset['index']);
    const next = rovingTarget(event.key, index, items.length, columns);
    if (next === null) return;
    event.preventDefault();
    const slot = Math.max(0, controlsIn(cell).indexOf(target));
    virtualizer.scrollToIndex(Math.floor(next / columns), { align: 'auto' });
    focusItem(next, slot);
  };

  const total = virtualizer.getTotalSize();
  return (
    <div
      ref={outer}
      role={role}
      aria-label={label}
      aria-rowcount={role === 'grid' ? rows : undefined}
      data-roving={columns > 1 ? 'grid' : 'rows'}
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        const cell = (event.target as HTMLElement).closest<HTMLElement>('[data-index]');
        if (!cell) return;
        const index = Number(cell.dataset['index']);
        if (index === active.current) return;
        active.current = index;
        applyStops();
      }}
      className={`relative w-full ${className}`}
      style={{ height: total }}
    >
      {virtualizer.getVirtualItems().map((row) => {
        const start = row.index * columns;
        const slice = items.slice(start, start + columns);
        return (
          <div
            key={row.key}
            ref={virtualizer.measureElement}
            data-row={row.index}
            role={role === 'grid' ? 'row' : undefined}
            className={columns > 1 ? 'absolute left-0 grid w-full' : 'absolute left-0 w-full'}
            style={{
              top: row.start - margin,
              minHeight: rowHeight + gap,
              paddingBottom: gap,
              ...(columns > 1
                ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, columnGap: gap }
                : {}),
            }}
          >
            {slice.map((item, i) => (
              <div
                key={keyOf(item, start + i)}
                role={role === 'grid' ? 'gridcell' : 'listitem'}
                data-index={start + i}
                className="min-w-0"
              >
                {renderItem(item, start + i)}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** Columns for a card grid at the current width, read from the container. */
export function useColumns(
  minCardWidth: number,
  gap: number,
): [number, (el: HTMLElement | null) => void] {
  const [columns, setColumns] = useState(2);
  const observed = useRef<ResizeObserver | null>(null);
  const setRef = (el: HTMLElement | null): void => {
    observed.current?.disconnect();
    if (!el) return;
    const compute = (): void => {
      const width = el.clientWidth;
      setColumns(Math.max(1, Math.floor((width + gap) / (minCardWidth + gap))));
    };
    compute();
    observed.current = new ResizeObserver(compute);
    observed.current.observe(el);
  };
  return [columns, setRef];
}
