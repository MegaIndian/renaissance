# 0024: Desktop shell with Tauri 2 and a bridge the shell puts on the page

- Status: accepted (parked with F69 / Q54)
- Date: 2026-12-12

## Context

F69 asks for a desktop app: the web player in its own window with a tray, the media keys, open at
login and saving songs as real files. The web app must stay one code base (no fork), and nothing
desktop-only may land in the web shell's first-load bundle (218 kB budget). The downloads feature
(#68) is not on main yet, so the file-saving side needs an extension point it can use later.

## Decision

- `apps/desktop` is a Tauri 2 app that loads the built web app (`apps/web/dist`) from its own
  origin (`tauri://localhost`; `http://tauri.localhost` on Windows). Its `beforeBuildCommand` builds
  the web app; nothing in `apps/web` is copied or patched.
- The shell injects `window.renaissanceDesktop` with an initialization script (`src/bridge.js`), so
  the web app depends on no Tauri package. The web app has one tiny detection module in the shell
  (`lib/desktop-bridge.ts`, types plus `desktopBridge()`); everything that uses the bridge is a lazy
  chunk that loads only when the bridge is there: `lib/desktop.ts` (tray and media keys to the
  player), `lib/desktop-download.ts` ("Download this song") and `components/DesktopSettings.tsx`
  (open at login, download folder). Their strings are the `desktop` namespace. Shell cost: +0.2 kB.
- The bridge is versioned (`version: 1`). Its calls map to eight app commands, declared in
  `build.rs` so each needs a permission; `capabilities/main.json` grants exactly those to the main
  window's own pages. No plugin command (dialog, opener, autostart, file system, shell, HTTP)
  reaches the page; the shell calls the plugins itself.
- Files: the page never names a path. `saveFile({ url, fileName, subfolder?, chooseFolder? })` takes
  an http(s) URL and names; the shell asks for the folder in a native dialog (remembered in the app's
  config folder), cleans each name to one path segment, takes the extension from the server's own
  file name, writes to `name.part` and renames. `deleteSavedFile` (the toast's undo) only removes a
  file this run saved. #68 can save albums with `subfolder: [artist, album]` and decide per call
  whether to ask (`chooseFolder`).
- Tray and media keys: the shell calls `window.__renaissanceDesktopDispatch(word)` with one of five
  fixed words; the page maps them to the Player. The page sends the song and the tray's labels (in
  its language) back. Media keys come through the web view's own media session where it has one
  (WebView2 feeds the Windows media controls; WKWebView has `navigator.mediaSession` and the page
  already sets it); on Linux the shell registers the media keys with the global-shortcut plugin.
  On macOS the global-shortcut path needs an Accessibility-permission event tap, so it is not used
  unless a hand check shows WKWebView does not pass the keys to the page (not yet checked: the
  build Mac's screen was locked when this was written).
- Closing the window hides it to the tray (the music keeps playing); Quit is in the tray menu. The
  window's size and place are remembered (window-state plugin), not whether it was hidden. Open at
  login starts with `--autostart` and stays in the tray.
- Navigation away from the app's origin opens in the default browser; new windows are refused.

## Consequences

- One web build serves both. A desktop build that should reach the hub sets `VITE_HUB_URL`, since
  the page's host is `localhost` under a custom scheme, and the hub lists `tauri://localhost` and
  `http://tauri.localhost` in `RENAISSANCE_HUB_CORS_ORIGINS`.
- Linux desktops may have no tray area, so there closing the window quits; macOS and Windows hide
  it to the tray. A media key another program has grabbed on Linux is skipped, not fatal.
- `save_file` gives only audio extensions, sends no Referer (the URL holds the token), follows
  redirects only within the same server, and times out a stalled transfer.
- Unsigned local builds only. Real installs need an Apple Developer ID certificate and notarization
  (macOS) and a code-signing certificate (Windows); see `apps/desktop/README.md`.
- CI checks the Rust crate (clippy, tests) on Linux; bundles are built by hand.
