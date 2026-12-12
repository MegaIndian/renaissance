# Demo Jellyfin

A Jellyfin container with four Creative Commons tracks (Kevin MacLeod, CC BY 4.0; see `music/LICENSE.md`)
for e2e tests and for contributors without a library.

```sh
node docker/demo/start.mjs            # downloads the tracks once, starts Jellyfin on http://localhost:8096,
                                      # completes the wizard, creates user "demo", adds the Music library,
                                      # starts a scan, prints the address and the password
node docker/demo/start.mjs down       # stops it (config and music stay)
node docker/demo/start.mjs --dry-run  # prints the API sequence against a fake server; no Docker needed
```

What the script does after `docker compose up -d`, through the Jellyfin 10.10 API
(`jellyfin-setup.mjs`, unit-tested with a fake server in `jellyfin-setup.test.mjs`):

1. Polls `GET /System/Info/Public` until the server answers.
2. If the wizard is not complete: `POST /Startup/Configuration`, `GET` then `POST /Startup/User`
   (user `demo`, a random 24-character password), `POST /Startup/RemoteAccess`, `POST /Startup/Complete`.
3. `POST /Users/AuthenticateByName` for a token.
4. `GET /Library/VirtualFolders`; if there is no music library, `POST /Library/VirtualFolders` for
   `Music` at `/media/music`; then `POST /Library/Refresh`.
5. Writes `config/demo-credentials.json` (mode 600, ignored by Git) and prints the credentials.

Running it again is safe: the saved password is reused, the wizard and library steps are skipped, and
only a scan is triggered. If the server was set up by hand before this script existed, it says so and
leaves it alone. The audio files and the Jellyfin `config/` folder are ignored by Git.

## Tag editing stand-in

`edit-standin.mjs` is a Jellyfin stand-in for trying tag and metadata editing (F19) on the demo
library without writing to it. Reads and sign-in pass through to `RENAISSANCE_DEMO_URL`; the hub's
key `standin` is swapped for a session the stand-in opens as the demo user. Item updates and covers
(a picked cover as a placeholder picture: it fetches nothing from an address a caller names) are
kept in memory and laid over every answer, other writes are answered and dropped, and the socket
is refused. Like Jellyfin, it refuses an update from a user who is not an administrator (403): the
token `member` is always a member, and `EDIT_STANDIN_ROLE=member` makes every signed-in user one.

```sh
node docker/demo/edit-standin.mjs     # http://127.0.0.1:8797 (EDIT_STANDIN_PORT for another)
JELLYFIN_URL=http://127.0.0.1:8797 JELLYFIN_API_KEY=standin pnpm --filter hub dev
```

Sign the web app in to `http://127.0.0.1:8797` with the demo account, so the app reads the edits too.
