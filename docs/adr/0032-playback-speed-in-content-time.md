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
5. **Timers tied to the content.** A timer that ends at the end of this song, or after an amount of
   content, runs `wallSeconds(remainingContent, rate)` of real time (core helper), recomputed when
   the rate changes; a timer set in clock minutes is not affected. The sleep timer (F28) is on the
   parked PR #57, not on main, so nothing on main uses the helper yet.

## Consequences

- One speed for all talk, not one per show.
- A song tagged plain "Comedy" (a parody album) is talk: it starts at the talk speed, and a change
  made on it is the talk speed. The genre list names Comedy because F29 does.
- The library sync asks Jellyfin for `Audio` items only, so `AudioBook` items in a books library do
  not reach the web app's queue, and the web app passes no library type; there, talk is found by
  genre (or by item type on lists that return other types).
- An unpinned music speed lasts for the song, repeat one and a retry included; the next song is 1×.
- Web only in this change. The mobile app (parked PR #34) is untouched; detection, memory and the
  `Player` rules are in core, and its port gains the speed by implementing `setPlaybackRate`.
