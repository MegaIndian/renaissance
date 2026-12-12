/**
 * Themes (F74): the format, the built-ins, validation with the reasons a theme is refused, and the
 * resolved custom properties. The startup applier is `./css` only, so the shell stays small.
 */
import {
  colors,
  contrastRatio,
  controlPairs,
  radius,
  simpleModeScale,
  textPairs,
} from '@renaissance/design';
import type { ColorToken, Theme as Variant } from '@renaissance/design';

import { themeCss } from './css';
import type { ThemeVars } from './css';
import { ThemeFile, maxThemeSize, themeCorners, themeDensities, themeFonts } from './schema';
import type { Theme } from './schema';

export * from './schema';
export * from './builtins';
export { themeCss };
export type { ThemeVars };

/** Why a theme was refused; the screen words each one. */
export type ThemeProblem =
  | { kind: 'tooLarge' }
  | { kind: 'json' }
  | { kind: 'unknownKey'; path: string }
  | { kind: 'badColor'; path: string }
  | { kind: 'badValue'; path: string }
  | {
      kind: 'contrast';
      variant: Variant;
      foreground: ColorToken;
      background: ColorToken;
      ratio: number;
      minimum: number;
    };

export type ThemeResult = { ok: true; theme: ThemeFile } | { ok: false; problems: ThemeProblem[] };

function kebab(name: string): string {
  return name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

/** The theme's full palette for one variant: its colours over the default theme's. */
export function themePalette(theme: ThemeFile, variant: Variant): Record<ColorToken, string> {
  return { ...colors[variant], ...theme[variant] } as Record<ColorToken, string>;
}

/**
 * Every text and control pair the app draws (contrast.ts in the design package), measured on the
 * theme's palettes. Text must reach 4.5:1 and control edges 3:1 (WCAG 2.x AA); each miss is listed.
 */
export function checkThemeContrast(theme: ThemeFile): ThemeProblem[] {
  const problems: ThemeProblem[] = [];
  for (const variant of ['dark', 'light'] as const) {
    const palette = themePalette(theme, variant);
    for (const pair of [...textPairs, ...controlPairs]) {
      const ratio = contrastRatio(palette[pair.foreground], palette[pair.background]);
      if (ratio < pair.minimum)
        problems.push({
          kind: 'contrast',
          variant,
          foreground: pair.foreground,
          background: pair.background,
          ratio,
          minimum: pair.minimum,
        });
    }
  }
  return problems;
}

/** Schema then contrast; a theme is accepted only when both pass. */
export function validateTheme(raw: unknown): ThemeResult {
  const parsed = ThemeFile.safeParse(raw);
  if (!parsed.success) {
    const problems: ThemeProblem[] = [];
    for (const issue of parsed.error.issues) {
      const path = issue.path.map(String).join('.');
      if (issue.code === 'unrecognized_keys')
        for (const key of issue.keys)
          problems.push({ kind: 'unknownKey', path: path ? `${path}.${key}` : key });
      else if (issue.code === 'invalid_format' && /^(dark|light)\./.test(path))
        problems.push({ kind: 'badColor', path });
      else problems.push({ kind: 'badValue', path: path || '(theme)' });
    }
    return { ok: false, problems };
  }
  const contrast = checkThemeContrast(parsed.data);
  return contrast.length ? { ok: false, problems: contrast } : { ok: true, theme: parsed.data };
}

/** Pasted or file text to a validated theme; ids and the built-in flag are dropped on the way in. */
export function parseThemeText(text: string): ThemeResult {
  if (text.length > maxThemeSize) return { ok: false, problems: [{ kind: 'tooLarge' }] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, problems: [{ kind: 'json' }] };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const { id: _id, builtIn: _builtIn, ...rest } = raw as Record<string, unknown>;
    raw = rest;
  }
  return validateTheme(raw);
}

/** The theme as a file: the format's fields only, two-space JSON. */
export function exportTheme(theme: ThemeFile): string {
  const { id: _id, builtIn: _builtIn, ...file } = theme as Theme;
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** The custom properties a theme sets, every variable filled (defaults where the theme is silent). */
export function resolveTheme(theme: ThemeFile): ThemeVars {
  const corners = themeCorners[theme.corners ?? 'standard'];
  const variables = (variant: Variant) => {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(themePalette(theme, variant)))
      out[`--${kebab(name)}`] = value;
    return out;
  };
  return {
    base: {
      '--radius': `${corners.md}px`,
      '--radius-sm': `${corners.sm}px`,
      '--radius-lg': `${corners.lg}px`,
      '--radius-pill': `${radius.pill}px`,
      '--font-sans': themeFonts[theme.font ?? 'system'],
    },
    dark: variables('dark'),
    light: variables('light'),
    scale: themeDensities[theme.density ?? 'standard'],
  };
}

/** The stylesheet for a validated theme (what the startup applier rebuilds from storage). */
export function themeStylesheet(theme: ThemeFile): string {
  const css = themeCss(resolveTheme(theme), simpleModeScale);
  if (css === null) throw new Error('A validated theme produced an unsafe value');
  return css;
}

/** A device-unique id for an imported theme. */
export function newThemeId(name: string, taken: readonly string[]): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 32) || 'theme';
  let id = `custom-${slug}`;
  for (let n = 2; taken.includes(id); n++) id = `custom-${slug}-${n}`;
  return id;
}
