---
'mobile': minor
'@renaissance/core': minor
'@renaissance/design': patch
---

The phone app can level loudness (Settings, Playback, Volume leveling): Off, Each song, or Album, which keeps an album's quiet and loud songs as recorded while the album plays in order. Levels come from the songs' ReplayGain tags (MP3, FLAC, Ogg, Opus, M4A) and, for a song without them, from Jellyfin's own loudness scan. A preamp and a clipping guard sit beside the mode; leveling scales the volume you set and never raises a song past full volume.
