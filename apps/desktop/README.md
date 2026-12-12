# Renaissance desktop (Tauri 2)

The web app (`apps/web`) in its own window, plus a tray (menu bar on macOS) with what is playing,
play or pause, next, previous, show or hide and quit; the media keys; open at login (Settings, desktop
only); and "Download this song", which saves the server's original file to a folder you choose.
Design and security rules: `docs/adr/0024-desktop-shell-with-tauri-and-an-injected-bridge.md`.

## Build and run (macOS)

Once: Rust through rustup (`curl https://sh.rustup.rs -sSf | sh -s -- -y --profile minimal -c clippy`)
and the Xcode command-line tools.

```sh
pnpm install
pnpm --filter desktop app:build      # builds apps/web, then src-tauri/target/release/bundle/macos/Renaissance.app
open apps/desktop/src-tauri/target/release/bundle/macos/Renaissance.app
pnpm --filter desktop app:dev        # against the Vite dev server on 5173, with reload
pnpm --filter desktop app:check      # cargo clippy -D warnings and cargo test
```

The build is unsigned: the first open on another Mac needs right-click → Open.

The hub (Ask bar answers, requests): the page's own host is `localhost` under the `tauri:` scheme, so
build with `VITE_HUB_URL=http://<hub-host>:8787`, and add the desktop origins to the hub's
`RENAISSANCE_HUB_CORS_ORIGINS` (`tauri://localhost` for macOS and Linux, `http://tauri.localhost`
for Windows). Without both, the Ask bar searches the library only.

Debug builds have a smoke run that needs no screen:
`RENAISSANCE_DESKTOP_SMOKE=1 src-tauri/target/debug/bundle/macos/Renaissance.app/Contents/MacOS/renaissance-desktop`
(after `pnpm tauri build --debug --bundles app`) prints what the bridge answered inside the web view
and what the tray shows, then quits. It turns open at login on and off again.

Windows (`pnpm --filter desktop tauri build --bundles msi`) and Linux (`--bundles deb,appimage`, with
the webkit2gtk 4.1 development packages) build the same way on those systems.

## Signing and notarizing for real installs

Not done here. A build other people install needs:

- macOS: an Apple Developer ID Application certificate in the keychain (`bundle.macOS.signingIdentity`
  or `APPLE_SIGNING_IDENTITY`), hardened runtime, and notarization through `notarytool`
  (`APPLE_ID`, `APPLE_PASSWORD` app-specific password and `APPLE_TEAM_ID`, or an App Store Connect
  API key). Tauri signs and notarizes during `tauri build` when those are set.
- Windows: an Authenticode code-signing certificate (`bundle.windows.certificateThumbprint`, or a
  `signCommand` for a cloud signer) so SmartScreen does not block the installer.
- Updates: the Tauri updater plugin with its own signing key pair, if automatic updates are wanted.
