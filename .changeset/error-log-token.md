---
'@renaissance/core': patch
'hub': patch
'web': patch
---

Settings, Error log no longer shows or copies a Jellyfin token: tokens, keys, passwords and JWT-looking values are taken out of each entry before it is shown, copied, sent to the hub or stored there, and the hub's answers leave them out of rows it kept before.
