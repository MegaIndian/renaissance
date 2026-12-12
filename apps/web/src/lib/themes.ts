/**
 * Themes on this device (F74): the built-ins plus imported ones, the theme in use, and a preview that
 * changes the page without storing anything until it is applied. Kept per device in localStorage;
 * the resolved variables go to `appliedThemeKey` for the startup applier (theme-boot.ts).
 */
import { createStore } from '@renaissance/core';
import {
  builtInThemes,
  defaultThemeId,
  newThemeId,
  parseThemeText,
  resolveTheme,
  validateTheme,
} from '@renaissance/core/themes';
import type { Theme, ThemeProblem } from '@renaissance/core/themes';

import { appliedThemeKey, applyStoredTheme, applyThemeVars } from './theme-boot';

const storageKey = 'renaissance.themes';

export interface ThemesState {
  /** The theme in use. */
  active: string;
  /** Imported themes, validated again whenever they are read back. */
  custom: Theme[];
  /** The theme on screen while previewing, or null when the page shows `active`. */
  previewing: string | null;
}

function read(): ThemesState {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as {
      active?: unknown;
      custom?: unknown;
    } | null;
    const custom: Theme[] = [];
    for (const item of Array.isArray(raw?.custom) ? raw.custom : []) {
      const { id, ...file } = (item ?? {}) as { id?: unknown };
      const result = validateTheme(file);
      if (result.ok && typeof id === 'string' && id.startsWith('custom-'))
        custom.push({ ...result.theme, id });
    }
    const active = typeof raw?.active === 'string' ? raw.active : defaultThemeId;
    const known = [...builtInThemes, ...custom].some((t) => t.id === active);
    return { active: known ? active : defaultThemeId, custom, previewing: null };
  } catch {
    return { active: defaultThemeId, custom: [], previewing: null };
  }
}

export const themesStore = createStore<ThemesState>(read());

export function allThemes(state: ThemesState = themesStore.get()): readonly Theme[] {
  return [...builtInThemes, ...state.custom];
}

export function findTheme(id: string, state: ThemesState = themesStore.get()): Theme | undefined {
  return allThemes(state).find((t) => t.id === id);
}

function persist(state: ThemesState): void {
  const theme = findTheme(state.active, state);
  try {
    // The page's copy first: if the list then fails to save, the next start re-syncs from it.
    if (!theme || theme.id === defaultThemeId) localStorage.removeItem(appliedThemeKey);
    else localStorage.setItem(appliedThemeKey, JSON.stringify(resolveTheme(theme)));
    localStorage.setItem(
      storageKey,
      JSON.stringify({ active: state.active, custom: state.custom }),
    );
  } catch {
    /* private window: the theme lasts the visit */
  }
}

function show(id: string): void {
  const theme = findTheme(id);
  applyThemeVars(theme && theme.id !== defaultThemeId ? resolveTheme(theme) : null);
}

/** Shows a theme on the page without choosing it; `cancelPreview` or `applyTheme` ends it. */
export function previewTheme(id: string): void {
  const state = themesStore.get();
  if (!findTheme(id, state)) return;
  if (id === state.active) {
    cancelPreview();
    return;
  }
  show(id);
  themesStore.set({ ...state, previewing: id });
}

/** Back to the theme in use. */
export function cancelPreview(): void {
  const state = themesStore.get();
  if (state.previewing === null) return;
  themesStore.set({ ...state, previewing: null });
  show(state.active);
}

/** Chooses a theme; returns the id that was in use, for the undo. */
export function applyTheme(id: string): string {
  const state = themesStore.get();
  const previous = state.active;
  if (!findTheme(id, state)) return previous;
  const next = { ...state, active: id, previewing: null };
  themesStore.set(next);
  persist(next);
  applyStoredTheme();
  // Without storage the stored copy is not there; show the choice for this visit anyway.
  show(id);
  return previous;
}

export type ImportResult = { ok: true; theme: Theme } | { ok: false; problems: ThemeProblem[] };

/** Validates and keeps a theme from a file or pasted text, then previews it. */
export function importTheme(text: string): ImportResult {
  const result = parseThemeText(text);
  if (!result.ok) return result;
  const state = themesStore.get();
  const theme: Theme = {
    ...result.theme,
    id: newThemeId(
      result.theme.name,
      allThemes(state).map((t) => t.id),
    ),
  };
  const next = { ...state, custom: [...state.custom, theme] };
  themesStore.set(next);
  persist(next);
  previewTheme(theme.id);
  return { ok: true, theme };
}

/** Removes an imported theme (the default takes over if it was in use); returns the undo. */
export function deleteTheme(id: string): () => void {
  const state = themesStore.get();
  const index = state.custom.findIndex((t) => t.id === id);
  const theme = state.custom[index];
  if (!theme) return () => undefined;
  const wasActive = state.active === id;
  const next: ThemesState = {
    active: wasActive ? defaultThemeId : state.active,
    custom: state.custom.filter((t) => t.id !== id),
    previewing: state.previewing === id ? null : state.previewing,
  };
  themesStore.set(next);
  persist(next);
  show(next.previewing ?? next.active);
  return () => {
    const now = themesStore.get();
    if (now.custom.some((t) => t.id === id)) return;
    const custom = [...now.custom];
    custom.splice(Math.min(index, custom.length), 0, theme);
    // Back in use only if nothing was chosen since the delete put the default in.
    const back = wasActive && now.active === defaultThemeId;
    const restored = { ...now, custom, active: back ? id : now.active };
    themesStore.set(restored);
    persist(restored);
    show(restored.previewing ?? restored.active);
  };
}

/**
 * Brings the page's stored copy in line with the list: it is resolved again from the current
 * defaults and built-ins (a release may change either), and dropped when the theme in use no longer
 * reads back. Runs when this module loads, which `theme-boot.ts` starts shortly after a themed start.
 */
export function resyncTheme(): void {
  const state = themesStore.get();
  persist(state);
  show(state.previewing ?? state.active);
}

resyncTheme();

// Another tab changed the list or the choice: follow it, so a write here cannot drop its imports.
if (typeof window !== 'undefined')
  window.addEventListener('storage', (event) => {
    if (event.key !== storageKey) return;
    themesStore.set(read());
    show(themesStore.get().active);
  });
