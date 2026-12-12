/**
 * The theme format (F74), version 1: a JSON object of design tokens that maps onto tokens.css.
 * Strict on purpose. Unknown keys are refused, colours are six-digit hex only, and the font, corners
 * and density are names from a fixed list that this file turns into values, so an imported theme can
 * only ever change a token's value, never add CSS. docs/themes.md documents it.
 */
import { colors, font, radius } from '@renaissance/design';
import type { ColorToken } from '@renaissance/design';
import { z } from 'zod';

/** The colour tokens a theme may set, in tokens.ts order. */
export const themeColorTokens = Object.keys(colors.dark) as ColorToken[];

const Hex = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/)
  .transform((s) => s.toLowerCase());

const Palette = z.strictObject(
  Object.fromEntries(themeColorTokens.map((k) => [k, Hex.optional()])) as Record<
    ColorToken,
    z.ZodOptional<typeof Hex>
  >,
);
export type ThemePalette = z.infer<typeof Palette>;

/** Font stacks a theme may pick by name. Only fonts already on the device; nothing is downloaded. */
export const themeFonts = {
  system: font.sans,
  serif: 'Georgia, "Iowan Old Style", "Times New Roman", serif',
  rounded: 'ui-rounded, "SF Pro Rounded", "Arial Rounded MT Bold", system-ui, sans-serif',
  gujarati: `"Noto Sans Gujarati", "Gujarati Sangam MN", Shruti, ${font.sans}`,
} as const;
export type ThemeFont = keyof typeof themeFonts;

/** Corner radii in px for small, medium and large surfaces. */
export const themeCorners = {
  square: { sm: 2, md: 4, lg: 6 },
  standard: { sm: radius.sm, md: radius.md, lg: radius.lg },
  round: { sm: 12, md: 16, lg: 24 },
} as const;
export type ThemeCorners = keyof typeof themeCorners;

/** Root font-size multiplier; every size and space in the app is in rem, so this scales them all. */
export const themeDensities = {
  compact: 0.9375,
  standard: 1,
  comfortable: 1.125,
  large: 1.25,
} as const;
export type ThemeDensity = keyof typeof themeDensities;

const Text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    // No control characters or angle brackets: names are shown as text, but they also end up in
    // file names on export.
    // eslint-disable-next-line no-control-regex
    .regex(/^[^\u0000-\u001f\u007f<>]*$/);

export const ThemeFile = z.strictObject({
  format: z.literal(1),
  name: Text(60),
  description: Text(200).optional(),
  font: z.enum(Object.keys(themeFonts) as [ThemeFont, ...ThemeFont[]]).optional(),
  corners: z.enum(Object.keys(themeCorners) as [ThemeCorners, ...ThemeCorners[]]).optional(),
  density: z.enum(Object.keys(themeDensities) as [ThemeDensity, ...ThemeDensity[]]).optional(),
  dark: Palette.optional(),
  light: Palette.optional(),
});
export type ThemeFile = z.infer<typeof ThemeFile>;

/** A theme as kept on the device: the file plus an id (built-ins have fixed ids). */
export interface Theme extends ThemeFile {
  id: string;
  builtIn?: true;
}

/** Largest import accepted, in characters; a full theme is under 2 kB. */
export const maxThemeSize = 20_000;
