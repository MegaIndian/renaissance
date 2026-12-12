# Accessibility checklist for a new screen

F68. The web app on main passes axe (WCAG 2.2 AA and best practice) on every screen in both themes,
with the browser's text at 200 %, and at 320 px wide. `apps/web/e2e/screens.a11y.spec.ts` checks it
against a Jellyfin stand-in (`apps/web/e2e/lib/fake-jellyfin.ts`), so CI measures the signed-in
screens too. A new screen joins that suite and follows the list below.

## Structure

- One `h1` per screen, in `main`, in every state: loading, empty, not found and signed out included
  (`EmptyState heading="h1"`, `SignedOut`). Sections under it are `h2` with `aria-label` on the
  `section` when the heading is not inside it.
- The shell owns the landmarks: the sidebar (`complementary` with two `nav`), the Ask bar (`search`),
  `main`, the player (`contentinfo`, named "Player"). A screen adds none of its own.
- A route change moves focus to the new screen's `h1` (`focusScreen` in `lib/focus.ts`); the skip
  link does the same. Nothing on the screen takes focus by itself on load.
- Add the route to `SIGNED_IN` and `SIGNED_OUT` in `screens.a11y.spec.ts`; extend the stand-in when
  the screen reads an endpoint it does not answer yet.

## Names

- Every control has a name from the catalogs. An icon button has `aria-label`; a toggle has
  `aria-pressed`; a menu button names its item ("More options for {{title}}").
- When a control shows text and also has an `aria-label`, the label holds every word it shows, in
  the same order (WCAG 2.5.3): a song row is "Play {{title}}, {{details}}", not "Play {{title}}". Put
  a space between the spans that hold the words.
- Decorative art is `aria-hidden` and draws any text it repeats as generated content
  (`.placeholder-label`), so it is not read twice.

## Announcements

- Toasts go through `toast()`; the region is polite, a `danger` toast is an `alert`, and a toast
  under the pointer or the focus stays until it is left (`holdToast`).
- A change the user did not look at (the song that started, the volume a key set) goes through
  `announce()` in `lib/announce.ts`, one polite region in the shell.
- Async results say where they stand in text: `role="status"` on a loading line, `role="alert"` on a
  failure sentence, `role="progressbar"` with a name on a bar.

## Keyboard

- Everything works with Tab, Enter and Space, and focus is always visible (`focusRing`; the box of
  an input uses `focusWithin`). A screen's `h1` takes focus without a ring.
- A list that can be long renders through `VirtualList`: it is one Tab stop and ↑ ↓ Home End
  Page Up and Page Down move between rows (`rovingTarget`). A song list that is not virtualised (an
  album's discs, the queue's history, a page of catalogue songs) gets the same keys from
  `useRovingRows`, its rows marked `data-row-item`. A widget that uses the arrows itself carries
  its ARIA role (`menu`, `listbox`, `radiogroup`, `grid`) so the player shortcuts stand aside.
- A choice of one among a few is a `SegmentedControl`, the ARIA radio group: one Tab stop (the
  chosen option), the arrows move and choose, wrapping at the ends, Home and End go to the ends.
- The player shortcuts (`lib/shortcuts.ts`) are global: Space, ← →, Shift ↑ ↓, N, P, M and ?. A new
  key goes there, in `shortcutFor` with its test, and in the list in `ShortcutsDialog`. None of them
  fires while a menu, a list box or a dialog is open or holds focus, or while typing in a box.
- A modal is a `Dialog`: labelled, Escape closes it, Tab stays inside (`trapTab`), and focus goes
  back to what opened it on every way out (Escape, the close button, a click outside). A parent
  that renders again does not move focus inside it.
- An action that replaces what the person was looking at, or that leaves its own button quiet while
  it works (Show error log), moves focus to the heading of what it shows.

## Size, reflow and motion

- Sizes, gaps and type are in rem through the tokens, so the browser's text setting scales them.
  Containers wrap rather than overflow (`flex-wrap`, `basis-*` only at the breakpoint that makes a
  row); fixed widths carry `max-w-full`.
