/**
 * Multi-select for a list of songs (F16): the core model (`@renaissance/core/selection`) bound to
 * one list on screen, and the pointer and keyboard rules that drive it. Simple mode enters selection
 * only through the Select button; advanced mode adds long-press on touch, Shift-click and
 * Ctrl/Cmd-click, Shift+arrow ranges and Ctrl/Cmd+A. Escape leaves selection in both modes.
 */
import * as S from '@renaissance/core/selection';
import type { Selection } from '@renaissance/core/selection';
import { useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react';

import { useMode } from './mode';

/** What a `TrackRow` needs to take part in a selection. */
export interface RowSelect {
  key: string;
  selected: boolean;
  /** Selection mode is on: the row shows its checkbox and a tap picks it. */
  selecting: boolean;
  /** Simple mode: bigger checkbox. */
  big: boolean;
  onCheck: () => void;
  /** Called on the row's Play button; true when the click picked rather than played. */
  interceptPlay: (event: MouseEvent) => boolean;
  onKeyDown: (event: KeyboardEvent) => void;
  onPointerDown: (event: PointerEvent) => void;
  onPointerEnd: (event: PointerEvent) => void;
  onContextMenu: (event: MouseEvent) => void;
  /** Swallows the click that ends a long press, whichever control of the row it lands on. */
  onClickCapture: (event: MouseEvent) => void;
}

export interface ListSelection {
  selection: Selection;
  active: boolean;
  /** Picked keys in list order. */
  keys: string[];
  count: number;
  total: number;
  enter: () => void;
  exit: () => void;
  selectAll: () => void;
  clear: () => void;
  row: (key: string) => RowSelect;
}

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

/** Move keyboard focus to a row after a Shift+arrow step; the virtual list keeps it rendered. */
function focusRow(key: string): void {
  requestAnimationFrame(() => {
    const row = document.querySelector(`[data-select-key="${CSS.escape(key)}"]`);
    row?.querySelector<HTMLElement>('[data-row-focus]')?.focus();
  });
}

/**
 * Selection over the rows of one list, keyed as the list keys them (a track id, a playlist entry,
 * a queue slot). `order` is the list as shown; rows that leave it leave the selection.
 */
export function useSelection(order: readonly string[]): ListSelection {
  const advanced = useMode() === 'advanced';
  const [raw, setRaw] = useState<Selection>(S.emptySelection);
  const selection = useMemo(() => S.pruneSelection(raw, order), [raw, order]);
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const pressed = useRef(false);

  const update = (next: (s: Selection) => Selection): void =>
    setRaw((s) => next(S.pruneSelection(s, order)));
  const keys = S.selectedKeys(selection, order);

  const cancelPress = (): void => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  };

  const row = (key: string): RowSelect => ({
    key,
    selected: selection.keys.has(key),
    selecting: selection.active,
    big: !advanced,
    onCheck: () => update((s) => S.toggleKey(s, key)),
    interceptPlay: (event) => {
      if (advanced && event.shiftKey) {
        update((s) => S.selectRange(s, order, key));
        return true;
      }
      if ((advanced && (event.metaKey || event.ctrlKey)) || selection.active) {
        update((s) => S.toggleKey(s, key));
        return true;
      }
      return false;
    },
    onKeyDown: (event) => {
      // Keys the row's own menu (or any control) already handled are not the list's.
      if (
        event.defaultPrevented ||
        (event.target instanceof Element && event.target.closest('[role="menu"]'))
      ) {
        return;
      }
      if (event.key === 'Escape' && selection.active) {
        event.preventDefault();
        setRaw(S.exitSelection());
        return;
      }
      if (!advanced) return;
      if (event.shiftKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        const { selection: next, end } = S.extendRange(
          S.pruneSelection(raw, order),
          order,
          key,
          event.key === 'ArrowDown' ? 1 : -1,
        );
        setRaw(next);
        focusRow(end);
        return;
      }
      if (selection.active && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        update((s) => S.selectAll(s, order));
      }
    },
    onPointerDown: (event) => {
      pressed.current = false;
      if (!advanced || event.pointerType !== 'touch' || selection.active) return;
      cancelPress();
      press.current = {
        x: event.clientX,
        y: event.clientY,
        timer: setTimeout(() => {
          press.current = null;
          pressed.current = true;
          update((s) => S.toggleKey(s, key));
        }, LONG_PRESS_MS),
      };
    },
    onPointerEnd: (event) => {
      const start = press.current;
      if (!start) return;
      const moved =
        Math.abs(event.clientX - start.x) > LONG_PRESS_SLOP_PX ||
        Math.abs(event.clientY - start.y) > LONG_PRESS_SLOP_PX;
      if (event.type !== 'pointermove' || moved) cancelPress();
    },
    onClickCapture: (event) => {
      if (!pressed.current) return;
      pressed.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
    onContextMenu: (event) => {
      // A long press opens the browser's menu on some phones; the row was picked instead.
      if (pressed.current || press.current) event.preventDefault();
    },
  });

  return {
    selection,
    active: selection.active,
    keys,
    count: keys.length,
    total: order.length,
    enter: () => setRaw((s) => S.enterSelection(s)),
    exit: () => setRaw(S.exitSelection()),
    selectAll: () => update((s) => S.selectAll(s, order)),
    clear: () => update((s) => S.clearSelection(s)),
    row,
  };
}
