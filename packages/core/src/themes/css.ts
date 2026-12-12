/**
 * The resolved custom properties of a theme, and the stylesheet built from them. This file is the
 * only theme code in the web shell (it runs before the first paint so a chosen theme does not flash
 * the default), so it has no imports and re-checks what it is handed: the variables come back from
 * storage, and nothing that is not a token name and a plain value reaches the stylesheet.
 */

/**
 * What a theme becomes once validated (see `resolveTheme`): only the properties it sets. Anything it
 * leaves out stays with tokens.css, so a release that changes a default changes it under every theme.
 */
export interface ThemeVars {
  /** Theme-independent properties: radii and the font stack. */
  base: Record<string, string>;
  /** Colours for the dark variant (the reference theme, shown unless light is chosen or preferred). */
  dark: Record<string, string>;
  /** Colours for the light variant. */
  light: Record<string, string>;
  /** Root font-size multiplier from the density; 1 leaves the size alone. */
  scale: number;
}

const NAME = /^--[a-z][a-z0-9-]*$/;
// Hex colours, px lengths and quoted font family names. No `;{}()<>\/`, so a stored value cannot
// close the declaration, open a rule, call `url()` or any other function, or escape the style element.
// Quotes must pair, so a value cannot open a string that swallows the rest of the sheet.
const VALUE = /^(?:[#a-z0-9 .,%-]|"[a-z0-9 .-]*"|'[a-z0-9 .-]*')+$/i;

function block(vars: unknown): string | null {
  if (!vars || typeof vars !== 'object') return null;
  let out = '';
  for (const [name, value] of Object.entries(vars)) {
    if (!NAME.test(name) || typeof value !== 'string' || value.length > 200 || !VALUE.test(value))
      return null;
    out += `${name}:${value};`;
  }
  return out;
}

/**
 * The stylesheet for a theme, or `null` when anything in it is not a plain token value. The dark and
 * light rules match exactly when tokens.css shows that variant, so a variable one of them leaves out
 * falls through to the default for the variant on screen. Selectors repeat `:root` to outrank
 * tokens.css whatever order the two sheets load in; `simpleScale` is the simple-mode multiplier on
 * top of the density (tokens.css: 125%).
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
  // A variant's rule: chosen in Settings, or no choice the other way and the system prefers it.
  const variant = (decls: string, mine: string, other: string, media: string) =>
    decls
      ? `${r}[data-theme='${mine}']{${decls}}@media ${media}(prefers-color-scheme: light){${r}:not([data-theme='${other}']){${decls}}}`
      : '';
  let css =
    (base ? `${r}{${base}}` : '') +
    variant(dark, 'dark', 'light', 'not ') +
    variant(light, 'light', 'dark', '');
  if (scale !== 1)
    css += `${r}{font-size:${scale * 100}%}${r}[data-mode='simple']{font-size:${scale * simpleScale * 100}%}`;
  return css;
}
