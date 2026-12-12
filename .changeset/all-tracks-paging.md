---
'@renaissance/core': patch
'hub': patch
'web': patch
---

Song lists read from Jellyfin no longer stop after the first page when the server leaves the song total out: mood tags (the hub's whole-library read), the library sync, its id lists and the stream-details pass read on until a short page, and stop if the server sends the same page again.
