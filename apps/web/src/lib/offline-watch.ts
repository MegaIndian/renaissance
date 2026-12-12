/**
 * Offline mode's own chunk (Q19, F36): checks whether the media server answers, again every
 * `RETRY_MS` while it does not, and keeps the screens that work offline on the device, so a reload
 * without a connection opens them from the service worker (`public/sw.js`).
 */
import { namespaces, supportedLanguages } from '@renaissance/core/i18n';

import { routes } from '../router';
import { withStrings } from './i18n';
import { answerCount, isOffline, noteServerAnswered, offlineStore } from './offline';
import { NO_SERVER, sessionStore } from './session';

/** Between two checks of a server that did not answer. */
export const RETRY_MS = 15_000;
/** A check that has no answer by then counts as no answer. */
export const CHECK_TIMEOUT_MS = 5_000;

/**
 * The screens that work without the server (from downloads, or the library on this device, as Search
 * and Favourites do), kept on the device with their strings.
 */
export const OFFLINE_SCREENS = [
  'library',
  'album/:id',
  'artist/:id',
  'playlist/:id',
  'downloads',
  'favorites',
  'search',
  'queue',
  'now-playing',
  'settings',
];

/** Where the build put the catalogs (vite.config.ts, `i18nCatalogs`). */
declare const __CATALOG_BASE__: string;

/**
 * Every catalog in every language. Home is in the shell but keeps its strings in `home`, and a
 * screen opened offline in the other language needs that language's files: all of them are small,
 * so all are kept.
 */
export function catalogUrls(): string[] {
  return supportedLanguages.flatMap((language) =>
    namespaces.map((ns) => `${__CATALOG_BASE__}${language}/${ns}.json`),
  );
}

/**
 * Does the server answer? Asked the way the app's own requests are (CORS, the browser's default
 * credentials), so whatever lets those through lets this through. Any answer but a proxy's
 * 502 or 504 for a server behind it that is gone counts. The check needs no token and reads nothing.
 */
export async function serverAnswers(url: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  try {
    const response = await fetch(`${url}/System/Ping`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    return !NO_SERVER.has(response.status);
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
  const before = answerCount();
  checking ??= serverAnswers(session.server.url)
    .then((answers) => {
      // A busy server that answered another request meanwhile is there, whatever the ping did.
      if (answers || answerCount() !== before) noteServerAnswered();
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
let stops: (() => void)[] = [];

/** Start following the offline state: check while unreachable, keep the screens on the device. */
export function startWatch(): void {
  if (watching) return;
  watching = true;
  const again = (): void => {
    const state = offlineStore.get();
    if (state.unreachable && !state.manual && !retry && !checking) void check();
  };
  // A check before the session was read had no server to ask.
  stops = [offlineStore.subscribe(again), sessionStore.subscribe(again)];
  if (offlineStore.get().unreachable) void check();
  if (isOffline()) void keepOffline();
}

/** For tests: stop checking and forget the state. */
export function resetWatchForTests(): void {
  if (retry) clearTimeout(retry);
  retry = undefined;
  checking = null;
  watching = false;
  for (const stop of stops) stop();
  stops = [];
}

/**
 * Load the screens that work offline, with their strings and the banner, then ask the service
 * worker to keep the page, every script and style this page has loaded, and every catalog. A screen that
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
  registration.active?.postMessage({
    type: 'keep',
    urls: ['/', ...loadedAssets(), ...catalogUrls()],
  });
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
