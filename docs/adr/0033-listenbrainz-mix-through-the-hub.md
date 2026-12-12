# ADR 0033: The ListenBrainz mix is fetched, matched and cached on the hub

Date: 2026-12-12. Status: accepted. Builds on ADR 0007 (keys on the hub only) and ADR 0015
(scrobbling through the hub, sealed credentials).

## Context

F49 turns a profile's ListenBrainz recommendations (`/1/cf/recommendation/user/{user}/recording`)
and its generated Weekly Jams and Weekly Exploration playlists into a mix. The recommendations are
recording MBIDs only; the playlists carry titles, artists and mostly MBIDs. ListenBrainz makes both
once a week. The person's ListenBrainz token is already on the hub, sealed (F60), and must not
reach a browser. The mix must contain only songs that profile can play, and a song that arrives
after a request should join without waiting a week.

## Decision

1. **The hub reads ListenBrainz, with the person's own token**, the one the scrobbling connection
   holds; the apps call `GET /profiles/:profile/listenbrainz-mix` with their Jellyfin token. Only
   the signed-in profile's own mix is answered (403 for another profile, admins too; 404 for an
   unknown one). A 401 from ListenBrainz marks the connection `reconnect`, as a refused scrobble
   does, and only while the connection still holds the token that was refused; a 403 on a read
   (a private playlist) loses that playlist only.
2. **Matching runs on the hub against the caller's view of Jellyfin**: every song the caller's token
   lists (names and provider ids only), matched by MusicBrainz recording id (`MusicBrainzTrack` or
   `MusicBrainzRecording`) first, then by the same title-and-artist rule that decides a request is
   already on the server (`matchesTrack`). A server song is used once.
3. **Two caches**: what ListenBrainz said is kept a week (a day when it had nothing), the matched
   mix a day and never past that week. One build per profile runs at a time. A failed read of the
   recommendations or the playlist list caches nothing; a playlist or the recording names that
   fail leave that part out, and the rest is kept a day.
4. **Songs the server lacks are catalogue rows** (`mb:recording:<mbid>`), so the page requests them
   through `POST /requests` and shows their progress exactly as search does.
5. **The shapes and the parsing of ListenBrainz's JSON live in core** as their own entry
   (`@renaissance/core/listenbrainz-mix`), read loosely: a field ListenBrainz drops loses a song,
   not the mix.

## Consequences

A large library is listed in full once a day per profile that opens the mix (1,000 songs a page,
light fields). The first open of a week waits on ListenBrainz (four to six calls) and that listing.
The mix exists only for profiles with ListenBrainz connected for scrobbling; Last.fm has no
equivalent. Mobile reads the same route when its Home gains the row.
