import { builtInThemes, resolveTheme } from '@renaissance/core/themes';
import { beforeEach, describe, expect, it } from 'vitest';

import { appliedThemeKey, applyStoredTheme, applyThemeVars } from './theme-boot';
import {
  applyTheme,
  cancelPreview,
  deleteTheme,
  importTheme,
  previewTheme,
  resyncTheme,
  themesStore,
} from './themes';

const style = () => document.getElementById('renaissance-theme');
const stored = () => JSON.parse(localStorage.getItem('renaissance.themes') ?? 'null') as unknown;
const mine = JSON.stringify({ format: 1, name: 'Mine', dark: { background: '#101010' } });

describe('themes on this device', () => {
  beforeEach(() => {
    themesStore.set({ active: 'default', custom: [], previewing: null });
    applyThemeVars(null);
  });

  it('previews without storing, and cancel puts the theme in use back', () => {
    previewTheme('high-contrast');
    expect(style()?.textContent).toContain('--background:#000000;');
    expect(themesStore.get().previewing).toBe('high-contrast');
    expect(localStorage.getItem(appliedThemeKey)).toBeNull();
    cancelPreview();
    expect(style()).toBeNull();
    expect(themesStore.get()).toMatchObject({ active: 'default', previewing: null });
  });

  it('applies, stores the resolved variables for the next start, and undoes to the previous', () => {
    previewTheme('warm');
    const previous = applyTheme('warm');
    expect(previous).toBe('default');
    expect(JSON.parse(localStorage.getItem(appliedThemeKey) ?? 'null')).toEqual(
      resolveTheme(builtInThemes.find((t) => t.id === 'warm')!),
    );
    expect(stored()).toEqual({ active: 'warm', custom: [] });
    // A new page load: the boot applier rebuilds the sheet from storage alone.
    applyThemeVars(null);
    applyStoredTheme();
    expect(style()?.textContent).toContain('--radius:16px;');
    applyTheme(previous);
    expect(localStorage.getItem(appliedThemeKey)).toBeNull();
    expect(style()).toBeNull();
  });

  it('the boot applier ignores tampered or unreadable storage', () => {
    localStorage.setItem(
      appliedThemeKey,
      JSON.stringify({
        ...resolveTheme(builtInThemes[1]!),
        base: { '--font-sans': 'x}body{background:url(https://evil.example)' },
      }),
    );
    applyStoredTheme();
    expect(style()).toBeNull();
    localStorage.setItem(appliedThemeKey, '{not json');
    applyStoredTheme();
    expect(style()).toBeNull();
  });

  it('imports a valid theme, previews it, and refuses one under AA with the reason', () => {
    const result = importTheme(mine);
    expect(result.ok).toBe(true);
    expect(themesStore.get().custom.map((t) => t.id)).toEqual(['custom-mine']);
    expect(themesStore.get().previewing).toBe('custom-mine');
    expect(style()?.textContent).toContain('--background:#101010;');

    const refused = importTheme(
      JSON.stringify({ format: 1, name: 'Grey', dark: { foreground: '#333333' } }),
    );
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.problems[0]).toMatchObject({
      kind: 'contrast',
      variant: 'dark',
      foreground: 'foreground',
      background: 'background',
    });
    expect(themesStore.get().custom).toHaveLength(1);
  });

  it('deletes an imported theme in use, falls back to the default, and undo restores both', () => {
    importTheme(mine);
    applyTheme('custom-mine');
    const undo = deleteTheme('custom-mine');
    expect(themesStore.get()).toMatchObject({ active: 'default', custom: [] });
    expect(style()).toBeNull();
    undo();
    expect(themesStore.get().active).toBe('custom-mine');
    expect(style()?.textContent).toContain('#101010');
    expect(deleteTheme('warm')).toBeTypeOf('function');
    expect(themesStore.get().custom).toHaveLength(1);
  });

  it('undo of a delete does not replace a theme chosen after it', () => {
    importTheme(mine);
    applyTheme('custom-mine');
    const undo = deleteTheme('custom-mine');
    applyTheme('high-contrast');
    undo();
    expect(themesStore.get().active).toBe('high-contrast');
    expect(themesStore.get().custom.map((t) => t.id)).toEqual(['custom-mine']);
  });

  it('resync drops a stored copy the list no longer backs, and re-resolves one it does', () => {
    localStorage.setItem(appliedThemeKey, JSON.stringify(resolveTheme(builtInThemes[1]!)));
    applyStoredTheme();
    expect(style()).not.toBeNull();
    resyncTheme();
    expect(localStorage.getItem(appliedThemeKey)).toBeNull();
    expect(style()).toBeNull();

    themesStore.set({ active: 'warm', custom: [], previewing: null });
    const stale = { ...resolveTheme(builtInThemes[2]!), base: { '--radius': '1px' } };
    localStorage.setItem(appliedThemeKey, JSON.stringify(stale));
    resyncTheme();
    expect(localStorage.getItem(appliedThemeKey)).toContain('"--radius":"16px"');
  });

  it('follows a change another tab made to the list', () => {
    localStorage.setItem(
      'renaissance.themes',
      JSON.stringify({ active: 'warm', custom: [{ id: 'custom-mine', ...JSON.parse(mine) }] }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'renaissance.themes' }));
    expect(themesStore.get().active).toBe('warm');
    expect(themesStore.get().custom.map((t) => t.id)).toEqual(['custom-mine']);
    expect(style()?.textContent).toContain('--radius:16px;');
  });
});
