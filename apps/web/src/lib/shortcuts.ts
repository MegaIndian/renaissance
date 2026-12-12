/**
 * Player shortcuts on a keyboard (F68): Space plays or pauses, ← and → seek 10 seconds, Shift ↑ and
 * Shift ↓ change the volume (plain ↑ and ↓ keep scrolling the page), N and P skip, M mutes, ? lists
 * them. None of them fires while a menu, a list box or a dialog holds focus, while a menu or a
 * modal dialog is open, or while typing in a box: those own every key. Elsewhere they stand aside for a control that uses the same
 * key itself (Space on a button, arrows in a radio group, a slider or a list that moves focus with
 * arrows) and for Ctrl, ⌘ or Alt. `shortcutFor` decides; `runShortcut` acts.
 */
import { createStore } from '@renaissance/core';
import type { Player } from '@renaissance/core';

import { i18n, loadStrings } from './i18n';
import { toast } from './toast';

export type ShortcutAction =
  | 'toggle'
  | 'seekBack'
  | 'seekForward'
  | 'volumeUp'
  | 'volumeDown'
  | 'next'
  | 'previous'
  | 'mute'
  | 'help';

/** How far ← and → move, and one step of Shift ↑ and Shift ↓. */
export const SEEK_STEP_SECONDS = 10;
export const VOLUME_STEP = 0.1;

type KeyEventLike = Pick<
  KeyboardEvent,
  'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'repeat' | 'defaultPrevented' | 'target'
> & { isComposing?: boolean };

const TYPING = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
/** Controls where Space or Enter is the control's own key. */
const PRESSABLE =
  'button, a[href], summary, [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="menuitem"], [role="option"], [role="tab"], [role="radio"]';
/**
 * Widgets that move with arrow keys themselves. A one-column list (`data-roving="rows"`) takes
 * plain ↑ and ↓ only, which are not shortcuts, so ← and → still seek inside it.
 */
const ARROWS_OWNED =
  '[role="radiogroup"], [role="tablist"], [role="slider"], [role="grid"], [role="tree"], [data-roving="grid"]';

function asElement(target: EventTarget | null): Element | null {
  return target && typeof (target as Element).closest === 'function' ? (target as Element) : null;
}

/** Is the user typing, so a letter or Space belongs to the field? */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = asElement(target);
  if (!el) return false;
  return !!el.closest(TYPING) || (el as HTMLElement).isContentEditable === true;
}

/** A modal dialog is open: its own keys win and the player is behind it. */
export function dialogOpen(doc: Document = document): boolean {
  return !!doc.querySelector('[aria-modal="true"]');
}

/** Popups that own every key while focus is inside them: menus, list boxes and dialogs. */
const POPUPS = '[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]';

/**
 * Focus is inside a menu, a list box or a dialog, or a menu or a modal dialog is open on the page
 * (both close when focus leaves them, so one that is open is the one in use). The Ask bar's list
 * can stay on screen after Tab leaves the box; it holds the keys only while it has focus.
 */
export function popupOpen(target: EventTarget | null, doc: Document = document): boolean {
  return (
    dialogOpen(doc) || !!doc.querySelector('[role="menu"]') || !!asElement(target)?.closest(POPUPS)
  );
}

export function shortcutFor(event: KeyEventLike, doc: Document = document): ShortcutAction | null {
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  if (isTypingTarget(event.target) || popupOpen(event.target, doc)) return null;
  const el = asElement(event.target);
  const key = event.key;
  if (key === '?') return 'help';
  if (key === ' ' || key === 'Spacebar') {
    if (event.repeat || el?.closest(PRESSABLE)) return null;
    return 'toggle';
  }
  if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') {
    if (el?.closest(ARROWS_OWNED)) return null;
    if (key === 'ArrowLeft') return event.shiftKey ? null : 'seekBack';
    if (key === 'ArrowRight') return event.shiftKey ? null : 'seekForward';
    if (!event.shiftKey) return null;
    return key === 'ArrowUp' ? 'volumeUp' : 'volumeDown';
  }
  if (event.repeat || event.shiftKey) return null;
  switch (key.toLowerCase()) {
    case 'n':
      return 'next';
    case 'p':
      return 'previous';
    case 'm':
      return 'mute';
    default:
      return null;
  }
}

/** Is the shortcuts list open (the `?` key, or the button in Settings). */
export const shortcutsOpenStore = createStore(false);

/**
 * Open the list once its strings are in, so the dialog never waits inside the shell's Suspense
 * and a failed fetch (offline) is a toast, not the error page.
 */
export function openShortcuts(): void {
  loadStrings(['shortcuts']).then(
    () => shortcutsOpenStore.set(true),
    () => toast(i18n.t('error.offline'), { tone: 'danger' }),
  );
}

/** The volume M brings back. */
let beforeMute = 1;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * Act on a shortcut. Returns what a screen reader should hear about it (the volume, mute), null
 * when the change speaks for itself, or false when it did nothing (a transport key with an empty
 * queue), so the key keeps its usual job (Space and the arrows scroll).
 */
export function runShortcut(
  action: ShortcutAction,
  player: Pick<Player, 'snapshot' | 'toggle' | 'next' | 'previous' | 'seek' | 'setVolume'>,
): { volume: number } | { muted: true } | null | false {
  const { queue, position, duration, volume } = player.snapshot;
  const hasTrack = queue.index >= 0;
  switch (action) {
    case 'help':
      openShortcuts();
      return null;
    case 'volumeUp':
    case 'volumeDown': {
      const next = clamp(
        Math.round((volume + (action === 'volumeUp' ? VOLUME_STEP : -VOLUME_STEP)) * 100) / 100,
        0,
        1,
      );
      player.setVolume(next);
      return { volume: next };
    }
    case 'mute':
      if (volume > 0) {
        beforeMute = volume;
        player.setVolume(0);
        return { muted: true };
      }
      player.setVolume(beforeMute > 0 ? beforeMute : 1);
      return { volume: beforeMute > 0 ? beforeMute : 1 };
    default:
      break;
  }
  if (!hasTrack) return false;
  switch (action) {
    case 'toggle':
      player.toggle();
      break;
    case 'next':
      player.next();
      break;
    case 'previous':
      player.previous();
      break;
    case 'seekBack':
      player.seek(Math.max(0, position - SEEK_STEP_SECONDS));
      break;
    case 'seekForward': {
      const end = duration > 0 ? duration : position + SEEK_STEP_SECONDS;
      player.seek(Math.min(end, position + SEEK_STEP_SECONDS));
      break;
    }
  }
  return null;
}

export function resetShortcutsForTests(): void {
  beforeMute = 1;
  shortcutsOpenStore.set(false);
}
