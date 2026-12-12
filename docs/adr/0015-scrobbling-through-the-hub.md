# ADR 0015: Scrobbling through the hub, with sealed credentials

Date: 2026-12-12. Status: accepted. Builds on ADR 0007 (keys on the hub only) and ADR 0009 (the
household database).

## Context

F60 sends what a profile plays to Last.fm and ListenBrainz. Last.fm's API calls are signed with the
app's shared secret, which must never reach a browser. Each person's own credential (a Last.fm
session key, a ListenBrainz user token) lasts until revoked and is as good as their password on
that service. A tab closed mid-song, a phone that goes offline or a service that is down must not
lose a listen, and two tabs must not count one play twice.

## Decision

1. **The hub holds every credential and sends every scrobble.** The apps report "now playing" and
   finished listens to `/scrobble/*` with their Jellyfin token; the hub turns them into Last.fm and
   ListenBrainz calls. The Last.fm API key and secret are hub environment variables; the web auth
   flow's token is traded for a session key on the hub, guarded by a one-time `state` bound to the
   profile. No answer ever carries a credential back.
2. **Sealed at rest.** Credentials are stored AES-256-GCM sealed, with `profile:service` as
   associated data, under a key from `RENAISSANCE_HUB_SECRET` or, when that is empty, a random key
   file written beside the database (mode 600) on first use. A copied database alone opens nothing;
   a value moved to another profile's row does not open; a changed key asks the person to reconnect.
3. **The queue is a table.** Every listen is written to `scrobble_queue` before any send, one row per
   connected service, unique per song and start time, and checked against queued and recently sent
   plays within 30 seconds. Sends retry with exponential backoff (1 minute to 6 hours); a refused
   connection holds its rows until the person reconnects; rows past the services' two-week limit go.
   The web app keeps a small outbox only for listens the hub itself could not take.
4. **The rule lives in core** (`@renaissance/core/scrobble`), a separate entry so the web shell does
   not carry its shapes; the hub checks it again.

## Consequences

The hub's data volume (or its environment) now holds secrets that act for people on outside
services: backups of `/data` include `hub-secret.key` unless `RENAISSANCE_HUB_SECRET` is set.
Scrobbling needs the hub; without it Settings says so and nothing is sent. Mobile reports through
the same routes when its player gains the feed.
