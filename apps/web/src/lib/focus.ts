/**
 * Focus handling shared by the shell, dialogs and long lists (F68): what can take focus inside a
 * box, where focus lands when the screen changes, and the arrow-key step in a list.
 */

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
  // A control a list took out of the Tab order (setRovingStop) is still one of its row's controls.
  '[data-roving-off]',
].join(', ');

/**
 * The controls inside `root`, in order, whether or not Tab reaches them now (a list takes all but
 * one row out of the Tab order); hidden ones are left out.
 */
export function controlsIn(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => !el.closest('[hidden], [inert], [aria-hidden="true"]'),
  );
}

/**
 * Put a list row's control in the Tab order (`stop`) or take it out, keeping a tabindex the control
 * had of its own (a `div role="button" tabIndex={0}`) so it comes back as it was.
 */
export function setRovingStop(control: HTMLElement, stop: boolean): void {
  const off = control.hasAttribute('data-roving-off');
  if (stop) {
    if (!off) return;
    const own = control.getAttribute('data-roving-off');
    if (own) control.setAttribute('tabindex', own);
    else control.removeAttribute('tabindex');
    control.removeAttribute('data-roving-off');
    return;
  }
  if (!off) control.setAttribute('data-roving-off', control.getAttribute('tabindex') ?? '');
  control.setAttribute('tabindex', '-1');
}

/** The controls Tab reaches inside `root`, in order. */
export function focusableIn(root: ParentNode): HTMLElement[] {
  return controlsIn(root).filter((el) => el.getAttribute('tabindex') !== '-1');
}

/**
 * Keep Tab inside `root` (a modal dialog): from the last control Tab wraps to the first, and
 * Shift+Tab from the first (or from the box itself) wraps to the last. Returns whether it moved focus.
 */
export function trapTab(
  root: HTMLElement,
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'>,
): boolean {
  if (event.key !== 'Tab') return false;
  const focusable = focusableIn(root);
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = root.ownerDocument.activeElement;
  if (!first || !last) {
    event.preventDefault();
    root.focus();
    return true;
  }
  if (event.shiftKey && (active === first || active === root || !root.contains(active))) {
    event.preventDefault();
    last.focus();
    return true;
  }
  if (!event.shiftKey && (active === last || !root.contains(active))) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

/**
 * After a route change: focus the new screen's heading, so a screen reader reads its name and the
 * next Tab is the screen's first control. A lazy screen renders its heading a moment later, so the
 * main area holds focus meanwhile and the heading takes it when it appears, unless the user has
 * moved on. Returns a function that stops waiting.
 */
export function focusScreen(main: HTMLElement, waitMs = 3000): () => void {
  const tryHeading = (): boolean => {
    const heading = main.querySelector<HTMLElement>('h1');
    if (!heading) return false;
    if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
    heading.focus({ preventScroll: true });
    return true;
  };
  if (tryHeading()) return () => undefined;
  main.focus({ preventScroll: true });
  const observer = new MutationObserver(() => {
    if (main.ownerDocument.activeElement !== main) return stop();
    if (tryHeading()) stop();
  });
  const timer = setTimeout(() => stop(), waitMs);
  function stop(): void {
    observer.disconnect();
    clearTimeout(timer);
  }
  observer.observe(main, { childList: true, subtree: true });
  return stop;
}

/**
 * The item an arrow key moves to in a list of `count` items laid out in `columns`: ↑ and ↓ a row,
 * ← and → one item (grids only), Home and End the ends, Page Up and Page Down `page` rows. Null
 * when the key is not a move or there is nowhere to go.
 */
export function rovingTarget(
  key: string,
  index: number,
  count: number,
  columns = 1,
  page = 10,
): number | null {
  if (count <= 0) return null;
  let next: number;
  switch (key) {
    case 'ArrowDown':
      next = index + columns;
      break;
    case 'ArrowUp':
      next = index - columns;
      break;
    case 'ArrowRight':
      if (columns === 1) return null;
      next = index + 1;
      break;
    case 'ArrowLeft':
      if (columns === 1) return null;
      next = index - 1;
      break;
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = count - 1;
      break;
    case 'PageDown':
      next = Math.min(count - 1, index + page * columns);
      break;
    case 'PageUp':
      next = Math.max(0, index - page * columns);
      break;
    default:
      return null;
  }
  if (next < 0 || next >= count || next === index) return null;
  return next;
}
