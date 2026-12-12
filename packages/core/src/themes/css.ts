/**
 * The resolved custom properties of a theme, and the stylesheet built from them. This file is the
 * only theme code in the web shell (it runs before the first paint so a chosen theme does not flash
 * the default), so it has no imports and re-checks what it is handed: the variables come back from
 * storage, and nothing that is not a token name and a plain value reaches the stylesheet.
 */

/** What a theme becomes once validated and merged with the defaults (see `resolveTheme`). */
export interface ThemeVars {
  /** Theme-independent properties: radii and the font stack. */
  base: Record<string, string>;
  /** The dark variant's colours (the reference theme, also the `:root` default). */
  dark: Record<string, string>;
  /** The light variant's colours. */
  light: Record<string, string>;
  /** Root font-size multiplier from the density; 1 leaves the size alone. */
  scale: number;
}

const NAME = /^--[a-z][a-z0-9-]*$/;
// Hex colours, px lengths and quoted font family names. No `;{}()<>\/`, so a stored value cannot
// close the declaration, open a rule, call `url()` or any other function, or escape the style element.
const VALUE = /^[#a-z0-9 .,%'"-]{1,200}$/i;

function block(vars: unknown): string | null {
  if (!vars || typeof vars !== 'object') return null;
  let out = '';
  for (const [name, value] of Object.entries(vars)) {
    if (!NAME.test(name) || typeof value !== 'string' || !VALUE.test(value)) return null;
    out += `${name}:${value};`;
  }
  return out;
}

/**
 * The stylesheet for a theme, or `null` when anything in it is not a plain token value. Selectors
 * repeat `:root` so they outrank tokens.css whatever order the two sheets load in; `simpleScale` is
 * the simple-mode multiplier on top of the density (tokens.css: 125%).
 */
export function themeCss(vars: unknown, simpleScale = 1.25): string | null {
  if (!vars || typeof vars !== 'object') return null;
  const v = vars as Partial<ThemeVars>;
  const base = block(v.base);
  const dark = block(v.dark);
  const light = block(v.light);
  const scale = v.scale;
  if (base === null || dark === null || light === null) return null;
  if (typeof scale !== 'number' || !(scale >= 0.75 && scale <= 1.5)) return null;
  const r = ':root:root:root';
  const pct = (n: number) => `${Math.round(n * 10000) / 100}%`;
  let css = `${r}{${base}${dark}}${r}[data-theme='light']{${light}}`;
  css += `@media (prefers-color-scheme: light){${r}:not([data-theme='dark']){${light}}}`;
  if (scale !== 1)
    css += `${r}{font-size:${pct(scale)}}${r}[data-mode='simple']{font-size:${pct(scale * simpleScale)}}`;
  return css;
}
