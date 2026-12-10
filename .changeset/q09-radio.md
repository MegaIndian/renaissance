---
'web': minor
'@renaissance/core': minor
'@renaissance/design': minor
---

Artist radio and song radio (F43). "Artist radio" on an artist page, "Song radio" in every song's menu (album rows, search results, the queue, now playing) and the Radio button on the now-playing screen start a queue that does not end: songs like that artist or that song. Jellyfin's InstantMix proposes them (the artist's or the song's mix, and from the second batch a mix around the song playing now, with the library's own songs of that artist and genres behind them) and core scores them: favourites and songs played often or in the last 30 days come up, a song played in the last hour goes well down, the seed's own artist takes at most 4 songs of 10 and any other artist 2, and the same artist does not play twice in a row when another can go between. With three songs left the radio adds ten more, never a song it already queued. The queue says "Artist radio: <name>" or "Song radio: <title>" with a Stop radio button (the songs already queued stay; undo brings the radio back), playing anything else ends it, and a reload carries on. In simple mode the buttons read "Play more like this", and Home has one "Play more like this" button that starts a radio from the song playing, else the last one played or liked. Strings in English and Gujarati; a `radio` icon in the design package.
