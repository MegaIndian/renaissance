/**
 * Shared message catalogs. Both apps call `createI18n` and bind their own React layer.
 * English and Gujarati ship in v1 (F66). Figures and names stay in Latin letters in both.
 *
 * Each language is split into i18next namespaces, one file per screen under `locales/<lng>/`, so web
 * loads a screen's strings with the screen and only `shell` with the page. Keys keep their full path
 * (`library.tracksCount`) whichever file holds them: `t()` looks in `shell` first, then every other
 * namespace (`fallbackNS`), so call sites never name a namespace. A key lives in exactly one file
 * (tested). Mobile bundles every namespace.
 */
import i18next from 'i18next';
import type { i18n as I18n } from 'i18next';

import enShell from './locales/en/shell.json';
import enHome from './locales/en/home.json';
import enLibrary from './locales/en/library.json';
import enTracks from './locales/en/tracks.json';
import enAlbum from './locales/en/album.json';
import enArtist from './locales/en/artist.json';
import enFavorites from './locales/en/favorites.json';
import enPlaylist from './locales/en/playlist.json';
import enQueue from './locales/en/queue.json';
import enSearch from './locales/en/search.json';
import enNowPlaying from './locales/en/nowPlaying.json';
import enMood from './locales/en/mood.json';
import enSettings from './locales/en/settings.json';
import enDiscover from './locales/en/discover.json';
import enRequests from './locales/en/requests.json';
import enSignIn from './locales/en/signIn.json';
import enImport from './locales/en/import.json';
import guShell from './locales/gu/shell.json';
import guHome from './locales/gu/home.json';
import guLibrary from './locales/gu/library.json';
import guTracks from './locales/gu/tracks.json';
import guAlbum from './locales/gu/album.json';
import guArtist from './locales/gu/artist.json';
import guFavorites from './locales/gu/favorites.json';
import guPlaylist from './locales/gu/playlist.json';
import guQueue from './locales/gu/queue.json';
import guSearch from './locales/gu/search.json';
import guNowPlaying from './locales/gu/nowPlaying.json';
import guMood from './locales/gu/mood.json';
import guSettings from './locales/gu/settings.json';
import guDiscover from './locales/gu/discover.json';
import guRequests from './locales/gu/requests.json';
import guSignIn from './locales/gu/signIn.json';
import guImport from './locales/gu/import.json';

export const supportedLanguages = ['en', 'gu'] as const;
export type Language = (typeof supportedLanguages)[number];

/**
 * The namespaces, one per screen or shared piece of a screen. `shell` holds what the app frame
 * (sidebar, tab bar, player bar, Ask bar, toasts, errors) shows before any screen loads.
 */
export const namespaces = [
  'shell',
  'home',
  'library',
  'tracks',
  'album',
  'artist',
  'favorites',
  'playlist',
  'queue',
  'search',
  'nowPlaying',
  'mood',
  'settings',
  'discover',
  'requests',
  'signIn',
  'import',
] as const;
export type Namespace = (typeof namespaces)[number];

/** One namespace's strings: nested groups of messages. */
export interface Strings {
  readonly [key: string]: string | Strings;
}

/** One language's strings, every namespace; `gu` has the same keys in the same files (tested). */
export type Catalog = Record<Namespace, Strings>;

/** Every catalog, for a platform that bundles them all (mobile) and for the key-set tests. */
export const catalogs: Record<Language, Catalog> = {
  en: {
    shell: enShell,
    home: enHome,
    library: enLibrary,
    tracks: enTracks,
    album: enAlbum,
    artist: enArtist,
    favorites: enFavorites,
    playlist: enPlaylist,
    queue: enQueue,
    search: enSearch,
    nowPlaying: enNowPlaying,
    mood: enMood,
    settings: enSettings,
    discover: enDiscover,
    requests: enRequests,
    signIn: enSignIn,
    import: enImport,
  },
  gu: {
    shell: guShell,
    home: guHome,
    library: guLibrary,
    tracks: guTracks,
    album: guAlbum,
    artist: guArtist,
    favorites: guFavorites,
    playlist: guPlaylist,
    queue: guQueue,
    search: guSearch,
    nowPlaying: guNowPlaying,
    mood: guMood,
    settings: guSettings,
    discover: guDiscover,
    requests: guRequests,
    signIn: guSignIn,
    // Spotify import (F58). Gujarati that wants a native speaker's ear: "હરોળ" / "હરોળો" for a CSV
    // row (`import.skipped`), "સરખામણી" / "સરખાવ્યાં" for matching (`import.progress`,
    // `import.matching`), "ટૂંક સમયમાં" ("soon") for `import.comingNext`, "તપાસવાનાં" / "તપાસેલાં" for
    // To check / Checked (`import.group.uncertain`, `import.checked`).
    // Spotify sign-in (F59, `import.spotifySignIn`): "મનપસંદ કરો" for favourite as a verb
    // (`favorite`, `favorited`), "સહયોગી" for a playlist collaborator (`othersBody`), and the
    // dashboard's English names (Create app, Redirect URIs, User Management) kept as Spotify shows them.
    import: guImport,
  },
};

export function isLanguage(value: string): value is Language {
  return (supportedLanguages as readonly string[]).includes(value);
}

export function isNamespace(value: string): value is Namespace {
  return (namespaces as readonly string[]).includes(value);
}

/**
 * An i18next instance with English `shell` built in. Other namespaces and languages come through
 * `catalogs` here or `addCatalog` later, so a platform can keep them out of its first load (web
 * fetches a screen's strings with the screen, and Gujarati's when it is the chosen language).
 */
export function createI18n(
  language: Language = 'en',
  options: { catalogs?: Partial<Record<Language, Partial<Catalog>>> } = {},
): I18n {
  const instance = i18next.createInstance();
  const resources: Record<string, Partial<Catalog>> = { en: { shell: enShell } };
  for (const [lng, catalog] of Object.entries(options.catalogs ?? {})) {
    if (catalog) resources[lng] = { ...resources[lng], ...catalog };
  }
  void instance.init({
    lng: language,
    fallbackLng: 'en',
    resources,
    ns: ['shell'],
    defaultNS: 'shell',
    fallbackNS: namespaces.filter((ns) => ns !== 'shell'),
    // Counts are written `{{count, number}}` in the catalogs: i18next's built-in formatter prints
    // them with `Intl.NumberFormat` for the active language ("20,000"; "20,00,000" in Gujarati,
    // Latin digits in both). Years and status codes stay plain `{{year}}`.
    interpolation: { escapeValue: false },
    initAsync: false,
  });
  return instance;
}

/** Add one namespace of one language to a running instance (fetched after the first paint). */
export function addCatalog(
  instance: I18n,
  language: Language,
  namespace: Namespace,
  strings: Strings,
): void {
  instance.addResourceBundle(language, namespace, strings, true, true);
}

export function hasCatalog(instance: I18n, language: Language, namespace: Namespace): boolean {
  return instance.hasResourceBundle(language, namespace);
}
