# ADR 0037: Themes as token files, and a future plugin model

Date: 2026-12-12. Status: accepted for themes and the internal registry; the plugin model is a
proposal that a later ADR accepts or replaces. Roadmap F74.

## Context

F74 asks for a plugin or theme API. The web app is a static page whose security rests on a strict
Content Security Policy (`script-src 'self'`), a token kept in a non-exportable key, and a hub that
alone holds API keys (ADR 0007). Anything that lets a file from outside change the page has to keep
all three. Themes are wanted now; plugins are not, and loading third-party code is where the risk is.

## Decision

### Themes

1. A theme is a JSON file (format 1, `docs/themes.md`) of token values that maps onto `tokens.css`:
   the eighteen colour tokens for each of the dark and light variants, a font, corners and a density.
   The font, corners and density are names from fixed lists that the app turns into values; colours
   are `#rrggbb` only. The schema (zod, `@renaissance/core/themes`) is strict: unknown keys fail.
2. A theme is refused unless every text pair reaches 4.5:1 and every control-edge pair 3:1 in both
   variants, measured with the design package's own pairs. The refusal lists the pairs and ratios.
3. A theme only ever sets values of existing custom properties. The applier builds one `<style>`
   element whose selectors are fixed in code and re-validates every name and value it reads back from
   storage, so neither an import nor an edited `localStorage` can add a selector, a `url()` or a rule.
4. Themes are per browser. A per-profile default synced through the hub would need a new hub store
   and route; it is left out until it is asked for.
5. The startup applier is the only theme code in the shell (about 0.4 kB gzipped); validation,
   contrast and the Settings screen load with Settings.

### Internal extension registry

`@renaissance/core/extensions` provides a typed registry of slots; the web app declares two
(`trackMenu`, `homeRow`, `apps/web/src/lib/extensions.ts`). Only code compiled into the app registers.
Built-in features can move onto it one at a time; this ADR does not move any.

### Plugin model (proposal, not built)

- **Isolation.** A plugin runs in a sandboxed, cross-origin iframe (`sandbox="allow-scripts"`, no
  `allow-same-origin`) or a dedicated worker from a separate origin, never in the page. It cannot
  read the DOM, storage, the token or the hub key.
- **API.** The page and the plugin talk only through `postMessage` with a versioned, zod-validated
  message set: the plugin declares contributions (menu items, Home rows rendered from data the page
  draws itself, a settings panel inside its own frame) and receives events for the capabilities it
  holds. Every message from a plugin is parsed; anything else is dropped.
- **Capabilities.** A manifest lists what the plugin asks for, for example `library:read`
  (song, album and artist metadata, never stream URLs or the token), `queue:add`, `nowPlaying:read`,
  `network:<origin>` for its own fetches. The person grants them at install and can revoke them;
  the page enforces them on every message.
- **Review.** Plugins come from an allowlist kept in the repo (manifest, pinned hash, reviewed
  source) rather than any URL. The CSP gains `frame-src` for the plugin origin only.
- **What a plugin may never do:** run code in the page, add CSS, reach the hub's keys, play or name a
  song that the library or a hub tool did not return (ADR 0007's rule holds for plugins too).

## Consequences

- Themes cannot break the layout or the page: they change colours, three radii, one font stack and
  the root size. Anything bigger (custom components, icons) is a plugin, and plugins wait for the
  model above.
- The contrast check makes some themes impossible on purpose, such as low-contrast "aesthetic" ones.
- A theme does not follow a person to another device.
- Mobile reads the same tokens but has no theme picker yet; the core module is framework-free so it
  can use the same validation when it does.
