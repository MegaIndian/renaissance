import { vi } from 'vitest';

import type {
  DesktopCommand,
  DesktopLabels,
  DesktopNowPlaying,
  RenaissanceDesktop,
  SaveFileRequest,
  SavedFile,
} from '../lib/desktop-bridge';

/** A stand-in for the bridge the Tauri shell puts on the page (apps/desktop/src-tauri/src/bridge.js). */
export function fakeDesktop(
  options: {
    save?: (request: SaveFileRequest) => Promise<SavedFile | null>;
    autostart?: boolean;
    folder?: string | null;
  } = {},
) {
  const listeners = new Set<(command: DesktopCommand) => void>();
  const state = {
    autostart: options.autostart ?? false,
    folder: options.folder ?? null,
    nowPlaying: [] as DesktopNowPlaying[],
    labels: [] as DesktopLabels[],
  };
  const bridge = {
    version: 1 as const,
    platform: 'macos',
    saveFile: vi.fn(
      options.save ??
        ((request: SaveFileRequest) =>
          Promise.resolve({ path: `/Music/${request.fileName}`, name: request.fileName })),
    ),
    downloadFolder: vi.fn(() => Promise.resolve(state.folder)),
    chooseDownloadFolder: vi.fn(() => {
      state.folder = '/Users/me/Music/Renaissance';
      return Promise.resolve(state.folder);
    }),
    deleteSavedFile: vi.fn(() => Promise.resolve()),
    getAutostart: vi.fn(() => Promise.resolve(state.autostart)),
    setAutostart: vi.fn((enabled: boolean) => {
      state.autostart = enabled;
      return Promise.resolve(enabled);
    }),
    setNowPlaying: vi.fn((now: DesktopNowPlaying) => {
      state.nowPlaying.push(now);
      return Promise.resolve();
    }),
    setLabels: vi.fn((labels: DesktopLabels) => {
      state.labels.push(labels);
      return Promise.resolve();
    }),
    onCommand: vi.fn((listener: (command: DesktopCommand) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  } satisfies RenaissanceDesktop;
  const send = (command: DesktopCommand): void => listeners.forEach((l) => l(command));
  return { bridge, state, send, listeners };
}

/** Puts the fake on `window` as the shell would; returns the removal. */
export function installDesktop(bridge: RenaissanceDesktop): () => void {
  Object.defineProperty(window, 'renaissanceDesktop', { value: bridge, configurable: true });
  return () => {
    delete (window as { renaissanceDesktop?: unknown }).renaissanceDesktop;
  };
}
