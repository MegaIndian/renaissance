/**
 * Design tokens, taken from docs/design/mockup-2026-11-17.html and the T3 Code look:
 * flat cards, hairline borders, muted neutrals, one blue primary, segmented controls, compact type.
 * Dark is the reference theme; light mirrors it. Both apps consume these, nothing else defines a colour.
 *
 * Every `*Foreground` token is the text colour for its surface. `test/contrast.test.ts` computes the
 * WCAG ratio of every pair in `textPairs` and `controlPairs` (see contrast.ts) and fails the build
 * under 4.5:1 for text and 3:1 for control boundaries, the rendered focus outline included.
 */

import { colors, font, radius } from './theme-values';

// Kept in their own module so a lazy chunk that reads them (the theme picker) does not pull them
// into the shell beside the tokens the shell uses.
export { colors, font, radius };

/** Cover-art placeholder and chart colours; six, in the mockup's order. */
export const chart = ['#3b82f6', '#14b8a6', '#f59e0b', '#a78bfa', '#f87171', '#a3e635'] as const;

/**
 * The one ink for a label drawn on any chart swatch, in both themes. Art has no theme, and the pale
 * swatches (amber, lime, teal) fail white at 4.5:1, so the ink is the near-black of the light theme's
 * foreground, which passes on all six (`chartPairs` in contrast.ts measures it).
 */
export const chartInk = '#111118';

/** Spacing scale in px; 4-point grid. Tailwind's `p-4` is `space[4]`, and so on. */
export const space = { 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 8: 32, 10: 40, 12: 48 } as const;

/**
 * Type scale in px at the 16 px root. The CSS build emits every size in rem so the browser's font
 * setting and simple mode (`simpleModeScale` on the root) scale all of them together.
 */
export const type = {
  caption: { size: 11, lineHeight: 14, weight: 400 },
  body: { size: 13, lineHeight: 18, weight: 400 },
  bodyStrong: { size: 13, lineHeight: 18, weight: 500 },
  label: { size: 12, lineHeight: 16, weight: 500 },
  title: { size: 15, lineHeight: 20, weight: 600 },
  heading: { size: 18, lineHeight: 24, weight: 600 },
  display: { size: 24, lineHeight: 30, weight: 600 },
} as const;

/** Simple mode: the root font size is multiplied by this, so every rem value grows with it. */
export const simpleModeScale = 1.25;

/** The root size that `type` and `space` are expressed against; rem = px / rootFontSize. */
export const rootFontSize = 16;

export const border = { hairline: 1 } as const;

export const shadow = {
  /** The only shadow in the system: the lifted now-playing art and the segmented control's active pill. */
  low: '0 1px 2px rgba(0,0,0,.15)',
  art: '0 8px 24px rgba(0,0,0,.25)',
} as const;

export const motion = {
  fast: 120,
  normal: 200,
  slow: 320,
  easing: 'cubic-bezier(0.2, 0, 0, 1)',
} as const;

export const breakpoints = { phone: 0, tablet: 768, desktop: 1024 } as const;

export type Theme = keyof typeof colors;
export type ColorToken = keyof (typeof colors)['dark'];
export type TypeToken = keyof typeof type;
export type SpaceToken = keyof typeof space;

export const tokens = {
  colors,
  chart,
  radius,
  space,
  font,
  type,
  simpleModeScale,
  rootFontSize,
  border,
  shadow,
  motion,
  breakpoints,
};
export type Tokens = typeof tokens;
