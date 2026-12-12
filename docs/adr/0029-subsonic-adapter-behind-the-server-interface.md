# ADR 0029: Subsonic servers behind the same server interface

Date: 2026-12-12. Status: accepted. Adds to ADR 0002 (Jellyfin first, with an adapter interface) and
ADR 0011 (credentials in media URLs).

## Context

F6 asks for Navidrome, Gonic and LMS. They all speak the Subsonic API (1.16.1), most with the
OpenSubsonic additions. ADR 0002 kept every screen on `ServerAdapter`, so a second adapter should
need no screen to know which server it talks to. Subsonic differs from Jellyfin in four ways that
shape the adapter: every request is signed with query parameters instead of a session header; a
failure is HTTP 200 with `status: "failed"` and an error code; lists have no totals and songs have no
sorted, paged listing; and there is no push channel.

## Decision

1. `SubsonicAdapter` (`packages/core/src/adapters/subsonic.ts`) implements `ServerAdapter`. It is
   exported as `@renaissance/core/subsonic`, not from the package index, and the web app imports it
   with `import()` the first time a Subsonic server is used, so a Jellyfin household never downloads
   it (the shell stays within its budget).
2. Sign-in finds the kind before anything is sent: `detectServerKind` asks Jellyfin's
   `/System/Info/Public` and Subsonic's `/rest/ping.view` at once, neither signed; Jellyfin wins when
   both answer. An address where neither answers is tried as Jellyfin, as before.
3. Auth. Token auth (`t = md5(password + salt)`, `s = salt`) is the default; the session keeps the
   token and its salt, never the password (MD5 is computed in core; Web Crypto has none). A server
   that offers OpenSubsonic `apiKeyAuthentication` takes an API key typed in the password field
   (`tokenInfo` names the user). A server that refuses token auth (code 41 or 42: LDAP users, LMS) and
   has no API keys gets the hex-encoded password (`p=enc:`), the only thing it accepts; the vault
   (ADR 0008) holds that like any token. `Session.token` encodes which of the three it is.
4. The salted token is password-equivalent for this server and lives in stream, download and cover
   URLs, like the Jellyfin token in ADR 0011. Subsonic has no revocation, so signing out forgets it
   on the device only; changing the password on the server ends every device's session (code 40 on
   the next request expires the session in the app, the same sentence as a Jellyfin 401).
5. Error codes map to the HTTP status a screen already explains: 40, 41, 42, 44 to 401; 50 and 60 to
   403; 70 to 404; 10, 20, 30, 43 to 400; anything else 500. `SubsonicError` extends the now shared
   `ServerError` and keeps the code.
6. Lists. Songs come from `search3` with an empty query (paged by 500), or album by album when a
   server answers that with nothing; the total is `getScanStatus.count`, or "one more than seen"
   while pages come back full. The cache's delta (ADR 0012) cannot rely on date order for songs, so
   on Subsonic its reconcile step (count differs, compare ids, fetch what is missing) is what finds
   new songs; new albums do come newest first (`getAlbumList2 type=newest`). Favourites from other
   devices arrive through `getStarred2`, which stands in for `userDataChangedSince`.
7. Playback. Direct play is `stream?format=raw`; otherwise `format=mp3` with `maxBitRate` in kbps.
   `started` sends a now-playing scrobble; `stopped` submits the play once half the song or four
   minutes has played, dated by when the song started. Lyrics use OpenSubsonic
   `getLyricsBySongId` when the server lists `songLyrics`, synced lines first, else the classic
   `getLyrics` by artist and title.
8. Favourites send `id` (a song, and any item on Navidrome); a server that refuses it is asked
   again with `albumId`, then `artistId`. Without OpenSubsonic `formPost`, a playlist write past
   100 songs goes in chunks so no URL passes proxy limits.
9. What Subsonic has no equivalent for: Quick Connect (the screen says it is Jellyfin's), the push
   channel (`subscribe` is a no-op; the next refresh catches up), the year list (empty), Instant Mix
   (`getSimilarSongs`, empty when the server has no similarity source), and moving a playlist entry
   (the playlist is written again in its new order with `createPlaylist`, then read back).

## Consequences

- Screens, the cache and the player are unchanged; anything new a screen needs from a server goes on
  `ServerAdapter` and into both adapters.
- A Subsonic library's first sync reads every song through `search3`; a server without empty-query
  search is walked album by album (one request per album). Album totals are never exact, so every
  refresh lists album ids (one request per 500 albums); song totals are exact where the server
  reports `getScanStatus.count`, and without it every refresh lists song ids too, by album on a
  server without empty-query search.
- The hub's server-side features (requests, the Ask bar's library tools) still talk to Jellyfin; a
  Subsonic household has the app without them until the hub gains the same adapter.
