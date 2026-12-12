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
   only in Chrome and Edge on a secure page. The cast code gets the page's player, store and helpers
   handed in rather than importing them, so the shell's chunks are unchanged.
5. The stream URL handed to the TV is the same URL the page plays, so it carries the token in the
   query (ADR 0011). It goes from the browser to the receiver over the Cast channel, which is
   encrypted; the app never logs it. Image URLs stay anonymous (ADR 0008).

## Consequences

- The receiver holds the token for as long as the URL is in use, as Jellyfin's own cast support
  does. Signing out revokes it on the server, which stops the TV too.
- The Jellyfin address must be reachable from the TV: a server the browser reaches through
  `localhost` or a VPN the TV is not on cannot be cast from.
- A song stopped from the TV's remote or another phone shows as paused in the app, and the next
  play sends it to the TV again from the same spot. The TV's volume is shown on the slider while
  casting and is not kept as the browser's own volume.
- A refresh while casting leaves the TV playing and brings the page back paused, so the song never
  plays in two places; pressing the cast button rejoins the TV. Until the page sends a song, the
  TV's reports about what it is playing are ignored, so the paused queue here stays as it was.
- A load the receiver drops for a newer one (Next pressed twice quickly) settles quietly instead
  of marking the song as failed.
- This is the web half of F51. The cast button exists on web only until the mobile row adds its
  own (RNTP and the native Cast SDK), which can reuse `RemoteAudioPort` with its own
  `RemoteControl`; until then the screens differ there, by design.
