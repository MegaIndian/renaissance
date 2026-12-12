/**
 * Offline mode's own chunk (Q19, F36): checks whether the media server answers, again every
 * `RETRY_MS` while it does not, and keeps the screens that work offline on the device, so a reload
 * without a connection opens them from the service worker (`public/sw.js`).
 */
import { routes } from '../router';
import { withStrings } from './i18n';
import { isOffline, noteServerAnswered, offlineStore } from './offline';
import { sessionStore } from './session';

/** Between two checks of a server that did not answer. */
export const RETRY_MS = 15_000;
/** A check that has no answer by then counts as no answer. */
export const CHECK_TIMEOUT_MS = 5_000;

/** The screens that work from downloads alone, kept on the device with their strings. */
export const OFFLINE_SCREENS = [
  'library',
  'album/:id',
  'artist/:id',
  'playlist/:id',
  'downloads',
  'queue',
  'now-playing',
  'settings',
];

/**
 * Does the server answer? Its ping must say OK: a proxy's 502 for a stopped server is no answer.
 * The check needs no token and reads nothing.
 */
export async function serverAnswers(url: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  try {
    const response = await fetch(`${url}/System/Ping`, {
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

let checking: Promise<void> | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;

/** Check the server now (one check at a time); while it does not answer, check again later. */
export function check(): Promise<void> {
  startWatch();
  if (retry) clearTimeout(retry);
  retry = undefined;
  const { session } = sessionStore.get();
  if (offlineStore.get().manual || !session) return Promise.resolve();
  checking ??= serverAnswers(session.server.url)
    .then((answers) => {
      if (answers) noteServerAnswered();
      else offlineStore.set((s) => ({ ...s, unreachable: true }));
    })
    .finally(() => {
      checking = null;
      const state = offlineStore.get();
      if (state.unreachable && !state.manual) retry = setTimeout(() => void check(), RETRY_MS);
    });
  return checking;
}

let watching = false;

/** Start following the offline state: check while unreachable, keep the screens on the device. */
export function startWatch(): void {
  if (watching) return;
  watching = true;
  offlineStore.subscribe((state) => {
    if (state.unreachable && !state.manual && !retry && !checking) void check();
  });
  if (offlineStore.get().unreachable) void check();
  if (isOffline()) void keepOffline();
}

/** For tests: stop checking and forget the state. */
export function resetWatchForTests(): void {
  if (retry) clearTimeout(retry);
  retry = undefined;
  checking = null;
  watching = false;
}

/**
 * Load the screens that work offline, with their strings and the banner, then ask the service
 * worker to keep the page and every script, style and catalog this page has loaded. A screen that
 * cannot load (already offline and not kept) is left out.
 */
export async function keepOffline(): Promise<void> {
  // Only a built copy has the worker (`sw.ts`); without one there is nothing to keep files in.
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
  const registration = await navigator.serviceWorker.ready;
  const children = routes[0]?.children ?? [];
  const loads: Promise<unknown>[] = children
    .filter((route) => route.path && OFFLINE_SCREENS.includes(route.path))
    .flatMap((route) => (typeof route.lazy === 'function' ? [route.lazy()] : []));
  loads.push(withStrings(() => import('../components/OfflineBanner'), ['downloads'])());
  await Promise.allSettled(loads);
  registration.active?.postMessage({ type: 'keep', urls: ['/', ...loadedAssets()] });
}

/** Every file under /assets/ this page has loaded so far. */
export function loadedAssets(): string[] {
  const urls = new Set<string>();
  const add = (href: string | null | undefined) => {
    if (!href) return;
    try {
      const url = new URL(href, location.href);
      if (url.origin === location.origin && url.pathname.startsWith('/assets/'))
        urls.add(url.pathname);
    } catch {
      /* not a URL */
    }
  };
  for (const entry of performance.getEntriesByType('resource')) add(entry.name);
  document.querySelectorAll<HTMLScriptElement>('script[src]').forEach((el) => add(el.src));
  document.querySelectorAll<HTMLLinkElement>('link[href]').forEach((el) => add(el.href));
  return [...urls];
}
