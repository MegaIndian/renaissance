# ADR 0017: Casting is another output of the one player

Date: 2026-12-12. Status: proposed (F51, web). Adds to ADR 0011, which it does not change.

## Context

F51 sends music to a Chromecast or Google TV. The Default Media Receiver fetches a stream URL
itself and plays one item; the queue, shuffle, repeat, play reports and the controls already live in
core's `Player`, over an `AudioPort` per platform. A second player for the TV would duplicate all of
that and leave two queues to reconcile when casting stops.

## Decision

1. Casting swaps the player's output, not the player. `Player.setOutput(output, resume)` moves the
   current song to another `AudioPort` (with its own network class and direct-play codecs) from the
   same position, and `setOutput(null)` brings it back. The queue, the play reports and every control
   stay where they are.
2. Core's `RemoteAudioPort` (`@renaissance/core/remote-audio`) is that port for any receiver that
   fetches the stream itself. It turns the receiver's states into the player's events: `finished`
   is the end of a song, so the queue loads the next one on the TV; the idle of a song being
   replaced is ignored. It holds no spare slot, so casting is not gapless.
3. While casting, direct play is limited to the codecs the Default Media Receiver plays (MP3, AAC,
   FLAC, Opus, Vorbis, WAV) and the network counts as Wi-Fi; everything else is transcoded to MP3 by
   Jellyfin.
4. On web, the Cast SDK is loaded from Google only when someone presses the cast button, which shows
   only in Chrome and Edge on a secure page, or when a page reloaded while casting rejoins the TV.
   The cast code gets the page's player, store and helpers handed in rather than importing them, so
   the shell's chunks are unchanged.
5. The page's Content-Security-Policy allows exactly the three scripts Google's sender loads, by
   full path: `www.gstatic.com/cv/js/sender/v1/cast_sender.js`, the framework it adds
   (`.../cast/sdk/libs/sender/1.0/cast_framework.js`) and Chrome's versioned sender under
   `.../eureka/clank/`. The sources carry no scheme on purpose: the sender adds the other two by
   protocol-relative address (`//www.gstatic.com/...`), so on a plain-http page they are requested
   over http, and a scheme-less source matches the page's own scheme and its https upgrade (CSP3
   "scheme-part match"): http or https on an http page, https only on an https page. The http page
   that can cast is `http://localhost` or `http://127.0.0.1` (secure contexts; an http LAN address is
   not one, so the cast button says why and the sender never loads there). On those, the framework
   and the `clank` sender come from gstatic unencrypted once Cast is pressed: accepted, since the
   sender loads only on that press or a rejoin, and an https page is unaffected. Nothing else on
   gstatic, no `unsafe-*`, no frames: the sender adds none. Its last fallback, the old Cast
   extension's `chrome-extension://` sender, is tried only when no `clank` sender loads; it is not
   in the policy, and only an installed extension with those ids could answer it. Connections are
   already `connect-src *`.
   `e2e/cast.spec.ts` loads the built page on `http://localhost` and `http://127.0.0.1` with a
   stand-in sender that adds its scripts by protocol-relative address as the real one does, and
   checks the page's own policy lets those load and blocks the rest. The `clank`
   entry stays a folder: the sender picks the file by Chrome's version. The paths hold only after
   no redirect: CSP stops checking paths once a request has been redirected to another origin, so
   the server must not redirect script requests from its own origin elsewhere (it does not).
6. The stream URL handed to the TV is the Jellyfin server's own address, never a helper next to the
   page (the picture-free `/flac` proxy sits behind the player's VPN name, which a TV cannot
   resolve), and an address the TV would read as itself (`localhost`, `127.x`, `::1`) is refused
   before anything is sent, with a sentence saying so. It carries the token in the query
   (ADR 0011). It goes from the browser to the receiver over the Cast channel, which is encrypted;
   the app never logs it. Image URLs stay anonymous (ADR 0008).
7. The TV is the truth about what plays. Each song is sent with its id; a page reloaded while
   casting loads the SDK, which rejoins this site's session by itself (origin-scoped auto-join), and
   the queue moves to the TV's song at the TV's position and play state (`Player.adopt`), without
   sending it again or counting a play. Nothing plays on the device meanwhile, and the cast button
   stays free (a press picks a TV instead). A song already playing here wins, a session the SDK
   joins after the rejoin gave up (ten seconds; the TV was turned off) is left alone, and casting is
   then forgotten. Signing out, here or in another tab, ends the cast session and the rejoin.

## Consequences

- The receiver holds the token for as long as the URL is in use, as Jellyfin's own cast support
  does. Signing out ends the cast session and revokes the token on the server; a stream the TV
  already has open may still play to its end.
- The token is readable by more than the TV: the media's address is part of the receiver's media
  status, which any device on the home network can read (a sender joining the same Cast session,
  or anything speaking the Cast protocol to the TV on port 8009), and with it act as this user on
  Jellyfin until the token is revoked. Jellyfin (10.x and 12) has no short-lived or
  stream-scoped tokens: an access token is per device and lasts until revoked, and API keys are
  server-wide. What reduces it: the token is the device's own (revoking that device in Jellyfin's
  dashboard, or signing out, ends it), casting is only offered on a secure page, and
  the address is never logged. A per-cast token would need a second sign-in with the password for
  every cast; a stream-only token would need a Jellyfin plugin or a proxy that mints signed stream
  URLs. Both are left for later; until then the exposure is limited to the home network's Cast
  devices and is documented here.
- The Jellyfin address must be reachable from the TV: a server signed in to as `localhost` is
  refused with a sentence; one the browser reaches only through a VPN the TV is not on fails to
  load on the TV ("Could not cast"). FLACs cast in full, embedded pictures included, since the TV
  cannot use the `/flac` proxy.
- A server that serves the page with its own `Content-Security-Policy` header must allow the same
  three scripts, or the header's stricter policy wins and casting fails to start. The player's
  current `serve.mjs` sends none, so the page's meta policy is the only one.
- A song stopped from the TV's remote or another phone shows as paused in the app, and the next
  play sends it to the TV again from the same spot. The TV's volume is shown on the slider while
  casting and is not kept as the browser's own volume.
- A refresh while casting rejoins the TV and shows its song and spot; the song never plays in two
  places. A TV playing a song this queue does not hold (another device's) leaves the queue as it
  is, and its reports are ignored until the page sends a song.
- The TV reports a volume set from the app back (sometimes before the call returns); that echo is
  ignored, so the slider and the TV cannot set each other in a loop.
- A load the receiver drops for a newer one (Next pressed twice quickly) settles quietly instead
  of marking the song as failed.
- This is the web half of F51. The cast button exists on web only until the mobile row adds its
  own (RNTP and the native Cast SDK), which can reuse `RemoteAudioPort` with its own
  `RemoteControl`; until then the screens differ there, by design.
