# ADR 0022: AirPlay through the audio session's route, with the system picker

Date: 2026-12-12. Status: accepted.

## Context

F50 asks for AirPlay from iPhone, iPad and Mac. The phone plays through react-native-track-player
(RNTP, ADR 0014), whose AVPlayer comes from SwiftAudioEx 1.1.0. SwiftAudioEx sets
`avPlayer.allowsExternalPlayback = false` on every AVPlayer it makes (and makes a new one after a
failed item), so AVPlayer's own external playback mode, where the AirPlay receiver fetches the
stream URL itself, is off. RNTP sets the audio session's category, mode, route sharing policy and
options from `setupPlayer` on every `play()`. Two parked changes on the same base touch RNTP's
player: the equalizer (ADR 0020) puts an audio tap on every item RNTP hands its AVPlayer, and
crossfade (ADR 0021) plays the outgoing tail on a second AVPlayer. On the web, Safari has an AirPlay
picker per media element (`webkitShowPlaybackTargetPicker`) and the player uses two elements, one
playing and one buffering the next song (F21).

## Decision

1. **The phone sends the session, not the player.** `setupPlayer` gives RNTP the `playback`
   category with the `longFormAudio` route sharing policy (`AIRPLAY_SESSION` in
   `apps/mobile/src/lib/airplay.ts`; RNTP's native code reads `iosCategoryPolicy` though its types
   omit it). iOS then routes the whole session to an AirPlay 2 target picked in the app's route
   sheet or in Control Center, AVPlayer keeps decoding on the phone, and nothing in RNTP restarts
   when the route changes. `allowsExternalPlayback` stays as SwiftAudioEx sets it: turning it on
   would need a fork or a swizzle of RNTP's AVPlayer, would hand the receiver a URL carrying the
   API key (ADR 0011), and would bypass the equalizer's tap and the crossfade mix, which run only
   while AVPlayer renders the audio itself.
2. **The button is the system's.** A local Expo module (`apps/mobile/modules/renaissance-airplay`)
   wraps `AVRoutePickerView` as a view and reports the session's current output (`currentRoute`)
   and its changes (`onRouteChange`), plus `deviceName` (`iPhone`, `iPad`, or `Mac` for the iPad
   app on a Mac). No npm package: the maintained route-picker packages trail Expo SDK 58, and the
   module is about 80 lines. Its `ios/` sources live in the module folder, as the equalizer's and
   crossfade's do; the app's generated `ios/` folder stays untouched (prebuild makes it). Core's `@renaissance/core/airplay` names the route (`routeName`), says
   when it is away from the device (`isAwayRoute`) and when the phone shows the button
   (`showRoutePicker`: iOS with the module, never Android or the web build).
3. **Safari keeps the song on the element that is on AirPlay.** `DomAudioPort.takeOver` refuses
   while the playing element's `webkitCurrentPlaybackTargetIsWireless` is true, so core loads the
   next song into that element instead of switching to the spare one, which would start on the
   computer's speakers. The button lives in its own chunk, loaded only when the browser has
   `WebKitPlaybackTargetAvailabilityEvent`, and shows only after an element reports a target (or
   while the song plays on one). Safari tells no target's name, so the web says "Playing on an
   AirPlay device".

## Consequences

- With the equalizer (ADR 0020): the tap should keep running, since AVPlayer renders the audio on
  the phone and the session carries it to the receiver. Its curves are kept per output and name an
  `airplay` kind, so a receiver gets its own curve. Not yet checked on a real target.
- With crossfade (ADR 0021): the tail AVPlayer shares the app's audio session, so both players
  should go to the same AirPlay target and the overlap reach it mixed. A route change in the middle
  of a fade may cut the tail short. Not yet checked on a real target.
- On the web, while on AirPlay the next song is not gapless (it loads into the playing element).
- The Simulator has no AirPlay targets: the picker opens and lists only the Mac's output there. A
  real target needs a real iPhone or iPad, which needs the Apple developer membership.
