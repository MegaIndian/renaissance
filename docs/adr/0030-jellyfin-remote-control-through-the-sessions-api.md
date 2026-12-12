# ADR 0030: Jellyfin remote control through the Sessions API

Date: 2026-12-12. Status: proposed (parked PR, F57). Numbered 0030 because open PRs already use 0015
to 0029.

## Context

A household plays music on more than one Jellyfin app: the TV's Jellyfin client, a phone's. F57 asks
for "play on another Jellyfin client" from Renaissance: send what is playing here to the TV, control
it from the player bar, and bring it back. This is not the hub-based hand-off between Renaissance
devices (PR #51), nor Chromecast (PR #71, ADR 0017), which streams to a receiver Renaissance drives
itself. Here the other app plays from the server on its own; Renaissance only tells it what to do.

Jellyfin already offers this to every client: `GET /Sessions?controllableByUserId=` lists the
sessions the user may control, each with `SupportsRemoteControl`, `PlayableMediaTypes`, the song
playing and its `PlayState`; `POST /Sessions/{id}/Playing` with `PlayCommand=PlayNow`, `ItemIds`,
`StartIndex` and `StartPositionTicks` starts a queue; `/Sessions/{id}/Playing/{Pause|Unpause|
NextTrack|PreviousTrack|Seek|Stop}` and `/Sessions/{id}/Command` (`SetVolume`) control it.

## Decision

1. **Core owns the protocol.** `@renaissance/core/remote-sessions` (a subpath, so the web shell does
   not carry it) parses the session list (controllable, plays audio or names no media types, never this
   app's own device id, sorted by device name), maps each control to its call, and holds a
   `RemoteControl`: the session list, the controlled session's last state with controls applied on top
   at once, a clock-driven position, and where "Play here" picks up. The transport is handed in, so
   mobile can reuse it.
2. **Polling, not the socket.** The list is fetched every 30 s while the tab is visible, every 2 s
   while a session is controlled, and when the picker opens. A listing asked for before the last
   control never overwrites the state that control set. A controlled session missing from three
   polls in a row is shown as lost; "Play here" still works from its last state. The socket's
   `SessionsStart` subscription could replace the fast poll later without changing the core API.
3. **At most 100 songs are sent**, a window from a little before the current one, because every id
   rides in the URL.
4. **The player bar is the remote surface.** Choosing a device sends the queue and position, pauses
   the local player and swaps the bar for the remote bar (song, "On <device>", previous, play or
   pause, next, scrubber and volume on wide screens, Play here, and a close that stops controlling
   and leaves the other app playing). A song started here while remote goes to the other app. "Play
   here" pauses the other app and resumes locally at its song (found in the local queue, or fetched
   and put after the current song) and position. Each of these toasts with an undo.
5. **Web loading.** The button and the remote bar are one lazy chunk with a `remote` strings
   namespace; the shell holds only a boolean store (`lib/remote-mode.ts`). Simple mode shows the
   button only once a controllable session exists; advanced mode always.

## How it combines with Chromecast (PR #71)

Both live in the player bar's output area. When both land, the bar gets one "Play on…" menu: Cast
devices from #71's `CastButton` and Jellyfin sessions from this picker, each row naming its kind. The
two remote modes stay separate: Cast moves the audio into `Player.setOutput` (the local queue keeps
driving), while a Jellyfin session owns its own queue and the bar only mirrors it. Choosing one ends
the other first.

## Consequences

- No new server, key or hub route; the Jellyfin token already in the browser is enough.
- Commands go to real household devices. Tests use a stand-in (`apps/web/src/test/fake-sessions.ts`)
  in unit tests and in `e2e/remote-control.spec.ts`; trying it against a real TV needs the household's
  agreement first.
- The remote's queue is the other app's: shuffle, repeat and queue edits in Renaissance do not reach
  it while remote.
