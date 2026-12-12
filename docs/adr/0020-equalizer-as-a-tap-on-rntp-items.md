# ADR 0020: the mobile equalizer is an audio tap on react-native-track-player's items

Date: 2026-12-12. Status: accepted. Refines ADR 0003 for the equalizer on iOS.

## Context

ADR 0003 planned the DSP as an `AVAudioEngine` graph with `AVAudioUnitEQ`. react-native-track-player
4.1.2 plays through SwiftAudioEx, which owns a single `AVPlayer`; `AVPlayer` does not route through an
`AVAudioEngine`, so an `AVAudioUnitEQ` cannot be inserted without replacing RNTP's player (a fork) or
the playback engine. Streams from Jellyfin are progressive HTTP (`TranscodingProtocol=http`), not HLS.

## Decision

A local Expo module (`apps/mobile/modules/renaissance-eq`) exchanges `AVPlayer.replaceCurrentItem(with:)`
for a version that also gives each new `AVPlayerItem` an `AVAudioMix` with an `MTAudioProcessingTap`.
The tap runs ten RBJ peaking filters (one octave, 31 Hz to 16 kHz) and the preamp on the item's float
samples. RNTP, its queue and its media session are unchanged. JavaScript sends the curve for the output
playing now; the curve, presets and per-output memory live in `@renaissance/core/equalizer`, where the
clipping guard uses the same filter formulas to find the curve's real peak.

## Consequences

- Taps work on progressive files and streams, not on HLS. If the app ever plays HLS, the equalizer is
  silent there and this decision is revisited.
- A curve change applies at the next audio buffer, without a fade.
- Android has no implementation yet: `android.media.audiofx.Equalizer` on RNTP's audio session needs
  the ExoPlayer session id, which RNTP 4.1.2 does not expose, and gives the device's own band count
  (usually five), not ten. The screen says the equalizer is unavailable there.
- ReplayGain (F30) stays on the player volume, after the tap, so the two do not interact.
- Web is not part of this change. Its equalizer is the Web Audio chain ADR 0003 describes (ten
  `BiquadFilterNode`s) over the same `@renaissance/core/equalizer` state, with a screen of the same
  name, in a later change. Web has no output routes, so it keeps one curve.
