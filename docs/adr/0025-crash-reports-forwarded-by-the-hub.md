# ADR 0025: Crash reports forwarded by the hub, opt-in per device

Date: 2026-12-12. Status: proposed. Adds to the error log (`POST /log`, `error_log`, Settings > Error
log) and to SECURITY.md's "nothing leaves the house" rule.

## Context

F71 asks for crash and error reporting to Sentry or a self-hosted GlitchTip (which speaks Sentry's
API), off unless the person says yes. The player already sends every problem it sees to the hub's own
log, and the hub logs its own warnings and errors there. Two ways to reach an error service from the
web app: the Sentry browser SDK, loaded after a yes, or a sender through the hub.

## Decision

1. **The hub forwards; the browser never talks to the error service.** The DSN is a hub variable
   (`RENAISSANCE_SENTRY_DSN`) and never reaches a browser. The web app adds one field to the entries it
   already sends: `share: 'errors' | 'playing'`, stamped from this device's answer when the problem
   happened. The hub stores every row as before and forwards the shared ones as Sentry envelopes
   (`POST <host>/api/<project>/envelope/`, `X-Sentry-Auth` with the public key). Chosen over the SDK
   because it is smaller and safer: about 60 bytes in the shell instead of a 25 kB or larger lazy chunk;
   no third-party script, CSP change or extra origin; one scrubber on the hub instead of one per app;
   the DSN, sample rate and limits are set once for the house; the mobile app gets it by sending the
   same field. What is lost: the SDK's automatic stack traces with source maps and its session data,
   neither of which this log carries today.
2. **Opt-in per device, asked once.** Settings shows the question until it is answered (Send reports /
   No thanks, with an "include what was playing" box), then a switch. The answer is kept in
   `localStorage` (`renaissance.crashReports`); nothing is marked shared before it, and a problem
   reported before a yes is never forwarded later. With no DSN on the hub, the option says reports go
   only to the hub's own log (which is where the player's problems already went).
3. **Scrubbed on the hub** (`apps/hub/src/report/scrub.ts`), on every string, field, header and
   breadcrumb, each string cut to 2,000 characters before any pattern runs. URLs keep their path only
   (percent-encoded ones are decoded first); `api_key=`, `"token": "…"`, `password: …`, Jellyfin's
   `Token="…"`, bearer and basic credentials, JWTs, IP addresses, `host:port`, house host names
   (`.lan`, `.local`, `.home.arpa`, `.internal`, …), the host a DNS or socket error names, e-mail
   addresses and long hex or base64 runs are blanked, and so are, in any case and on word boundaries,
   the house's profile names and the configured services' host names, keys and passwords. Fields
   whose names say token, key, password, secret, auth, cookie or session are dropped; so are fields
   that name a person or a server. Song, album, artist, search, id, file and path fields are dropped,
   a song named in the detail is blanked in the message and Deezer ids lose their number, unless the
   device ticked "include what was playing"; breadcrumbs (earlier problems in the same report) never
   keep a song. Headers are an allow-list (`user-agent`, `accept-language`, `content-type`). A
   client's `kind` must be one the player uses (else `other`), and its build is kept only when it is a
   commit SHA. No `user`, `server_name` or IP is set on an event.
4. **The hub's own errors** (level error, not warnings) are forwarded when a DSN is set: setting the
   DSN is the house admin's yes for the hub. Their log lines carry titles and paths in free text, so
   only codes leave: the fixed message, `kind`, and `reason`, `status`, `service`, `code`, `method`,
   `url` (path) and the like. They are forwarded before the error-log row is written, so a database
   that cannot be written is still reported.
5. **Limits.** A sample rate (`RENAISSANCE_SENTRY_SAMPLE_RATE`, default 1), a house-wide token bucket
   (`RENAISSANCE_SENTRY_PER_MINUTE`, default 30), one event per problem a minute, a pause for the
   service's `retry-after` on 429, and a 5 s timeout, all checked before any scrubbing runs. The forwarder's own failures go to the
   container log only, never to the error log, so a dead service cannot feed itself.
6. **Release** is the web build's SHA (`VITE_BUILD_SHA`, set by the release workflow) for player
   events and `RENAISSANCE_BUILD_SHA` (else `hub@<version>`) for the hub's.

## Consequences

- `POST /log` and `GET /log` are unchanged for existing clients; `share` is optional.
- `GET /log/reporting` (any profile) says whether the hub forwards and to which host name, so the
  question can say where reports go before the person answers.
- An error service sees scrubbed messages and fields, never the raw row. The raw row stays readable to
  admins in Settings as before.
- The mobile app has no error log yet; when it gets one it sends the same `share` field.
