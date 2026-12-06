# ADR 0014: App shell cache, light song lists and library marks in the web app

Date: 2026-12-05. Status: accepted. Adds to ADR 0008 (library cache) and ADR 0012 (delta refresh).

## Context

A speed pass on the served player measured three costs no screen needed. Every return to the app
fetched the page over the network before anything painted (a round trip, more on a phone). The
library's song list asked Jellyfin for each song's `MediaStreams`, which Jellyfin reads per song:
1.8 s and 850 kB for 300 songs, against 0.18 s and 520 kB without them. Each typeahead answer from
the hub waited on two Jellyfin searches to mark the rows already in the library (170 to 290 ms of a
cached answer), though the web app holds the whole library.

## Decision

1. **App shell cache.** A service worker (`apps/web/public/sw.js`, registered by `src/lib/sw.ts` in
   built copies only) answers navigations with the cached page and fetches it again in the background;
   hashed `/assets/` files are cache-first and kept only when their content type matches the name. A
   redirected or failed page is never kept. When the page changes, assets neither page names are pruned
   once a week old (lazy chunks are never named, and a page still open from the build before needs its
   own). A page from an older build that misses a chunk reloads, at most once a minute. The hub, the
   FLAC proxy and the media server never go through the worker. Taking it out needs a `sw.js` that
   unregisters itself.
2. **Light song lists.** The whole-library song list (`library.tracks`) leaves out `MediaStreams`; the
   codec comes from `Container`. `ItemQuery.details` asks for them, and the delta's new songs use it;
   every other list (recently played, favourites, playlists, search, by id) and one song keep them. The
   web app fills in codec, bitrate and sample rate in the background after any sync that leaves songs
   without them, saving each page as it arrives, so a pass cut short resumes. A delta keeps the cached
   details of a song it updates without them, unless its container changed. Until a song has its bitrate, the playback policy treats a lossless
   codec, or a container that can hold one (m4a, mp4, caf), as over any cap, and a lossy one as within a
   cap of 320 kbps or more and over a lower one.
3. **Library marks in the web app.** `GET /catalogue/search` takes `marks=0`: the hub skips its Jellyfin
   lookups and the caller marks the rows. The web app sends it once its library has finished a sync, and
   marks rows from its index (same title, same main artist, featured credits and a leading "the"
   aside), again whenever the library changes. Other clients keep the hub's marks.

## Consequences

- A returning visit paints from the device; a new build shows on the visit after it is deployed.
- A first visit's library arrives about ten times sooner from Jellyfin; for a few seconds after it the
  advanced-mode playback line lacks kbps and kHz, and a capped network may transcode a song it would
  later play direct.
- A row's "in your library" mark depends on the web app's cache being current; the hub still refuses to
  fetch a song Jellyfin already has.
