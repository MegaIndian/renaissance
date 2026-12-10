# hub

## 0.1.0

### Minor Changes

- [#47](https://github.com/MegaIndian/renaissance/pull/47) [`ecce45a`](https://github.com/MegaIndian/renaissance/commit/ecce45a583c9130cf96510277312a07115862780) Thanks [@MegaIndian](https://github.com/MegaIndian)! - Discover vibes: a row of vibes (rap, EDM, country and more, or Surprise me) turns the whole Discover tab to that kind of music, and Your mix turns it back.

- [#33](https://github.com/MegaIndian/renaissance/pull/33) [`9a8a47f`](https://github.com/MegaIndian/renaissance/commit/9a8a47f3ece61a1b6a81b2c5d0a3f9642d07f89d) Thanks [@MegaIndian](https://github.com/MegaIndian)! - The one search box (F61). Under your library hits, the Ask bar now lists songs and albums from the catalogue (MusicBrainz and Deezer, with art and a 30-second preview). Tap one to add it: the row says it is on its way, then Ready, and the song is playable at once. A song already on the server is added straight away with nothing fetched. Enter opens the search page with the full catalogue search. The hub finds the song on Soulseek (cleaned queries, deterministic ranking, a model tie-break only when turned on), downloads it, imports it into Lidarr track by track, scans the library and pushes Ready; you never see Lidarr or slskd. Strings in English and Gujarati.

- [#45](https://github.com/MegaIndian/renaissance/pull/45) [`1140dd3`](https://github.com/MegaIndian/renaissance/commit/1140dd3421d3d5e31caf48dd3d93d97957a81fe5) Thanks [@MegaIndian](https://github.com/MegaIndian)! - Session mood: hearts, songs played through and early skips steer what plays next; Keep this vibe going keeps five library songs that fit playing next and swaps them on a skip; mood, genre and era chips; a For this mood row on Discover. The hub tags every library song's mood and energy from MusicBrainz listener tags and Deezer's tempo and loudness. The error log is readable by admins only.

### Patch Changes

- [#47](https://github.com/MegaIndian/renaissance/pull/47) [`ecce45a`](https://github.com/MegaIndian/renaissance/commit/ecce45a583c9130cf96510277312a07115862780) Thanks [@MegaIndian](https://github.com/MegaIndian)! - Discover no longer loses its songs (with Not for me) and Popular right now when many Deezer lookups are waiting: Discover's lookups wait behind search instead of failing, and only a whole answer is kept.

- [#18](https://github.com/MegaIndian/renaissance/pull/18) [`da1ecaa`](https://github.com/MegaIndian/renaissance/commit/da1ecaa335f31df4033ea2a9ccb5f1b9e9d1a4cb) Thanks [@MegaIndian](https://github.com/MegaIndian)! - Phase 0 polish after the round 3 judges. Mobile: one brand mark (the note from the web favicon) as the app icon, splash, adaptive icon and favicon; spacing and glyphs scale with simple mode like type does; the Play button draws the shared `play` glyph; the Expo SDK 58 versions of react, react-dom, react-native-gesture-handler and react-native-worklets, checked in CI with `expo install --check`. Hub: the container image no longer carries `packages/core` (nothing in the hub imports it yet) and the smoke test polls `/health` instead of sleeping; Node 22.18 or later is required. `pnpm dev` keeps watching the hub after start and stops both servers when it dies, and reads the port from `apps/hub/.env`.

- [#45](https://github.com/MegaIndian/renaissance/pull/45) [`1140dd3`](https://github.com/MegaIndian/renaissance/commit/1140dd3421d3d5e31caf48dd3d93d97957a81fe5) Thanks [@MegaIndian](https://github.com/MegaIndian)! - Faster. A returning visit opens from the device (a service worker keeps the app shell), a first visit shows Home's recently played songs and favourites while the library syncs, the library's song list is fetched without Jellyfin's per-song media streams (about ten times quicker to produce), and the Ask bar marks songs already in your library itself so the hub answers without asking Jellyfin.
- Updated dependencies [[`ecce45a`](https://github.com/MegaIndian/renaissance/commit/ecce45a583c9130cf96510277312a07115862780), [`9a8a47f`](https://github.com/MegaIndian/renaissance/commit/9a8a47f3ece61a1b6a81b2c5d0a3f9642d07f89d), [`ed9d8c6`](https://github.com/MegaIndian/renaissance/commit/ed9d8c652f0f83261f447090c48f8c30ba957224), [`5bc8762`](https://github.com/MegaIndian/renaissance/commit/5bc8762efdc64717367b2068f0355f65cb65c027), [`1140dd3`](https://github.com/MegaIndian/renaissance/commit/1140dd3421d3d5e31caf48dd3d93d97957a81fe5), [`1140dd3`](https://github.com/MegaIndian/renaissance/commit/1140dd3421d3d5e31caf48dd3d93d97957a81fe5)]:
  - @renaissance/core@0.1.0

## 0.0.1

### Patch Changes

- [#13](https://github.com/MegaIndian/renaissance/pull/13) [`a10fa33`](https://github.com/MegaIndian/renaissance/commit/a10fa33cc74b9c9052fa9913fb641c95b99708c8) Thanks [@MegaIndian](https://github.com/MegaIndian)! - Phase 0 rework round 2: a solid 2 px focus outline on every control, measured for contrast on every
  surface it sits on; 24 px (30 px in simple mode) targets on the language segments and sidebar items;
  the Ask bar's placeholder is "Ask for anything" with the examples in the hint; a list glyph for
  Library; the person glyph instead of a placeholder square on the signed-out card; a favicon,
  theme colour and a Ctrl K hint outside macOS; an unknown URL keeps the shell with a translated
  sentence and a link home; mobile draws the same glyphs as web and remembers the language; the queue
  tracks each queued copy by its own key (previous returns to what played, play next inserts after the
  playing copy, replace and clear drop the history, a Next press moves on under repeat one); an
  unknown network is treated as cellular; the hub lists requests newest first by insertion, reports its
  real version and rate limits every route but `/health` per client address.

- [#9](https://github.com/MegaIndian/renaissance/pull/9) [`b3051e0`](https://github.com/MegaIndian/renaissance/commit/b3051e03769ac3e067fde5c78c326325ee822dd7) Thanks [@MegaIndian](https://github.com/MegaIndian)! - Phase 0 scaffold: monorepo and tooling, design tokens with measured AA contrast and a rem type
  pipeline, the web and mobile shells (tab bar, sidebar, Ask bar on every screen, simple-mode home with
  readable empty states, English and Gujarati), the hub's `/health`, `/ask` and `/requests` shape with
  `.env` loading and a dev CORS default, the queue state machine, and the demo Jellyfin that sets
  itself up.
- Updated dependencies [[`a10fa33`](https://github.com/MegaIndian/renaissance/commit/a10fa33cc74b9c9052fa9913fb641c95b99708c8), [`b3051e0`](https://github.com/MegaIndian/renaissance/commit/b3051e03769ac3e067fde5c78c326325ee822dd7)]:
  - @renaissance/core@0.0.1
