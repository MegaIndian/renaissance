# ADR 0028: The Apple Watch remote: a SwiftUI target from a config plugin, the phone over WatchConnectivity

Date: 2026-12-12. Status: accepted.

## Context

F54 asks for an Apple Watch companion that controls the phone: the song, artist, artwork and
progress, play and pause, next and previous, the volume on the Digital Crown, and a heart that
favourites the song in Jellyfin, also while the phone app is in the background. Playback on the watch
itself is a later feature (Q65). The app has no native folders in git (ADR 0014): `ios/` comes from
`expo prebuild`, so a watch target has to come from config too.

## Decision

1. **The watch app is a SwiftUI target added at prebuild by `@bacons/apple-targets`** (5.0.0, peer
   `expo >= 52`, a dev dependency; not an Expo SDK package, so `expo install --check` leaves it alone).
   Its sources live in `apps/mobile/targets/watch/`; `expo-target.config.js` names the target, its
   bundle id (`<app>.watchkitapp`), watchOS 10, the icon and the accent (the dark theme's primary,
   kept equal by a test). The plugin writes `Info.plist` and `Assets.xcassets` there at prebuild; both
   are ignored by git. The project gets the watch app as a dependency of the phone app, embedded
   under "Embed Watch Content", so one `xcodebuild` of the phone scheme builds both.
2. **The phone side is a local Expo module, `modules/renaissance-watch`**, beside RNTP rather than in
   it: one `WCSession` for the app, `setState` from JavaScript, `onCommand` and `onStatus` back. The
   latest state goes out as the application context (a watch app opened later reads it at once) and
   as a message while the watch app is open. The watch asks for the state when it opens; the native
   side answers that from its last copy without waking JavaScript. The session starts at launch
   (an app delegate subscriber), before JavaScript runs, and presses that arrive before the bridge
   listens are kept (up to eight, for 30 seconds) and handed over when it does. Each press asks iOS
   for ten seconds of background time, so an app that iOS had suspended (paused, in the background)
   runs the press and sends the state back.
3. **JavaScript owns the protocol** (`src/lib/watch-protocol.ts`), versioned (`v: 1`). The phone sends
   one state: song id, title, artist, position with the time it was read, length, playing, buffering
   (playing but waiting for audio: the watch shows Pause and does not count on), player
   volume, liked, whether there is a previous and a next song, and an artwork URL. The watch counts
   the position on by itself, so a state that only moved the clock is not sent; a seek, a new song or
   any other change is. The watch sends `play`, `pause`, `next`, `previous`, `volume` with a value and
   `like` with the song id and the state it wants: no toggles, so a press that arrives late or twice
   does one thing. A like for a song that is no longer playing is dropped and answered with the
   current state. Every press carries an `id` that rises (the watch's time in ms); the phone drops a
   press older than one it already applied and echoes the last applied one in each state as `ack`.
   The watch ignores a state whose `ack` is behind its own last press, for up to 30 seconds (then the
   press is taken as lost), so a late state cannot undo a press on screen. On the paired simulators
   WatchConnectivity took from under a second to about a minute to deliver, and without this the
   watch's volume and play button jumped back and forth. Shared JSON fixtures in `watch-tests` are
   read by both the Jest and the Swift tests.
4. **The artwork URL never leaves the phone.** The phone fetches the image, shrinks it to 120 px and
   sends the JPEG bytes (a few kilobytes), so the watch needs neither the server address nor a token.
5. **The Digital Crown sets the player volume** (core's `Player.setVolume`, RNTP's volume), not the
   phone's system volume, which iOS does not let an app set. The crown sends at once, then at most
   every 150 ms with the last value.
6. **The heart uses the phone's favourite path** (`setFavorite` in `lib/actions.ts`, the same one the
   screens' hearts use): the library changes at once, Jellyfin is told, a failure rolls it back, and
   the watch gets the heart as it then stands. A song the library does not hold keeps the heart the
   watch set, or the old one after a refusal. No toast: the person is on the watch.
7. **The watch's words are its own `Localizable.strings`** (`targets/watch/en.lproj`, `gu.lproj`),
   an exception to the rule that strings live in core's catalogs: a watchOS app reads its bundle's
   string tables, not the JSON catalogs, and it holds no JavaScript. A Jest test fails when the two
   languages do not have the same keys. The phone's Settings line is in core's `settings` namespace.
   The watch's two colours (accent, danger) are the dark theme's tokens, written into the target
   config because it runs in plain Node at prebuild; a test keeps them equal to `packages/design`.
8. **The watch's view model has no WatchKit or WatchConnectivity in it** (`targets/watch/Model`), so a
   Swift package in `watch-tests` links that folder and runs its XCTest cases on the Mac with
   `swift test`.

## Consequences

- Building needs a prebuild and an Xcode with the watchOS SDK; running on a simulator needs a watchOS
  simulator runtime and a paired iPhone and watch simulator. A real watch needs an Apple Developer
  membership for signing; the simulators do not.
- While the phone app is running, in front or in the background, presses reach it. On the paired
  simulators that took from under a second to about a minute (the simulators' relay, not the app);
  a press that gets no answer in 30 seconds puts the watch back on the phone's last confirmed state
  with "did not answer". If iOS has ended the app, a press wakes it in the background; the saved
  queue comes back paused and a Play from the watch starts it, if iOS lets a background app start
  audio then.
- Android has no watch remote; Wear OS would be its own feature.
- The JS protocol and `RemoteModel.swift` change together; the fixtures fail both test suites when
  one side drifts.
