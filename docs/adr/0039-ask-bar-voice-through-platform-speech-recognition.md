# ADR 0039: Voice for the Ask bar through each platform's speech recognition

Date: 2026-12-12 (Q34, F75 voice part).
Status: proposed (draft PR, parked). Builds on ADR 0007 (the hub holds the key), ADR 0010 (the intent
engine) and ADR 0014 (the mobile base).

## Context

F75 asks for an Ask bar where you can type or speak in English or Gujarati (Gujarati script or Latin
letters), on the phone and in the car. The hub's `/ask` already takes text and answers with cards
(ADR 0010). The question is how speech becomes that text, and where the audio goes.

## Decision

1. **Speech becomes text on the client, never on the hub.** The apps send `/ask` the recognized
   words exactly as typed words; the hub, the model and the fixed tools never see audio and need no
   change. A typed correction and a spoken request go down the same path.
2. **One state machine in core** (`@renaissance/core/voice`, `VoiceController`): idle, asking
   (the permission prompt), listening (with the words so far), failed (`denied`, `unavailable`,
   `language`, `network`, `nothingHeard`, `failed`). It stops after a pause in speech (1.8 s after
   the last words, 6 s when no word came), never listens past 30 s, and hands on what it heard when
   the engine is stopped and never reports an end. The platforms supply a small `SpeechEngine`
   (permission, start, stop, abort). The machine is tested with a fake engine and fake timers.
3. **Languages**: en-US, en-IN, gu-IN and hi-IN, chosen in a picker and remembered on the device.
   The first choice is Gujarati for the Gujarati app, else the device's region (India gives en-IN),
   else en-US. Gujarati spoken in Latin letters is not a recognizer language; it is recognized as
   en-IN or hi-IN text and the hub reads it as it reads typed Latin Gujarati.
4. **iPhone**: Apple's `SFSpeechRecognizer` through `expo-speech-recognition` (58.2.0, versioned with
   the Expo SDK, maintained, config plugin for the Info.plist strings). A local module was weighed
   and left out: the package covers permissions, partial results, on-device flags and the audio
   session, and a local module would repeat it. `requiresOnDeviceRecognition` is asked for first;
   a language with no on-device model on that phone (Gujarati on most iPhones) answers `not-allowed`
   before any audio is taken, and the engine then asks Apple's recognizer once. Music pauses while
   listening so the recognizer hears the person, and comes back when listening ends. The recognizer
   leaves the audio session in playAndRecord (measurement mode); after each session the engine puts
   it back to playback. The native events carry no session, so the engine keeps one session at a
   time and a new start waits (at most 1 s) for an aborted session's end. `NSMicrophoneUsageDescription` and
   `NSSpeechRecognitionUsageDescription` say in plain words when the microphone is used and where
   the words go; a refusal is answered with the reason and a Settings button.
5. **Web**: the Web Speech API (`SpeechRecognition`, prefixed in Chrome and Safari). The mic shows
   only where the browser has it (Firefox has none) and only once signed in. Its code and strings
   are a lazy chunk (`AskVoice`), so the shell carries only the support check and the button slot
   (+0.5 kB, 214.9 kB of 218 kB). Chrome sends the audio to Google's recognizer and Safari to
   Apple's or the device; the browser asks for the microphone itself.
6. **CarPlay**: not built. CarPlay audio apps get voice only through Siri (`INPlayMediaIntent`), as
   ADR 0026 (PR #101) records; there is no microphone or keyboard surface for an app's own Ask bar
   in the car. A Siri intent that turns "play X on Renaissance" into a library search is its own
   change and needs a real iPhone and car to test.
7. **Strings** live in the `answer` namespace (`answer.voice.*`), web and mobile, en and gu.

## Consequences

- The Simulator has no microphone input, so on iOS only the permission flow, the UI states and the
  typed path can be checked there; recognition itself needs a real iPhone (Apple membership).
- A Hindi or Gujarati utterance reaches `/ask` in that script. The hub's deterministic layer and
  recorded answers match whole words; live answers need the hub's Anthropic key.
- The phone's hub address is `EXPO_PUBLIC_HUB_URL`, else the signed-in server's host on port 8787.
  The "Ask: …" row shows only once that address answers `/health` (no token is sent for the check),
  so a Jellyfin behind a proxy with no hub beside it never receives Ask calls. There is no Settings
  field for the address yet.
- The phone asks `/ask` for one JSON answer (`stream: false` in the core client): React Native's
  fetch does not hand over the event stream as it arrives, so the streamed answer never came on the
  Simulator. The phone loses only the early `instant` event, which it does not use.
