/**
 * Themes (F74): the format, the built-ins, validation with the reasons a theme is refused, and the
 * resolved custom properties. The startup applier is `./css` only, so the shell stays small.
 */
import {
  colors,
  contrastRatio,
  controlPairs,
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
  | { kind: 'notBlue'; path: string }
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

/** HSL hue (0 to 360) and saturation (0 to 1) of a `#rrggbb` colour. */
function hueAndSaturation(hex: string): { hue: number; saturation: number } {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  const saturation = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let hue = 0;
  if (d !== 0) {
    if (max === r) hue = 60 * (((g - b) / d) % 6);
    else if (max === g) hue = 60 * ((b - r) / d + 2);
    else hue = 60 * ((r - g) / d + 4);
  }
  return { hue: (hue + 360) % 360, saturation };
}

/**
 * One blue primary (DESIGN.md rule 1): a theme may move `primary` and `info` (the same blue in the
 * tokens) lighter, darker or a little toward teal or violet, but they stay a clear blue.
 */
export function checkThemeBlue(theme: ThemeFile): ThemeProblem[] {
  const problems: ThemeProblem[] = [];
  for (const variant of ['dark', 'light'] as const)
    for (const token of ['primary', 'info'] as const) {
      const value = theme[variant]?.[token];
      if (!value) continue;
      const { hue, saturation } = hueAndSaturation(value);
      if (hue < 195 || hue > 255 || saturation < 0.35)
        problems.push({ kind: 'notBlue', path: `${variant}.${token}` });
    }
  return problems;
}

/** Schema, the blue primary, then contrast; a theme is accepted only when all pass. */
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
  const problems = [...checkThemeBlue(parsed.data), ...checkThemeContrast(parsed.data)];
  return problems.length ? { ok: false, problems } : { ok: true, theme: parsed.data };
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

/** The custom properties a theme sets, and only those (the rest stay with tokens.css). */
export function resolveTheme(theme: ThemeFile): ThemeVars {
  const base: Record<string, string> = {};
  if (theme.corners) {
    const corners = themeCorners[theme.corners];
    base['--radius'] = `${corners.md}px`;
    base['--radius-sm'] = `${corners.sm}px`;
    base['--radius-lg'] = `${corners.lg}px`;
  }
  if (theme.font) base['--font-sans'] = themeFonts[theme.font];
  const variables = (variant: Variant) => {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(theme[variant] ?? {}))
      if (value) out[`--${kebab(name)}`] = value;
    return out;
  };
  return {
    base,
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
