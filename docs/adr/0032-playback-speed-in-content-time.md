# ADR 0032: Playback speed in content time, remembered per item type

Date: 2026-12-12. Status: proposed (parked with the F29 PR).

## Context

F29 asks for a speed control (0.5× to 2×, pitch kept) for podcasts, audiobooks and other talk. Music
should not inherit a speed meant for a lecture, and a speed chosen on one episode should carry to the
next. Three things had to be settled: what counts as talk, where the speed is remembered so web and
mobile agree, and what position Jellyfin is told while the audio runs faster or slower than the clock.

## Decision

1. **Talk detection lives in core** (`packages/core/src/playback-speed.ts`, `contentKindOf`). An item
   is talk when its Jellyfin item type is `AudioBook` or a podcast type (`Track.itemType`, kept by the
   adapter only when the type is not plain `Audio`), when the caller says its library is a `books` or
   podcast library, or when any genre is a talk genre (Podcast, Audiobook, Spoken Word, Comedy,
   Stand-Up, Talk, Lecture, Speech, Audio Drama), compared without case, spaces, hyphens or a plural
   `s`. Exact genre names only, so "Comedy Rock" stays music.
2. **Memory rules live in core too** (`speedFor`, `rememberSpeed`), and the memory is two fields in
   `Settings`: `talkSpeed` (the last speed chosen on talk, default 1) and `musicSpeed` (a pin, default
   `null`). Talk always remembers; music remembers only while pinned, so a song starts at 1× unless
   the user kept a speed for all music. The `Player` applies the speed at every start (next, previous,
   the gapless hand-over, a restore) through an optional `AudioPort.setPlaybackRate`; a port without it
   plays at 1×, so the parked mobile port keeps compiling and can adopt it later.
3. **Positions are content time.** `HTMLMediaElement.currentTime` (and RNTP's position) is the place in
   the file whatever the rate, so the positions the player keeps, saves and reports are unchanged and
   `PositionTicks` never needs scaling. Progress reports still go every ten wall seconds, which covers
   fifteen content seconds at 1.5×. Jellyfin's resume point is therefore right on every client.
4. **Web port.** Both media elements take the rate as `defaultPlaybackRate` and `playbackRate`, with
   `preservesPitch`: a new `src` resets `playbackRate` to the default, and the preloaded element must
   hand over at the same speed. The MediaSession position state carries the rate so lock screens
   extrapolate correctly.

## Timers that depend on the song's end

The sleep timer (F28, parked PR #57) is not on main. When it lands, a timer that ends "at the end of
this song" or after an amount of content must wait `wallSeconds(remainingContent, rate)` of real time
(core helper), recomputed whenever the rate changes; a timer set in clock minutes needs no change.

## Consequences

- One speed for all talk rather than one per show; per-show memory can be added as a map keyed by
  album or series without changing the rules above.
- The library sync asks Jellyfin for `Audio` items only, so `AudioBook` items in a books library do
  not reach the queue yet; on a music library, talk is found by genre.
