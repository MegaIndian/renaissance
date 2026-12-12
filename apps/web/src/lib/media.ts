import { breakpoints } from '@renaissance/design';
import { useEffect, useState } from 'react';

import { isTypingTarget } from './shortcuts';

const desktopQuery = `(min-width: ${breakpoints.tablet}px)`;
/**
 * A viewport under 40 lines of the reader's own text size: a phone with large text (200 % makes
 * an 844 px screen 26 rem tall) or a phone on its side. In rem, so it follows the browser setting.
 */
const shortQuery = '(max-height: 40rem)';

function matches(query: string): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
}

function useMedia(query: string): boolean {
  const [now, setNow] = useState(() => matches(query));
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(query);
    const onChange = (): void => setNow(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return now;
}

/** True from the tablet breakpoint up: the sidebar and top bar layout instead of tabs. */
export function useIsDesktop(): boolean {
  return useMedia(desktopQuery);
}

/**
 * True when the viewport is short for the text size (F68); see `shortQuery`. The phone moves its
 * header and Ask bar on a change, so a change that comes while the user is typing (an on-screen
 * keyboard can shrink the viewport) waits until focus leaves the field: the box is not torn down
 * under the cursor.
 */
export function useIsShort(): boolean {
  const [now, setNow] = useState(() => matches(shortQuery));
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(shortQuery);
    let pending = false;
    const apply = (): void => {
      pending = isTypingTarget(document.activeElement);
      if (!pending) setNow(media.matches);
    };
    // Focus has not moved yet when `focusout` fires: look once it has.
    const onFocusOut = (): void => {
      if (pending) setTimeout(apply, 0);
    };
    media.addEventListener('change', apply);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      media.removeEventListener('change', apply);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, []);
  return now;
}
