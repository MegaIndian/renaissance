# ADR 0040: Songs on the Apple Watch: the phone downloads them and hands the files over

Date: 2026-12-12. Status: accepted.

## Context

F55 asks for playback on the Apple Watch without the phone: songs, albums and playlists the person
picks on the phone, kept on the watch within a storage limit, played through the watch's Bluetooth
headphones, with Now Playing on the watch, plays reported to Jellyfin when the watch is back in
reach, and a way to remove them. The watch remote of F54 (ADR 0028) stays; the watch switches between
"Remote" and "On watch". ADR 0028 kept the server address and the token off the watch: the phone
fetches the artwork and sends bytes.

There are two ways to get a song onto the watch:

- **The phone downloads it and transfers the file** (`WCSession.transferFile`).
- **The watch downloads it from Jellyfin itself** over Wi-Fi or LTE, with a token the phone hands
  over.

## Decision

1. **The phone downloads each song and hands the file to WatchConnectivity.** The token never leaves
   the phone, as in ADR 0028:
   - No token at rest on the watch, where it could not be revoked separately or wiped with the phone
     app's sign-out. A token for the watch would be the person's own (Jellyfin has no
     narrower, download-only token), so a lost watch would hold full access to the account.
   - No second sign-out path to keep right.
   - It works for a watch without LTE and for a server reachable only from the home network or a
     VPN on the phone.

   The cost is speed: files travel over the phone's link to the watch, slower than the watch's own
   Wi-Fi, and only while the two are near. WatchConnectivity queues the transfers and carries on with
   the phone app in the background.

2. **A watch-sized copy, asked of the server without the token in the address.** Core's
   `portableAudioUrl` asks Jellyfin's universal endpoint for MP3 or AAC (an MP3 or AAC file at or
   under 192 kbps comes as it is; anything else is transcoded to MP3), so every file plays on the
   watch and a song takes about 1.4 MB a minute. The token goes in the `Authorization` header
   (`authorizationHeader`), not in the URL, so the address can be handed around and logged by the
   system without the secret.

3. **The phone's native module does the sending** (`SendQueue` in `modules/renaissance-watch/ios`):
   - JavaScript hands it the collection's list, each song's address and description, and the header.
   - It downloads one song at a time over an ephemeral `URLSession` (no cache, no cookies), into
     Caches. A redirect that changes the scheme, host or port is refused, so the header cannot follow
     one to another server or down to plain http.
   - It hands each file to `transferFile` with its description (title, artist, album, length, size,
     the collection, and the account: a random id per server and user, kept on the phone, so the
     watch holds neither the server's address nor the user id). The header is held in memory only
     while a download is still to come, and dropped on cancel and on sign-out. It is never written
     to disk or put in a message to the watch.
   - A failed download goes to the back of the queue and counts as failed after three tries. A
     failed transfer sends the same file again (the header may already be gone).
   - Files left over from a send the app did not see finish are swept on the next launch.
   - The queue has no UIKit or WatchConnectivity in it, so `watch-tests` runs it on the Mac.

4. **The watch keeps a library with a limit** (`targets/watch/Model/WatchLibrary.swift`):
   - Collections in the order sent, each song file stored once whatever holds it, in Application
     Support, excluded from backups.
   - File names come from the song id, cleaned to letters, digits, `-` and `_`.
   - The person picks the limit (250 MB to 4 GB, 1 GB to start).
   - A file that would go over the limit is dropped and the watch says it is full. The real size
     counts, not the phone's estimate. A lower limit deletes nothing; new songs wait for room.
   - The watch tells the phone what it holds and how much room is left (its application context).
     "Send to watch" skips songs already there and refuses, with the room needed and the room left,
     a send that would not fit. The collection's list goes even when every song is there already,
     so the album or playlist shows on the watch. A song refused for room is not shown as still on
     its way.
   - The watch plays MP3 and AAC by file extension. The phone names each file from the name the
     server suggests, or else its MIME type.

5. **The watch plays with a long-form audio session** (`.playback`, `.longFormAudio`):
   - watchOS sends long-form audio to Bluetooth headphones. When none is connected, activating the
     session shows the system's route picker; a refusal leaves the player stopped with "Connect
     Bluetooth headphones".
   - The app has the `audio` background mode. Its `Info.plist` is kept in git for that one key;
     `@bacons/apple-targets` keeps an existing file.
   - Now Playing is the system's (`WatchKit.NowPlayingView`, fed by `MPNowPlayingInfoCenter` and
     answering `MPRemoteCommandCenter`). It brings the route button and the crown's volume, and the
     watch face and the Now Playing app show the song too.

6. **Plays are queued twice, and reported with the time they happened:**
   - A song counts when it reaches the end, or after half its length or four minutes, whichever is
     less, of time actually heard.
   - The watch keeps its plays on disk (up to 1,000) and sends all of them as one user-info transfer.
     A batch still in WatchConnectivity's queue is replaced by the next one.
   - The phone keeps them (kv). Once they are written to its disk, it echoes the highest id it holds
     as `playsAck` in the state it sends the watch, and the watch drops those.
   - The phone reports each one with core's new `markPlayed` (Jellyfin's `POST /UserPlayedItems/{id}`
     with `datePlayed`), so the play count goes up and the last played date is when the song played.
   - A failure other than "no such song" leaves the play for another try five minutes later.
   - A play is reported only for the account that sent the song; another account's plays wait on the
     phone until it signs in.
   - The phone takes a play only with a server-shaped song id (ASCII letters, digits and dashes) and an
     id no more than a day ahead of its clock, so a damaged play cannot change the request's path or
     block the plays after it.

7. **Two pages on the watch, swiped between:** "Remote" (F54, unchanged) and "On watch": the songs
   playing there, the collections (tap to play, swipe to remove), the room used against the limit,
   and the limit. The last page used comes back.

8. **Strings:** the phone's are in core's `tracks` namespace (the song menu, the album and playlist
   pages) and `settings` (the Apple Watch line). The watch's are in its own `Localizable.strings`,
   en and gu, under the exception in ADR 0028.

## Consequences

- `ServerAdapter` gains `portableAudioUrl`, `authorizationHeader` and `markPlayed`; another adapter
  (Subsonic, #100) has to implement them.
- Sending needs the phone app able to run (in front or in the background) and the watch near the
  phone; a playlist of a hundred songs takes minutes over the link. A watch with its own network does
  not download by itself.
- The simulators have no Bluetooth headphones: there the long-form session plays through the Mac.
  The route picker and headphone playback can only be checked on a real watch, which needs the Apple
  Developer membership.
- Plays made while the watch is away from the phone reach Jellyfin once the two meet again and the
  phone reaches the server; until then they wait.
