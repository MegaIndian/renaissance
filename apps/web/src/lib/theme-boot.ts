/**
 * The chosen theme (F74), applied before the first paint so it does not flash the default. Reads
 * the resolved variables that `themes.ts` stored and rebuilds the stylesheet with `themeCss`, which
 * refuses anything that is not a plain token value. Everything else about themes loads with Settings.
 */
import { themeCss } from '@renaissance/core/themes/css';

export const appliedThemeKey = 'renaissance.theme';
const styleId = 'renaissance-theme';

/** Puts a theme's variables on the page, or removes the theme when `vars` is null or unsafe. */
export function applyThemeVars(vars: unknown): boolean {
  const existing = document.getElementById(styleId);
  const css = themeCss(vars);
  if (!css) {
    existing?.remove();
    return false;
  }
  const style = existing ?? document.head.appendChild(document.createElement('style'));
  style.id = styleId;
  style.textContent = css;
  return true;
}

/** The stored theme, or the default when there is none or it does not read back. */
export function applyStoredTheme(): void {
  try {
    const raw = localStorage.getItem(appliedThemeKey);
    applyThemeVars(raw ? JSON.parse(raw) : null);
  } catch {
    applyThemeVars(null);
  }
}
