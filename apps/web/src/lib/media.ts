import { breakpoints } from '@renaissance/design';
import { useEffect, useState } from 'react';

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

/** True when the viewport is short for the text size (F68); see `shortQuery`. */
export function useIsShort(): boolean {
  return useMedia(shortQuery);
}
