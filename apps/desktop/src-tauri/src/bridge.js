// The desktop bridge: `window.renaissanceDesktop`, put on the page by the shell before the web app
// runs (an initialization script, so the web app ships no desktop code). The page talks to the
// shell only through these calls; the commands behind them are the ones `capabilities/main.json`
// allows, and only for the app's own pages. Commands from the tray and the media keys arrive
// through `__renaissanceDesktopDispatch`, which the shell calls with a fixed word.
(() => {
  const internals = window.__TAURI_INTERNALS__;
  if (!internals || window.renaissanceDesktop) return;
  const invoke = (command, args) => internals.invoke(command, args);
  const listeners = new Set();
  const commands = new Set(['toggle', 'play', 'pause', 'next', 'previous']);
  const bridge = Object.freeze({
    version: 1,
    platform: '__PLATFORM__',
    saveFile: (request) => invoke('save_file', { request }),
    downloadFolder: () => invoke('download_folder'),
    chooseDownloadFolder: () => invoke('choose_download_folder'),
    deleteSavedFile: (path) => invoke('delete_saved_file', { path }),
    getAutostart: () => invoke('autostart_enabled'),
    setAutostart: (enabled) => invoke('set_autostart', { enabled }),
    setNowPlaying: (nowPlaying) => invoke('set_now_playing', { nowPlaying }),
    setLabels: (labels) => invoke('set_labels', { labels }),
    onCommand(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  Object.defineProperty(window, 'renaissanceDesktop', { value: bridge });
  Object.defineProperty(window, '__renaissanceDesktopDispatch', {
    value: (command) => {
      if (!commands.has(command)) return;
      for (const listener of listeners) {
        try {
          listener(command);
        } catch {
          /* one listener's failure does not stop the others */
        }
      }
    },
  });
})();
