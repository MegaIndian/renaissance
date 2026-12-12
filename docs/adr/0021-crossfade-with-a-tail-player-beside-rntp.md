# ADR 0021: crossfade plays the outgoing song's tail on a second player beside react-native-track-player

Date: 2026-12-12. Status: accepted. Adds to ADR 0003 (RNTP and a native audio module) and ADR 0014
(the RNTP `AudioPort`).

## Context

Crossfade (F32) needs two songs sounding at once for up to 12 seconds. react-native-track-player
4.1.2 plays one item at a time on one `AVPlayer` (iOS) or `ExoPlayer` (Android). The options were:
replace the playback engine, fork RNTP to give it two players, add a small second player beside it,
or fade one song out and the next in on RNTP without overlap. Replacing the engine or forking RNTP
was ruled out for this feature: either touches every playback path the other mobile features (remote
controls, ReplayGain, the equalizer) rely on.

## Decision

1. **The decision lives in core.** `transitionBetween(current, next, settings)` in
   `packages/core/src/crossfade.ts` says crossfade (and for how long), gapless (off, same album in
   track order with "Keep albums gapless" on, or too short a song) or end (the last song). A fade
   never takes more than half of either song. A skip by hand never crossfades; it gets a 150 ms fade.
2. **A tail player beside RNTP on iOS.** A local Expo module (`apps/mobile/modules/renaissance-crossfade`)
   owns its own `AVPlayer`. A few seconds before the fade it buffers the outgoing stream at the second
   the fade starts, silent and prerolled. At that second it plays from where RNTP is and fades itself
   out with a cosine curve. RNTP, its items and the audio session are not touched.
3. **An `AudioPort` around RNTP's.** `CrossfadeAudioPort` (`apps/mobile/src/lib/crossfade.ts`) watches
   the song's time, arms the tail, then mutes RNTP and reports the song as ended. Core's Player moves on
   as it always does (`takeOver` of the preloaded stream), and the port brings the next song up on RNTP
   with a sine curve, so the two together hold equal power. Core's Player is unchanged.
4. **Volume is multiplied.** The port keeps the volume handed down from above (the app volume, and the
   leveling gain once ReplayGain is in) and multiplies its fade into it; the tail starts at that same
   volume.
5. **No overlap where there is no tail.** On Android (no implementation yet), for a stream Jellyfin
   converts (`/universal`, where a second request could disturb the running conversion) and when the
   tail is not ready in time, the song fades out on RNTP and the next fades in over half the fade.
   Settings says so on a phone without the tail player.

## Consequences

- The tail is a second HTTP request for the outgoing file, for its last seconds only.
- The tail player does not go through the equalizer's audio tap (ADR 0020 attaches it to RNTP's
  items), so EQ changes the incoming song but not the fading tail. If both land, the tail can take the
  same tap in its own item.
- A pause, a seek or a skip during the fade stops the tail at once; RNTP comes back to full over the
  150 ms skip ramp. A skip during a fade dips from wherever the fade had got to.
- A volume change during the fade reaches the incoming song only; the tail keeps fading from the
  volume it started at, for at most 12 seconds.
- RNTP's own gapless move (an album in order, crossfade off) is not a skip: no dip.
- The fade starts from a JavaScript timer set from RNTP's once-a-second progress events; the tail
  seeks to RNTP's position when they differ by more than 80 ms.
- An Android tail would be a second `ExoPlayer` (Media3) in the same module, built and checked on an
  Android device or emulator.
