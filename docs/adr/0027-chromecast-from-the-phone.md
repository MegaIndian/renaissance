# ADR 0027: Chromecast from the phone through the native Cast SDK

Date: 2026-12-12. Status: proposed (F51, mobile). Builds on ADR 0017 (casting is another output of
the one player) and ADR 0014 (mobile app base); changes neither.

## Context

F51's web half (PR #71) made casting a second `AudioPort` for core's `Player`:
`Player.setOutput(output | null, resume)` moves the current song to a receiver and back, and
`RemoteAudioPort` (`@renaissance/core/remote-audio`) turns any receiver that fetches the stream
itself into that port through a small `RemoteControl`. The phone needs the same behaviour on the
Default Media Receiver, from React Native, with Expo 58 and RNTP as they are pinned.

## Decision

1. The phone uses react-native-google-cast 4.9.1, the maintained wrapper of Google's Cast SDKs, with
   its Expo config plugin (no native folders in the repo). The plugin registers the Default Media
   Receiver (`CC1AD845`), the Bonjour services and the local-network prompt on iOS. Discovery starts
   only after the first press of the cast button, so the prompt appears then, not at launch.
2. `apps/mobile/src/lib/cast/control.ts` is the mobile `RemoteControl`: the session's
   `RemoteMediaClient` loads one song (`streamType: buffered`, `musicTrack` metadata with the cover),
   plays, pauses and seeks it, and its status and progress become the receiver's changes. Volume is
   the TV's own (the session's), which the phone's volume buttons also move while casting; the TV's
   volume is read every few seconds because the SDK sends no event when its remote changes it.
3. `apps/mobile/src/lib/cast/session.ts` mirrors web's `session.ts`: a started or resumed session
   moves the player's output to the TV (playing on if it was), Stop hands back at the same second and
   keeps playing, and a session the TV ends leaves the song paused on the phone. A session already
   running when the app starts is joined paused, so the song never plays in two places.
4. Core's cast part (`Player.setOutput`, `RemoteAudioPort`, the `cast` strings) is not on the mobile
   base branch. It is copied here from PR #71, with three additions: a `cast.noDevices` string, a
   load replaced by a newer one (a fast Next, Next) settling quietly instead of failing the song,
   and the receiver's reports ignored until the port has sent a song (a session joined paused).
5. The phone's `Container` list lets ALAC through, which the Default Media Receiver can't play; the
   mobile control swaps in the receiver's list on universal stream URLs, so Jellyfin converts those
   songs to MP3 for the TV.
6. The stream URL handed to the TV is the one the phone would play, with the token in the query
   (ADR 0011), as on web: it goes to the receiver over the Cast channel, which is encrypted, and the
   app never logs it. Signing out revokes the token on the server, which stops the TV too. Artwork
   URLs stay anonymous (ADR 0008).

## Consequences

- The queue lives in the app, as on web: the TV holds one song, and the app loads the next one when
  the receiver says this one finished. On iOS the Cast SDK suspends the session when the app goes to
  the background (its default), and with RNTP paused iOS may suspend the app; the TV then stops at
  the end of the song and the app loads the next one when it comes back. The receiver's own queue
  (`queueInsertItem`) is not used: it would be a second queue to keep in step with shuffle, reorder
  and removal.
- Lock screen and notification: on Android the Cast framework shows its own media notification and
  lock-screen controls for the session. On iOS the Cast SDK has no lock-screen surface; RNTP's item
  stays on the lock screen, paused, and its remote commands (PR #80) reach the player, which sends
  them to the TV.
- The mobile app has no volume slider, so volume while casting is the phone's buttons (the Cast SDK
  maps them to the TV) and the player's `setVolume`, which goes to the TV.
- "No Chromecast or Google TV found" shows a few seconds after the search starts, since the SDK
  reports no devices until it has looked. Pressing the button while a TV is being joined gives up on
  that TV.
- The Simulator has no Cast devices; the picker there only ever shows the empty state. The full test
  needs a real phone and a Chromecast or Google TV on the same network as the Jellyfin server.
