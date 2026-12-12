/**
 * "Every action shows what it did and has an undo" (DESIGN.md rule 10): one quiet toast at a time,
 * with an optional undo, announced to screen readers through the region that renders it.
 */
import { createStore } from '@renaissance/core';

export interface Toast {
  id: number;
  message: string;
  undo?: () => void;
  tone: 'info' | 'danger';
}

export const toastStore = createStore<Toast | null>(null);

let counter = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
/** How long the current toast stays once nothing holds it. */
let lasting = 4000;
let held = false;

export function toast(
  message: string,
  options: { undo?: () => void; tone?: 'info' | 'danger'; durationMs?: number } = {},
): void {
  if (timer) clearTimeout(timer);
  // A new toast is a new element: whatever held the last one (a focused Undo that went away
  // without a blur) does not hold this one.
  held = false;
  const id = ++counter;
  toastStore.set({
    id,
    message,
    tone: options.tone ?? 'info',
    ...(options.undo ? { undo: options.undo } : {}),
  });
  lasting = options.durationMs ?? (options.undo ? 8000 : 4000);
  if (!held) timer = setTimeout(() => dismissToast(id), lasting);
}

/**
 * A pointer over the toast or focus inside it holds it on screen (WCAG 2.2.1): Undo stays
 * reachable for as long as it takes to get there. Letting go starts its full time again.
 */
export function holdToast(hold: boolean): void {
  held = hold;
  if (timer) clearTimeout(timer);
  timer = undefined;
  const current = toastStore.get();
  if (!hold && current) timer = setTimeout(() => dismissToast(current.id), lasting);
}

export function dismissToast(id?: number): void {
  const current = toastStore.get();
  if (!current || (id !== undefined && current.id !== id)) return;
  held = false;
  toastStore.set(null);
}
