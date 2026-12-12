# 0035: Bit-perfect output through a native engine in the desktop shell

- Status: accepted (parked with F33 / Q64, macOS slice; stacked on ADR 0024)
- Date: 2026-12-12

## Context

F33 asks for a bit-perfect or exclusive output option in the desktop app: the song's own samples at
its own rate and depth, with nothing resampling or mixing them. The web view's `<audio>` always goes
through the system mixer (CoreAudio's default output on macOS, the shared WASAPI engine on Windows),
so the page cannot do this. The desktop shell (ADR 0024) already runs native code beside the page.
Normal output must not change, the page must stay free of Tauri packages, the Jellyfin token should
not be handed around more than it is, and the Windows half has to wait until the PC has the MSVC
build tools (Sahil's call).

## Decision

- **A native engine in the shell** (`apps/desktop/src-tauri/src/audio`). It fetches the song's
  original file (`/Audio/{id}/stream?static=true`), decodes it with symphonia (FLAC, ALAC, WAV and
  AIFF PCM, MP3, AAC; anything else is refused) at the song's own rate and depth, and feeds an
  exclusive output through a lock-free ring. Nothing scales the samples: no volume, no mixing.
- **macOS output: CoreAudio hog mode.** The engine takes the device for this process alone
  (`kAudioDevicePropertyHogMode`), sets its nominal sample rate and physical format to the song's,
  and runs a HAL output unit fed 32-bit float at that rate. A float carries up to 24-bit integers
  exactly, so with no volume applied the device gets the song's samples. Integer mode is gone on
  modern macOS, so this is the usual route. Format choice (`format.rs`, pure and tested): the
  sample rate must match exactly (otherwise macOS would resample, so the device refuses); then
  integer at the song's depth, then the narrowest wider integer, then float. Songs over 24 bits
  are refused, since the ring carries 32-bit float.
- **Gapless where the format allows.** The song the player preloads is fetched at once and, when
  the decoder reaches the end of the current one, carries on in the same ring if the device format
  stays the same. A song at another rate lets the ring play out and ends; the player's next load
  re-locks the device at the new rate (a short gap).
- **Commands are never stuck behind the network.** The engine thread reads the song as it arrives;
  the command side raises an interrupt before it queues a load, seek, stop or device change, and
  a waiting read gives up for it. Pause and play also set a flag the device's render callback
  reads, so a pause is heard at once.
- **The page stays in charge of the queue.** The web player keeps its `AudioPort` interface. A
  shell-side switch (`OutputSwitch` in `lib/player.ts`, about 0.4 kB) puts either the DOM port or
  the bit-perfect port (`lib/desktop-output.ts`, a lazy chunk loaded only in the desktop app) under
  the player, moving the song and its place across when the setting changes. The bit-perfect port
  reads the item id from the stream URL the player built, hands the id to the engine and turns the
  engine's events (`state`, `time`, `format`, `ended` with the gapless next id, `error`; `time`
  and `ended` name their song, so late ones for a song the player left are dropped) back into
  the player's. A mid-song failure stops the song with the error and no `ended`, as the browser's
  player does.
- **Fallback is per song.** When the engine cannot play a song bit-perfect (the device lacks the
  rate or depth, the song has more than 24 bits, another app holds the device, the codec is
  outside the list, a Subsonic server),
  the port gives the device back and plays that song through the DOM port, and Settings says why.
  The next song tries the engine again. Network and server errors are the player's usual errors.
- **Bridge.** Nine commands on top of ADR 0024's eight, each with a permission in
  `permissions/bridge.toml`: `audio_settings`, `set_audio_settings`, `audio_connect`,
  `audio_load`, `audio_preload`, `audio_play`, `audio_pause`, `audio_seek`, `audio_stop`. The page
  sends the server URL (http or https, no user info) and token once with `audio_connect`, only
  while bit-perfect is on and only for a Jellyfin server; the shell keeps them in memory and sends
  the token in the `Authorization` header, never in a URL. After that the page names songs by id
  (hex and dashes, at most 64 characters), and the shell builds the one URL it fetches; redirects
  are not followed and songs over 1.5 GB are refused. Loading while the setting is normal is
  refused. Engine events reach the page through `window.__renaissanceDesktopAudio`, the same
  eval-a-fixed-function route as the tray's commands, with JSON the shell serialised.
- **Settings > Playback > Output** (desktop only, `components/DesktopOutput.tsx`, `desktop`
  strings): Normal or Bit-perfect, the device (system output or a named one), a plain note that
  other apps go silent and the app volume is off, and while a song plays "Bit-perfect: 24-bit /
  96 kHz" or the reason it went to normal output. The volume slider is held at full and disabled
  while bit-perfect plays. The setting is kept in the shell's config folder (`audio.json`).
- **Windows seam.** `output.rs` is the whole platform surface (`devices`, `open`,
  `ExclusiveOutput`). The Windows slice adds `wasapi.rs` (exclusive-mode `IAudioClient`,
  `IsFormatSupported` with WAVEFORMATEXTENSIBLE, event-driven buffers) behind the same three, and
  everything above it (decoding, ring, gapless, bridge, web) is shared. Other systems list no
  devices and Settings does not show the option.

## Consequences

- While a song plays bit-perfect, other apps' sound on that device stops (the system has no
  default output while the device is hogged), and the device's own volume is the only one. A paused
  song keeps the device; it is given back on stop, on sign-out, on switching to normal or to
  another device, ten seconds after the last song ends, and when the app quits (CoreAudio also
  frees it when the process ends).
- The engine holds the whole song in memory while it plays, and the next one once preloaded.
- Built-in Mac speakers offer only float physical formats, so the format line reads the song's own
  depth and rate ("16-bit / 44.1 kHz"); the device format is in the event for a USB DAC that
  offers integer formats.
- The device is named by its CoreAudio name: two devices with the same name cannot be told apart.
  The device's previous sample rate is not restored when it is given back.
- A queue change that replaces the preloaded song after the engine has already moved on to it
  without a gap is caught at the hand-over: the player's next start loads the new song, so the old
  one is heard for the tens of milliseconds the hand-over takes.
- CI checks the crate on Linux, where the macOS output is not compiled; the CoreAudio path is
  checked by the debug-only `RENAISSANCE_DESKTOP_AUDIO_SMOKE` run on a Mac.
