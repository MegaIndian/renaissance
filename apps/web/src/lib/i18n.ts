import { addCatalog, createI18n, hasCatalog, isLanguage } from '@renaissance/core/i18n';
import type { Language, Namespace, Strings } from '@renaissance/core/i18n';
import { use } from 'react';

import { OfflineError } from './lazy';
import { swallow } from './log';
import { toast } from './toast';

const STORAGE_KEY = 'renaissance.language';

/**
 * The language for this visit: `?lang=` in the URL (used by screenshots and e2e), then the stored
 * choice, then the browser. Exported so the test can drive it.
 */
export function detectLanguage(
  search: string = window.location.search,
  stored: string | null = safeGet(STORAGE_KEY),
  browser: string = navigator.language,
): Language {
  const fromUrl = new URLSearchParams(search).get('lang');
  if (fromUrl && isLanguage(fromUrl)) return fromUrl;
  if (stored && isLanguage(stored)) return stored;
  const fromBrowser = browser.split('-')[0] ?? 'en';
  return isLanguage(fromBrowser) ? fromBrowser : 'en';
}

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * One instance, initialised once by core with English `shell` built in; React reads it through
 * I18nextProvider in main.tsx. Every other namespace is a small JSON file, fetched with the screen
 * that shows it (`withStrings`, `useStrings`); Gujarati's `shell` is fetched before the first paint
 * when it is the chosen language (`i18nReady`), and a switch fetches Gujarati for every namespace
 * already in use before anything changes.
 */
export const i18n = createI18n(detectLanguage());
applyLanguage(i18n.language);

/** Where the build put the catalogs (vite.config.ts, `i18nCatalogs`). */
declare const __CATALOG_BASE__: string;

/**
 * One namespace of one language: a small JSON file next to the scripts, kept on the device by the
 * service worker like them.
 */
export function fetchCatalog(language: Language, namespace: Namespace): Promise<Strings> {
  return fetch(`${__CATALOG_BASE__}${language}/${namespace}.json`).then((response) => {
    if (!response.ok) throw new Error(`${language}/${namespace}: HTTP ${response.status}`);
    return response.json() as Promise<Strings>;
  });
}

/** Where the strings come from; a test may swap `load` to hold a namespace back or fail it. */
export const catalogSource = { load: fetchCatalog };

/** Namespaces some screen has asked for: a language switch brings all of them, then shows. */
const wanted = new Set<Namespace>(['shell']);
const loading = new Map<string, Promise<void>>();

function current(): Language {
  return isLanguage(i18n.language) ? i18n.language : 'en';
}

/** Resolves once this namespace of this language is in the instance. English `shell` always is. */
export function ensureCatalog(language: Language, namespace: Namespace): Promise<void> {
  if (hasCatalog(i18n, language, namespace)) return Promise.resolve();
  const id = `${language}|${namespace}`;
  let pending = loading.get(id);
  if (!pending) {
    pending = catalogSource
      .load(language, namespace)
      .then((strings) => addCatalog(i18n, language, namespace, strings))
      .finally(() => loading.delete(id));
    loading.set(id, pending);
  }
  return pending;
}

/** True when every one of these namespaces is in, in the language shown now. */
export function hasStrings(list: readonly Namespace[], language: Language = current()): boolean {
  return list.every((ns) => hasCatalog(i18n, language, ns));
}

/**
 * Fetch these namespaces in the language shown now (a screen's strings, with its chunk). They are
 * remembered, so a later language switch brings them too.
 */
export function loadStrings(list: readonly Namespace[]): Promise<void> {
  for (const ns of list) wanted.add(ns);
  const language = current();
  return Promise.all(list.map((ns) => ensureCatalog(language, ns))).then(() => undefined);
}

/**
 * A lazy module that arrives with its strings: the chunk and its namespaces load side by side, and
 * the module resolves once both are in. A route's screen therefore renders with its words from the
 * first frame, and the router keeps the screen before it until then (no fallback shows).
 */
export function withStrings<M>(
  load: () => Promise<M>,
  list: readonly Namespace[],
): () => Promise<M> {
  return () => Promise.all([load(), loadStrings(list)]).then(([module]) => module);
}

const suspended = new Map<string, Promise<void>>();

/**
 * For a screen that is in the shell's code but keeps its strings in its own namespace (Home): the
 * component suspends until they are in. The Suspense around the screen shows nothing visible, and
 * the frame and the player around it do not wait. Offline, the failure is an `OfflineError`, as for
 * a route's chunk, so the error page retries when the connection returns.
 */
export function useStrings(list: readonly Namespace[]): void {
  const language = current();
  if (hasStrings(list, language)) return;
  const id = `${language}|${list.join(',')}`;
  let pending = suspended.get(id);
  if (!pending) {
    pending = loadStrings(list).catch((error: unknown) => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new OfflineError(error);
      }
      throw error;
    });
    suspended.set(id, pending);
    void pending.then(
      () => suspended.delete(id),
      () => suspended.delete(id),
    );
  }
  use(pending);
}

/** main.tsx renders after this, so a Gujarati visit never flashes English. */
export const i18nReady: Promise<void> = ensureCatalog(current(), 'shell').catch(
  swallow('catalog load failed'),
);

/** `html lang` follows the active language from the first paint (design F, functionality G). */
export function applyLanguage(language: string): void {
  document.documentElement.lang = language;
}

function store(language: string | null): void {
  try {
    if (language) localStorage.setItem(STORAGE_KEY, language);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* private window: the choice lasts the session */
  }
}

/**
 * Switch the language. `html lang`, the strings and the stored choice change together, once the
 * strings of every namespace in use are in (at once when they already are), so a screen reader
 * never speaks English under a Gujarati `lang`. Resolves `true` when the strings are shown; when a
 * catalog cannot be fetched (offline on a first switch, a stale deploy), everything stays as it was,
 * one toast says so, and it resolves `false`. It never rejects.
 */
export function setLanguage(language: Language): Promise<boolean> {
  const show = (): void => {
    store(language);
    applyLanguage(language);
    void i18n.changeLanguage(language);
  };
  const list = [...wanted];
  if (hasStrings(list, language)) {
    show();
    return Promise.resolve(true);
  }
  return Promise.all(list.map((ns) => ensureCatalog(language, ns))).then(
    () => {
      show();
      return true;
    },
    () => {
      toast(i18n.t('error.failed'), { tone: 'danger' });
      return false;
    },
  );
}
