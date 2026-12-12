/**
 * Settings (F67 subset, F84): core's schema, kept in the app's key-value store and parsed on the way
 * back in, so a corrupt or old value falls back to the defaults. Each family profile keeps its own
 * (F73): `setSettingsScope` names the profile whose settings are read and written; before any
 * profile is known (first launch, signed out) the device's own key is used.
 */
import { createStore, defaultSettings, parseSettings } from '@renaissance/core';
import type { Settings } from '@renaissance/core';

import { getItem, removeItem, setItem } from './kv';

const STORAGE_KEY = 'renaissance.settings';

let scope: string | null = null;

export function settingsKey(profile: string | null): string {
  return profile ? `${STORAGE_KEY}.profile.${profile}` : STORAGE_KEY;
}

function read(): Settings {
  try {
    const raw = getItem(settingsKey(scope));
    return raw ? parseSettings(JSON.parse(raw)) : defaultSettings;
  } catch {
    return defaultSettings;
  }
}

export const settingsStore = createStore<Settings>(defaultSettings);

/** Read the stored settings once the key-value store is hydrated. */
export function loadSettings(): void {
  settingsStore.set(read());
}

/** Read and write this profile's settings from now on (null: the device's). */
export function setSettingsScope(profile: string | null): void {
  if (profile === scope) return;
  scope = profile;
  settingsStore.set(read());
}

/** Forget a removed profile's settings. */
export function forgetSettings(profile: string): void {
  removeItem(settingsKey(profile));
}

export function updateSettings(patch: Partial<Settings>): void {
  settingsStore.set((s) => parseSettings({ ...s, ...patch }));
}

settingsStore.subscribe((settings) => {
  setItem(settingsKey(scope), JSON.stringify(settings));
});
