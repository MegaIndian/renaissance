import { useLayoutEffect, useRef } from 'react';
import type { FocusEvent, KeyboardEvent } from 'react';

import { controlsIn, rovingTarget, setRovingStop } from '../lib/focus';
import { isTypingTarget } from '../lib/shortcuts';

const ITEM = '[data-row-item]';

/**
 * The keyboard of a song list that is not virtualised (an album's discs, the queue's history, a
 * page of catalogue songs), the same as VirtualList's (F68): the list is one Tab stop, the row last
 * used; ↑ and ↓ move a row, Home and End go to the ends, Page Up and Page Down ten rows, landing on
 * the same control (play, heart, menu) as the row left. Spread the returned props on the element
 * around the rows and mark each row `data-row-item`; rows in several lists (discs) count as one.
 */
export function useRovingRows<E extends HTMLElement = HTMLDivElement>() {
  const ref = useRef<E>(null);
  const active = useRef(0);

  const rows = (): HTMLElement[] => [...(ref.current?.querySelectorAll<HTMLElement>(ITEM) ?? [])];

  // One Tab stop: every row's controls but the active row's leave the Tab order.
  const applyStops = (): void => {
    const all = rows();
    const stop = Math.min(active.current, all.length - 1);
    for (const [i, row] of all.entries()) {
      for (const control of controlsIn(row)) setRovingStop(control, i === stop);
    }
  };
  useLayoutEffect(applyStops);
  // A row can render a new control by itself (an added song gains its Play button): it joins the
  // rule too. Only children are watched, so the stops' own attribute changes do not call back.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const observer = new MutationObserver(() => applyStops());
    observer.observe(el, { childList: true, subtree: true });
    return () => observer.disconnect();
  });

  const onKeyDown = (event: KeyboardEvent<E>): void => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (isTypingTarget(target) || target.closest('[role="menu"]')) return;
    const all = rows();
    const row = target.closest<HTMLElement>(ITEM);
    const index = row ? all.indexOf(row) : -1;
    if (!row || index < 0) return;
    const next = rovingTarget(event.key, index, all.length);
    if (next === null) return;
    const to = all[next];
    const controls = to ? controlsIn(to) : [];
    const slot = Math.max(0, controlsIn(row).indexOf(target));
    const control = controls[Math.min(slot, controls.length - 1)];
    if (!control) return;
    event.preventDefault();
    active.current = next;
    applyStops();
    control.focus();
  };

  const onFocus = (event: FocusEvent<E>): void => {
    const row = (event.target as HTMLElement).closest<HTMLElement>(ITEM);
    const index = row ? rows().indexOf(row) : -1;
    if (index < 0 || index === active.current) return;
    active.current = index;
    applyStops();
  };

  return { ref, onKeyDown, onFocus, 'data-roving': 'rows' } as const;
}
