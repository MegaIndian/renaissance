# ADR 0015: Downloads in browser storage, a manifest beside them, and the file first

Date: 2026-12-10. Status: accepted. Adds to ADR 0008 (library cache) and ADR 0014 (app shell cache).

## Context

F34 and F38 ask for albums, playlists, artists and songs kept on the device for offline play on web,
with progress, pause, resume and retry, and the space shown. A browser offers three places for large
files: the Cache API, IndexedDB blobs and the Origin Private File System (OPFS). Only OPFS writes a
file in pieces to its place without holding it in memory, and it reports into the same quota as the
rest of the site, so `navigator.storage.estimate()` and `persist()` cover it.

## Decision

1. **The manager is core.** `DownloadManager` (`packages/core/src/downloads.ts`) is framework-free
   over three ports: file storage (size, open at an offset, remove, list), a manifest (one row per
   group and per song) and `fetch`. Mobile gives it its own storage later; tests give it fakes.
2. **One job per song, two at a time,** in the order the groups were asked for. A song in two groups
   downloads once and goes when the last group holding it is removed. A partial file is committed
   every 4 MB and on a pause; the next attempt asks for the rest with `Range: bytes=<size>-`. A 200
   answer replaces the file, a 416 or a `Content-Range` that starts elsewhere starts it over. Network
   failures and 5xx, 408, 429 are tried again after 1, 2, 4 and 8 seconds (capped at 30), then the
   song is failed; other 4xx fail at once. `QuotaExceededError`, from the file or the manifest, removes
   the partial file, fails the song and holds the queue until the person retries or resumes. The row
   keeps the bitrate a partial file was started at; a resume at another quality starts the file over.
3. **Per account, layout on web.** Downloads belong to one person on one server,
   `downloadAccount(serverId, userId)`; another person signing in to the same server in the same
   browser neither sees nor plays them. Files in OPFS `downloads/`, one per song, named
   `downloadKey(account, trackId)` (each id percent-encoded so `_` can join them). Manifest in IndexedDB `renaissance-downloads`:
   `groups` (album, playlist, artist or song, its song ids, paused, added at) and `records` (per song:
   the `Track` as asked for, state, attempts, failure, and once done the file's bytes, container,
   bitrate (0 is the original file) and date). On start the manager sweeps: a file without a row is
   deleted, a done row whose file is missing or the wrong size is queued again, a row no group holds
   is deleted.
4. **Quality.** `downloadQuality` in settings: `streaming` (default) follows the Wi-Fi streaming
   quality, so the original file through `/Items/{id}/Download` when that is lossless and a transcode
   capped at its bitrate otherwise; `original` always keeps the file. Either way a song whose codec
   the device does not play directly (or whose codec is not known) is kept as a 320 kbps transcode,
   since a download plays without the server. F35 (Settings > Downloads) adds fixed caps (`high`,
   `medium`, `low`: 320, 192, 128 kbps) and lists the finished songs whose file was kept at another
   bitrate than a new download would ask for (`outdated`); `redownload` marks them, and each stays
   done with its file, and playable, until its new download starts (a song a player uses waits).
5. **The file first.** The player asks `localUrl(track)` before the stream: a downloaded song plays
   from an object URL of its file, direct, whether or not the server answers. The page's policy allows
   `media-src blob:` for it. A song is marked downloaded only once its object URL exists. Removing
   the song playing (or the one after it) leaves its file until the player moves on.
6. **One tab downloads.** The queue runs in the tab holding the Web Lock `renaissance-downloads`.
   Another tab reads the manifest without sweeping, sends download, pause, resume, retry and remove
   to the downloading tab over the BroadcastChannel `renaissance-downloads`, reads the manifest again
   when told it changed, and takes the queue over when the first tab closes. A tab whose manager
   could not start lets go of the lock.
7. **Lazy.** The manager is its own chunk, loaded at start only when a hint in localStorage says this
   browser holds downloads; the shell carries the set of downloaded ids and the object URLs.
   A sign-out the person asked for removes the downloads with the library (F86).
8. **Wi-Fi only (F35).** `downloadWifiOnly` holds every download unless the network is Wi-Fi:
   the Network setting when it is not Detect, else the browser's `navigator.connection.type` where
   it gives one (Chrome on Android and ChromeOS), else a computer counts as Wi-Fi and a phone or
   tablet as unknown, which waits. Unlike playback it ignores `effectiveType`: a slow Wi-Fi is
   still Wi-Fi. Settings says which of these decided. A song that cannot start gets no source and
   waits for `kick()`; a change to mobile data stops the songs downloading (`interrupt`), keeping
   what arrived for a `Range` resume.
9. **Clear all (F35)** removes the signed-in account's groups, as Remove does for one (other
   accounts' stay, the song playing keeps its file until the player moves on). Its Undo asks for the
   groups again, so the files download again from the server; the confirm says so.

10. **Kept playlists (F37).** A playlist's download follows the server: its page has Keep
    downloaded instead of Download (off removes it, with an undo). After each library sync that
    finishes, and once at app open, the tab that downloads reads each kept playlist's songs and
    `DownloadManager.sync` applies the diff (`diffTrackIds`): songs added queue under the quality and
    Wi-Fi only rules, songs gone are deleted unless another group (a kept playlist, an album, an
    artist, a song downloaded by hand) holds them (`releasedIds`), the song playing keeps its file
    until the player moves on, and the group takes the server's order, name and artwork. A playlist
    the finished library sync no longer lists was deleted on the server: its download is removed and
    a notice says so (only once the server also answers 404 for its songs: the library's list can
    miss a playlist made during the sync, and a sign-out ending a sync is no finished sync). A
    playlist downloaded before F37 is kept too: a playlist marked for download follows the server.
    The kinds that follow the server are `KEEP_SYNCED_KINDS`; a smart playlist
    joins with its kind there and a source registered with `registerKeepSource` on web. Its page and
    Settings > Downloads show the status (`keepStatus`): synced, songs to download, waiting for
    Wi-Fi, offline, paused or failed; Settings lists the kept playlists with their sizes.

## Consequences

The Downloads screen is web only for now; mobile downloads (native storage behind the same ports) and
their screen come with the mobile offline work. Browsers without OPFS writable streams (Safari before 26) get no Download buttons and a sentence
saying a newer browser is needed. Offline mode (Q19: detection, a switch, the queue and screens
precached) builds on this; until then a screen opens offline only once the service worker holds it.
