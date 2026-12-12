# ADR 0020: Lyrics from LrcLib go through the hub

Date: 2026-12-12. Status: proposed (PR for F41, parked). Adds to ADR 0007 (the hub holds the
outside services).

## Context

F41 looks up lyrics on LrcLib when Jellyfin has none for a song. The apps could ask LrcLib
themselves and keep the answers in IndexedDB (web) and SQLite (mobile), or ask the hub.

## Decision

The hub asks. `GET /lyrics/:trackId` (signed in) reads the song's title, artists, album and length
from Jellyfin with the caller's own token, asks LrcLib's `/api/get` and `/api/search` at once, ranks
the records with `@renaissance/core/lrclib` (the exact record first, then search results with the
same title, a shared artist and a length within 2 s; synced before plain) and keeps up to five
matches per song in its cache: a month for a song with matches, three days without. The answer
says whether the caller is an admin, so the app shows "Save to server" to admins only.

Saving goes from the app straight to Jellyfin (`POST /Audio/{id}/Lyrics?fileName=`, Jellyfin
10.9 and later) with the admin's own token, so Jellyfin's lyric-management check applies; undo is
`DELETE /Audio/{id}/Lyrics`. Which match a listener settled on, or that they hid the lyrics, stays
on the device.

## Why

- One cache for the house: a song looked up on one phone answers at once on every other app.
- LrcLib asks clients to name themselves in the User-Agent, which a browser cannot set.
- No listener's address goes to LrcLib, and nothing depends on LrcLib's CORS headers.
- The song's details come from Jellyfin, not from the app, so the shared cache cannot be filled
  with another song's lyrics, and nobody looks up a song they cannot see.

## Consequences

Without a reachable hub there is no online lookup; the screen says the song has no lyrics. The
listener's switch (Settings, on by default) and the browser being offline both stop the lookup
before anything is sent; `RENAISSANCE_LRCLIB_URL=off` stops it for the whole house.
