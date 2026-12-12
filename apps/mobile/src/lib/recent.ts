import { createStore, rememberSearch } from '@renaissance/core';

import { getItem, removeItem, setItem } from './kv';

const KEY = 'renaissance.recentSearches';

let scope: string | null = null;

/** Each family profile keeps its own recent searches (F73); null is the device's list. */
export function recentKey(profile: string | null): string {
  return profile ? `${KEY}.profile.${profile}` : KEY;
}

/** Recent searches (F11), newest first, kept on this device. */
export const recentSearchesStore = createStore<string[]>([]);

export function loadRecent(): void {
  try {
    const parsed: unknown = JSON.parse(getItem(recentKey(scope)) ?? '[]');
    recentSearchesStore.set(
      Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [],
    );
  } catch {
    recentSearchesStore.set([]);
  }
}

/** Read and write this profile's recent searches from now on (null: the device's). */
export function setRecentScope(profile: string | null): void {
  if (profile === scope) return;
  scope = profile;
  loadRecent();
}

export function forgetRecent(profile: string): void {
  removeItem(recentKey(profile));
}

recentSearchesStore.subscribe((list) => setItem(recentKey(scope), JSON.stringify(list)));

export function rememberRecent(term: string): void {
  recentSearchesStore.set((list) => rememberSearch(list, term));
}

export function clearRecent(): void {
  recentSearchesStore.set([]);
}
