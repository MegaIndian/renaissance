---
'web': minor
'@renaissance/core': minor
'hub': minor
---

Find my server: the sign-in screen's new button lists each Jellyfin it can reach (saved servers, the hub's own, the page's host, jellyfin.local) as a card to tap. The address field now takes a bare name or IP (tried on Jellyfin's port 8096 and on https), a Tailscale `*.ts.net` name or any https link, and says when the text is a Quick Connect code, when the server is not Jellyfin, when an https page cannot reach a plain http address, or when a certificate is not trusted. The hub answers `GET /server-info` with its Jellyfin address.
