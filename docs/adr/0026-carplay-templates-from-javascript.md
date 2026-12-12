# ADR 0026: CarPlay lists are built in JavaScript and drawn by a small local module

Date: 2026-12-12. Status: accepted. Builds on ADR 0014 (mobile app base) for F52.

## Context

F52 asks for a CarPlay audio app: the library (artists, albums, playlists), recently played, mixes
and Now Playing, playing through the phone's own player and queue, and working while the phone app is
in the background. CarPlay audio apps are built from Apple's templates (`CPTabBarTemplate`,
`CPListTemplate`, `CPNowPlayingTemplate`) in a `CPTemplateApplicationScene`; no custom drawing.

`react-native-carplay`, the usual library, last shipped in June 2024 and declares React 17 or 18 and
the old architecture. The app runs React 19.3, React Native 0.88 (new architecture only) and Expo 58,
whose `ExpoAppSceneDelegate` already puts the phone on the scene life cycle.

## Decision

- A local Expo module, `apps/mobile/modules/renaissance-carplay`, holds the `CPInterfaceController`
  and turns plain list descriptions (id, title, rows with text, detail, image URL or SF Symbol,
  chevron, playing mark) into templates. Every tap goes to JavaScript as `onSelect`; the row keeps its
  spinner until JavaScript calls `finishSelect` (or 8 seconds pass).
- What the lists hold, how they page and what a row id means live in `@renaissance/core/car`, so
  Android Auto can use the same rows later. A list longer than the car's `maximumItemCount` (capped
  at 100) shows fixed pages of `max - 2` items with Previous and More rows that update the list in
  place. Pushing a template per page would hit CarPlay's limit of five templates deep.
- `apps/mobile/src/lib/carplay.ts` builds the lists from the same library snapshot, session and
  `Player` the phone uses. A song row plays its whole list from that song through
  `Player.playTracks`, then shows CarPlay's Now Playing template. Now Playing reads the system
  now-playing info that react-native-track-player keeps.
- A config plugin (`app.plugin.js` in the module) declares the CarPlay scene in Info.plist, adds the
  `com.apple.developer.carplay-audio` entitlement and adds the CarPlay scene delegate to the
  generated `SceneDelegate.swift`. When the car opens the app before the phone has, that delegate
  starts React Native in a window held off screen; when the phone's scene connects later, it adopts
  that window instead of starting a second React tree.
- Tabs: Library (Artists, Albums, Playlists), Recently played (the server's list, or the cache's when
  that is longer, as on Home) and Mixes (Shuffle all, then a server instant mix per artist heard
  lately, played most, or marked favourite). Now Playing's Up next button lists the queue after the song playing. A song row's id carries the song's id, so a tap on a list that changed since it was drawn plays the song the driver saw.

## Consequences

- A real iPhone needs Apple to grant the CarPlay audio entitlement to the developer team, then a
  provisioning profile that carries it. The Simulator does not check entitlements, so everything here
  was tried in the Simulator's CarPlay window only.
- Now Playing's play, pause and skip buttons act through the system remote commands. The base app
  turns those off (`capabilities: []`) until the remote-controls change (F25) turns them on, so until
  then Now Playing in the car shows the song, artwork and progress, and play and pause are done from a
  list or on the phone.
- Siri ("Play Kevin MacLeod on Renaissance") is not part of this change. It needs an
  `INPlayMediaIntent` handler (in the app since iOS 14, or an Intents extension, which Expo can only add
  as a second target with its own bundle id), the `com.apple.developer.siri` entitlement,
  `NSSiriUsageDescription`, and a search from the spoken name to library items. The Simulator cannot be
  given a spoken request by the test tools, so it would ship untested; it waits for a real device.
- The module is iOS only. On Android and web `RenaissanceCarPlay` is null and nothing runs.
