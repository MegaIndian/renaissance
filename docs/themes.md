# Themes (F74)

A theme is a small JSON file of design tokens. Settings > Appearance > Themes lists the built-in
themes and any you import; picking one previews it on the whole page, and nothing is saved until you
press Apply. Themes are kept per browser (localStorage), not per profile: another device, or another
browser on the same computer, keeps its own choice. The hub does not sync them.

## Format, version 1

```json
{
  "format": 1,
  "name": "Dusk",
  "description": "Deep violet surfaces in dark, lavender paper in light, rounder corners.",
  "font": "system",
  "corners": "round",
  "density": "comfortable",
  "dark": { "background": "#14111c", "foreground": "#ece8f4", "card": "#1c1826" },
  "light": { "background": "#fbf9fe", "foreground": "#1a1524", "card": "#f4f0fa" }
}
```

The full example is [`docs/themes/dusk.renaissance-theme.json`](themes/dusk.renaissance-theme.json);
Settings > Themes > Import takes the file or its text.

| Key           | Required | Values                                                                                                                        |
| ------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `format`      | yes      | `1`                                                                                                                           |
| `name`        | yes      | 1 to 60 characters; no control characters, `<` or `>`                                                                         |
| `description` | no       | 1 to 200 characters, same rule                                                                                                |
| `font`        | no       | `system` (default), `serif`, `rounded`, `gujarati`. Fonts already on the device; nothing is downloaded                        |
| `corners`     | no       | `square` (2/4/6 px), `standard` (8/10/16 px, default), `round` (12/16/24 px)                                                  |
| `density`     | no       | `compact` (93.75%), `standard` (default), `comfortable` (112.5%), `large` (125%) of the root size; simple mode adds its 1.25× |
| `dark`        | no       | Colours for the dark variant (below)                                                                                          |
| `light`       | no       | Colours for the light variant (below)                                                                                         |

Both variants always exist: a colour the theme does not set is the default theme's colour for that
variant. Settings > Appearance > Theme (System, Dark, Light) still picks which variant shows.

Colour keys, each `#` and six hex digits (`#2f6fe0`), mapping onto the `tokens.css` variable of the
same name in kebab case: `background`, `foreground`, `card`, `border`, `inputBorder`, `muted`,
`mutedForeground`, `primary`, `primaryForeground`, `secondary`, `secondaryForeground`, `ring`,
`success`, `successForeground`, `info`, `infoForeground`, `danger`, `dangerForeground`. The six
chart swatches are not themeable (art has no theme; DESIGN.md rule 3).

## What is refused

- Any key not in the table above, at any level (`"css"`, `"dark.chart-1"`, a selector).
- Any colour that is not `#rrggbb`: names (`red`), short hex, `var()`, `url()`, `!important`, or
  anything with `;`, `{` or `<`.
- A font, corners or density that is not one of the listed names. The names are turned into values
  by the app; a theme never carries a font stack, a length or any CSS text.
- Contrast under WCAG 2.x AA in either variant, measured on the same pairs the design package checks
  (`packages/design/src/contrast.ts`): text on its surfaces at 4.5:1 (foreground and muted text on
  background, card and muted; each `*Foreground` on its colour; success and danger on background),
  and control edges at 3:1 (primary on background and card, the focus ring on every surface it is
  drawn next to, input borders). The import names each failing pair, the variant and the measured
  ratio.
- A `primary` or `info` that is not a clear blue (hue 195 to 255 degrees, HSL saturation 35% or
  more): the app has one blue primary.
- Files over 20 kB, and text that is not JSON.

An `id` in a file is ignored; the app gives every imported theme its own.

## How it is applied

`@renaissance/core/themes` validates (zod) and resolves a theme into the custom properties it sets,
and only those: a token the theme leaves out stays with `tokens.css`, so a later change to a default
reaches every theme. Applying a theme stores those properties (opening Settings stores them again,
so a built-in theme changed by a release catches up); on the next start a small applier in the shell
(`apps/web/src/lib/theme-boot.ts`) rebuilds one `<style>` element from them before the first paint,
and re-checks every name (`--token-name`) and value (hex, px, family names in paired quotes; no
parentheses, `;`, braces or backslashes) on the way, so a stored value changed by hand is dropped rather than applied.
Selectors are `:root:root:root`, which outranks `tokens.css` whichever loads first, and the dark and
light rules match exactly when `tokens.css` shows that variant.

## Built-in themes

| Theme                    | What it changes                                                                  |
| ------------------------ | -------------------------------------------------------------------------------- |
| Renaissance              | Nothing; the default tokens                                                      |
| High contrast            | Black and white surfaces, brighter muted text, stronger borders and focus ring   |
| Warm                     | Warm neutrals in both variants, round corners                                    |
| Larger type for Gujarati | Gujarati-first font stack (Noto Sans Gujarati, Gujarati Sangam MN, Shruti), 125% |

The primary stays blue in every theme (DESIGN.md rule 1). An imported theme may make `primary` and
`info` lighter, darker or shift them a little (hue 195 to 255 degrees, saturation 35% or more);
anything else is refused.
