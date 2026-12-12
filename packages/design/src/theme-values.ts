/**
 * The values a theme may replace: the colour palettes, the radii and the font stacks. See tokens.ts
 * for the rules; it re-exports these.
 */

export const colors = {
  dark: {
    background: '#0f0f14',
    foreground: '#e8e8ee',
    card: '#17171e',
    border: '#2a2a35',
    /** Form inputs: 3:1 or better against `background` and `card`, so the control's edge is visible. */
    inputBorder: '#6a6a80',
    muted: '#22222c',
    mutedForeground: '#9a9aae',
    primary: '#2f6fe0',
    primaryForeground: '#ffffff',
    secondary: '#1f1f28',
    secondaryForeground: '#e8e8ee',
    /**
     * The focus outline (2 px solid, 2 px outside the control). Not the primary: it has to read at 3:1
     * on every surface it is drawn next to, the primary button included, so it is a pale blue in dark.
     */
    ring: '#cfdeff',
    success: '#22c55e',
    successForeground: '#0f0f14',
    info: '#2f6fe0',
    infoForeground: '#ffffff',
    danger: '#f87171',
    dangerForeground: '#0f0f14',
  },
  light: {
    background: '#ffffff',
    foreground: '#111118',
    card: '#f7f7f9',
    border: '#e3e3e9',
    inputBorder: '#8a8a9c',
    muted: '#eeeef2',
    mutedForeground: '#6b6b7e',
    primary: '#2563eb',
    primaryForeground: '#ffffff',
    secondary: '#f1f1f5',
    secondaryForeground: '#111118',
    /** Focus outline in light: a navy that passes 3:1 on white, card, muted and the primary. */
    ring: '#0b1a3f',
    success: '#15803d',
    successForeground: '#ffffff',
    info: '#2563eb',
    infoForeground: '#ffffff',
    danger: '#dc2626',
    dangerForeground: '#ffffff',
  },
} as const;

export const radius = {
  /** Cards, inputs, segmented controls. */
  md: 10,
  /** Inside a card: art, buttons, segment pills. */
  sm: 8,
  /** Phone frame and now-playing art. */
  lg: 16,
  pill: 999,
} as const;

export const font = {
  sans: '-apple-system, BlinkMacSystemFont, Inter, "Segoe UI", Roboto, sans-serif',
  mono: 'ui-monospace, Menlo, Consolas, monospace',
} as const;
