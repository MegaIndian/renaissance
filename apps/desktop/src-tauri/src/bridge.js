// The desktop bridge: `window.renaissanceDesktop`, put on the page by the shell before the web app
// runs (an initialization script, so the web app ships no desktop code). The page talks to the
// shell only through these calls; the commands behind them are the ones `capabilities/main.json`
// allows, and only for the app's own pages. Commands from the tray and the media keys arrive
// through `__renaissanceDesktopDispatch`, which the shell calls with a fixed word; the bit-perfect
// engine's events (ADR 0035) through `__renaissanceDesktopAudio`, with JSON the shell wrote.
(() => {
  const internals = window.__TAURI_INTERNALS__;
  if (!internals || window.renaissanceDesktop) return;
  const invoke = (command, args) => internals.invoke(command, args);
  const listeners = new Set();
  const commands = new Set(['toggle', 'play', 'pause', 'next', 'previous']);
  const audioListeners = new Set();
  const audioEvents = new Set(['state', 'time', 'format', 'ended', 'error']);
  const ms = (seconds) => Math.max(0, Math.round(Number(seconds) || 0));
  const audio = Object.freeze({
    settings: () => invoke('audio_settings'),
    setSettings: (settings) => invoke('set_audio_settings', { settings }),
    connect: (server, token) => invoke('audio_connect', { server, token }),
    load: (itemId, positionMs) => invoke('audio_load', { itemId, positionMs: ms(positionMs) }),
    preload: (itemId) => invoke('audio_preload', { itemId: itemId ?? null }),
    play: () => invoke('audio_play'),
    pause: () => invoke('audio_pause'),
    seek: (positionMs) => invoke('audio_seek', { positionMs: ms(positionMs) }),
    stop: () => invoke('audio_stop'),
    onEvent(listener) {
      audioListeners.add(listener);
      return () => audioListeners.delete(listener);
    },
  });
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
    audio,
    onCommand(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  Object.defineProperty(window, 'renaissanceDesktop', { value: bridge });
  Object.defineProperty(window, '__renaissanceDesktopAudio', {
    value: (event) => {
      if (!event || typeof event !== 'object' || !audioEvents.has(event.type)) return;
      for (const listener of audioListeners) {
        try {
          listener(event);
        } catch {
          /* one listener's failure does not stop the others */
        }
      }
    },
  });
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
