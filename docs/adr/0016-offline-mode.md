# ADR 0016: Offline mode from one state, a skipping player and screens kept on the device

Date: 2026-12-12. Status: accepted. Adds to ADR 0014 (app shell cache) and ADR 0015 (downloads).

## Context

F36 asks for an offline mode on web that turns on by itself when the server cannot be reached and by
hand from a switch, with the downloaded music browsed and played without the server, after a reload
too. ADR 0015 plays a downloaded song from its file whatever the server does, but the rest of the app
still asked the server for everything, listed songs that could not play, and a reload without a
connection opened only the screens the service worker had happened to keep.

## Decision

1. **One state in the shell.** `offlineStore` (`apps/web/src/lib/offline.ts`) holds `manual` (the
   switch, kept in localStorage `renaissance.offline`) and `unreachable`; offline is either. The
   browser's `offline` event sets `unreachable` at once. A request to the media server that gets no
   answer (a timeout included, not one the app cancelled) or a proxy's 502 or 504 starts a check;
   any other answer clears `unreachable`.
2. **The check is its own chunk.** `offline-watch.ts` asks `GET <server>/System/Ping` the way the
   app's requests go (CORS, no token, 5 s); any answer but a 502 or 504 counts. While there is none
   it asks again every 15 s, on the browser's `online` event and once a session is read. A request
   to the server with no answer after 3 s starts a check without being cancelled, so a server that
   takes connections and never answers shows as unreachable within 8 s, not after the request's own
   15 s timeout; a slow answer is no verdict, only the check is, and a check that fails after the
   server answered another request meanwhile counts for nothing.
3. **The manual switch asks nothing of the server** but what signing in needs (public info, sign-in,
   Quick Connect), so it never locks anyone out. Every other request fails before it leaves, the
   library's socket to the server is closed, the library does not sync and the download queue waits. Turning it off checks the server at once.
   Art is only what this visit has already shown (the browser holds it); anything else is the
   placeholder. The heart, Download, Resume, Retry, New playlist and a song menu's Add to playlist,
   favourite and Download are off, with "Not available offline" as their tooltip or hint; its words come with the line's `downloads` strings, which the line hands
   to the shell (`offlineHint`), so no shell code carries a non-shell string.
4. **What offline changes.** The core `Player` takes `offline()`: a song without a downloaded file is
   passed over in the direction of travel (Next and the end of a song go forward, Previous goes back),
   nothing is preloaded or reported for it, and with none left it stops with the error `offline`,
   which the bar does not repeat. The Library lists only downloaded songs and their albums, other song
   rows and Home's song cards are dimmed with Play off, and a playlist is read-only. When the server
   cannot list a playlist, its page lists the songs kept for it (`playlist-songs.ts`), the downloaded
   ones playable and the rest dimmed, else the songs of its own download. While the browser holds
   downloads, which songs each playlist holds is kept in IndexedDB per account: from the playlist's
   page, and after each library sync for the playlists whose count or length changed or whose list
   is a day old; a playlist whose listing fails is passed over until the next pass. A sign-out that
   removes the account's downloads removes these too. The library refreshes and the queue resumes
   when the app is back online.
5. **A line under the top bar** says which kind of offline it is, with Downloads and Go online or Try
   again. It loads with the `downloads` strings and takes its state as props, so its chunk reaches no
   module outside the shell's own chunks.
6. **Screens kept on the device.** Once this browser holds downloads, the app loads the screens that
   work offline (Library, album, artist, playlist, Downloads, Favourites, Search, queue, now
   playing, Settings, the line)
   with their strings and posts `{ type: 'keep', urls }` to the service worker: the page and every
   `/assets/` file the page has loaded, the first visit's included, which the worker did not see
   because it did not control that page yet. The worker keeps only this origin's page and `/assets/`
   files. Hashed files are matched ignoring `Vary`, since a server that varies on `Origin` (module
   scripts are CORS requests) would otherwise hide a kept file from the page. A new build's page
   replaces the kept one only once every file it names is kept too.

## Consequences

A reload without a connection opens the app from the device, signed in, on the downloaded music. The
check costs one small request per 15 s while the server is away, and one per request that waits
over 3 s. A screen whose code is not on the device says "This screen can't open without a
connection. Downloaded music still plays." when it cannot load. A playlist never listed while this browser held
downloads shows that none of its songs are on the device. Mobile offline mode comes
with mobile downloads.