- At 320 px with normal text, and on a 390 px or 320 px phone with the text at 200 %, nothing scrolls
  sideways and `main` clips nothing: every box, inside `main` and inside an open menu too, stays
  within the screen. Only a row built to scroll sideways carries `data-scroll-x`, and only its
  contents may run past the edge. On a short screen for the text size (`useIsShort`), the phone's
  header and Ask bar scroll with the content.

## Large text

The suite measures every main screen on a 390 px and a 320 px phone with the text at 200 %, in
both modes, and fails on any title, name or label whose text is wider than its box (cut to an
ellipsis, clipped, or squeezed to 0 px). It opens every dialog and sheet and the Ask results on a
1280 × 800 desktop and a 390 px and a 320 px phone at 200 % too: each fits the screen, every
control in it can be scrolled to and clicked, and no word breaks inside itself unless it is wider
than the whole dialog or list.

- Under 22 em of screen width (the text at 125 % or more on a 390 px phone, or any 320 px one)
  `truncate` wraps instead of ending in an ellipsis (`styles.css`). Use `truncate` for a line that
  shortens at normal sizes; it grows into more lines at large ones. A box that holds such text never
  has a fixed height: give it a `min-height` instead. `VirtualList` measures its rows, so a song row
  or a card that grows pushes the next one down.
- A song row gives up, in order: the heart (the menu has Add to favourites), then the art or track
  number, then the menu button's place beside the title (it takes a line of its own below). The
  title and the artist line are never shortened.
- The phone's player bar keeps 11 rem for the title and artist; with less, its buttons move to a
  second line under them rather than squeeze the words.
- The phone's tab bar shows icons over whole labels. When a label is wider than its tab (the text at
  200 %, a long Gujarati word), the tabs show their icons only, each still named by its full label,
  and a More tab opens a sheet listing every place with its icon and whole label. One-word labels
  cannot wrap, and two rows of tabs would take a fifth of the screen at that size.
- A menu stays inside the screen: it moves sideways to keep 8 px from either edge, and a screen
  narrower than its 12 rem minimum gets a sheet along the bottom edge instead. Item labels wrap.
- A `Dialog` (and every sheet, which is one) always fits the screen: at most 24 rem or the screen's
  width less the margins, at most the visible height less the margins and the safe areas. Its title
  and close button stay put and the rest scrolls; the scrolling part is a Tab stop while it has more
  to show. At large text on a phone it spans the whole width, and a row's picture (`dialog-art`)
  goes in a card under 20 rem. A word in the title that does not fit beside the close button starts
  below it, whole.
- The Ask bar's results open below the box down to the player bar, or above it up to the top,
  whichever has room; when neither side has 10 rem (large text on a small phone) they cover the
  bars, painted over them. They take the screen's width on a phone, and the art goes under 20 rem.
- Words break only at spaces: `overflow-wrap: break-word` breaks a word only when it alone is wider
  than its box. Give a text column the room for its longest word (`flex-1`, hide a picture) rather
  than letting a neighbour squeeze it.
- A label that sits beside an icon in a row goes under the icon when the row is too narrow
  (`flex-wrap`), never cut.
- On a touch screen every control is at least 44 × 44 px (`styles.css`, `pointer: coarse`); inline
  links in text and a checkbox inside its label row are the exceptions. With a pointer the floor is
  24 px in advanced mode and 30 px in simple mode (DESIGN.md rule 12).
- Animation, transitions and smooth scrolling stop under `prefers-reduced-motion: reduce`
  (`tokens.css`). Motion started from script checks the same query before it runs.

## Colour

- Colours come from the tokens only; every pair in DESIGN.md's contrast table is AA in dark and
  light. Text on a chart swatch uses `text-chart-ink`. axe's `color-contrast` rule runs in both
  themes in the suite.

## Trying it by hand

- macOS VoiceOver: ⌘ F5, then Ctrl Option U for the rotor (headings, landmarks, links).
- Keyboard only: Tab from the address bar; the first stop is "Skip to content". `?` lists the
  shortcuts.
- Text at 200 %: Chrome Settings › Appearance › Customize fonts › Font size 32. Reflow at 320 px:
  a 640 px wide window at 200 % zoom (⌘ +).
- Reduced motion: System Settings › Accessibility › Display › Reduce motion, or Chrome DevTools ›
  Rendering › Emulate CSS prefers-reduced-motion.
