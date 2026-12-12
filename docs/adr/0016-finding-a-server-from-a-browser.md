# ADR 0016: Finding a Jellyfin server from a browser, and reading any address a person pastes

Date: 2026-12-12. Status: accepted. Adds to ADR 0015 (several servers and accounts).

## Context

F4 asks the sign-in screen to find a Jellyfin server on the local network and to accept the
addresses people actually have: a bare name (`truenas-scale`), an IP with or without a port, a
Tailscale MagicDNS name (`*.ts.net`), an https link copied from the Jellyfin web client's address
bar. Jellyfin's own discovery is a UDP broadcast on port 7359, which a web page cannot send, and a
browser says nothing about why a request failed (a refused port, an untrusted certificate and a
mixed-content block all look the same). The shell's first-load budget is 218 kB gzipped.

## Decision

1. **One parser in core.** `packages/core/src/discovery.ts` (subpath `@renaissance/core/discovery`,
   kept out of the core index so the shell never pulls it) turns what was typed into the addresses
   to try, best first. A typed scheme is kept as it is, with its port and path (one candidate, the
   field is not rewritten). Without one: a private name or IP (one label, `.local`, `.lan`,
   `.home.arpa`, `.internal`, an IP) is tried on `http://…:8096`, then https; a `*.ts.net` name on
   https first (Tailscale issues its certificate), then `http://…:8096`; a public name on https,
   then `http://…:8096`, then plain http. A port of 443 or 8920 means https, 80 means http. The
   web client's own page (`/web/index.html#!/…`), user details, a query, stray spaces and brackets
   are dropped. Six digits are a Quick Connect code typed in the wrong field and get a sentence of
   their own.
2. **Probing.** Every candidate asks `GET /System/Info/Public` (public, CORS-enabled on Jellyfin) at
   once; the first candidate in the parser's order that answers as Jellyfin wins, so a slower
   preferred address beats a quicker later one. One typed address waits 8 s at most. A failure is
   named as well as a browser allows: plain http from an https page is `needsHttps` without
   sending anything (except to loopback); an https address typed or saved, on a private name, that
   is refused is read as an untrusted `certificate` (the usual cause there; Node and React Native
   name the TLS error and are read from it); something that answers but is not Jellyfin's public
   info is `notJellyfin`; else `timeout` or `unreachable`. The screen tells the most fixable one,
   with the address as a link for the first two.
3. **"Find my server"** tries, within one 3 s deadline: every saved account's server, the last
   address typed, the hub's Jellyfin, the page's own origin, its host on 8096 and on https, and
   `http://jellyfin.local:8096`. Each Jellyfin that answered is a card (its own name, version and
   address); a tap fills the field and moves to the user name. A saved or hub address that failed
   only for a certificate or https says so; failures of guesses are not shown.
4. **`GET /server-info` on the hub** answers the Jellyfin address it was set up with, without a
   token: the person asking is not signed in, and the address is what every device in the house
   types. `RENAISSANCE_JELLYFIN_PUBLIC_URL` when set (the hub may reach Jellyfin by a container
   name), else `JELLYFIN_URL`, reduced to scheme, host, port and path.
5. **The shell stays as it was.** The parser, probe and Find my server live in the sign-in chunk;
   the old `serverFromAddress`, `withHttp` and `addressHasScheme` leave `session.ts`. Strings are
   in the `signIn` namespace.

## Consequences

- A bare `truenas-scale` or `192.168.1.20` signs in with no scheme or port typed; the http notice
  still shows before a password travels in clear text.
- A browser cannot see a Jellyfin it has no address for: Find my server finds the hub's, the saved
  ones and the page's host, not an unknown box on the network. The mobile app adds the UDP
  broadcast beside the same core module in phase 3.
- The `certificate` reading is a best guess in a browser, so its sentence also says the server may
  be off; the link lets the person open the address and see the browser's own warning.
