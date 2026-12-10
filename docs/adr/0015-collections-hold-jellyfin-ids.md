# ADR 0015: Collections hold Jellyfin ids, artists too, and one "+" decides add or request

Date: 2026-12-10. Status: accepted. Adds to ADR 0009 (points 2, 4, 5 and 9).

## Context

ADR 0009 created the `collection` table and said a Ready request files its item in the asker's
collection. Until F86 the hub held no store behind that seam: an add answered a row with id 0, and
the pipeline named a Ready item by its MusicBrainz id, which the apps cannot match to a library
row. The apps need "is this mine" per library row (a "+", a Mine filter), and a person adding an
album or an artist the server already has should not wait on a fetch.

## Decision

1. **The SQLite store is the default.** `buildApp` passes `stores.collection` behind the
   `CollectionSink` seam; the transient sink stays for callers without a database.
2. **Rows hold Jellyfin ids.** A Ready request is filed under the Jellyfin id the pipeline's
   "wait until listed" found (songs) or one Jellyfin lookup after Lidarr's import (albums). When
   Jellyfin has not listed it yet the row keeps `mb:recording:<id>` or `mb:release-group:<id>`, and
   `GET /collection` looks a few such rows up again, once a minute per profile, and swaps in the
   Jellyfin id (dropping the placeholder when the profile already holds that id).
3. **Artists can be held.** Migration 10 rebuilds the table with `kind` in `track`, `album`,
   `artist` and an index on `item`. A song is the profile's when it, its album or one of its
   artists is held; an album when it or one of its artists is.
4. **`POST /collection` is the instant add.** It takes a Jellyfin id only, looks it up with the
   caller's own token, and files Jellyfin's title, artist and kind; the client's words are never
   stored. Anything Jellyfin does not list for the caller is `404 not_in_library`, and the apps ask
   for it with `POST /requests` instead.
5. **One "+".** `plusAction` in core decides for every row: not on the server is a request, on the
   server and not held is an instant add, held is a tick, and an unknown collection (no hub, an
   older hub) shows no "+" on library rows, as before F86.

## Consequences

- The file is on the server once; taking a row out of a collection never touches it.
- Mobile reads the same `GET /collection` when its library screens arrive; the web app reads it
  when the hub connects and again on every Ready.
- Requester scoping beyond the existing owner and admin rules (F87) is not part of this.
