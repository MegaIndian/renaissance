import { vi } from 'vitest';

import type {
  DesktopAudio,
  DesktopAudioDevice,
  DesktopAudioEvent,
  DesktopAudioSettings,
  DesktopCommand,
  DesktopLabels,
  DesktopNowPlaying,
  RenaissanceDesktop,
  SaveFileRequest,
  SavedFile,
} from '../lib/desktop-bridge';

/**
 * A stand-in for the shell's bit-perfect engine (bridge.js `audio`, ADR 0035): records the calls,
 * and `emit` plays the shell's side, sending an event to the page.
 */
export function fakeAudio(
  options: {
    supported?: boolean;
    settings?: DesktopAudioSettings;
    devices?: DesktopAudioDevice[];
    load?: (itemId: string, positionMs: number) => Promise<void>;
  } = {},
) {
  const listeners = new Set<(event: DesktopAudioEvent) => void>();
  const state = {
    settings: options.settings ?? { mode: 'normal', device: null },
    connected: null as { server: string; token: string } | null,
  };
  const audio = {
    settings: vi.fn(() =>
      Promise.resolve({
        supported: options.supported ?? true,
        settings: state.settings,
        devices: options.devices ?? [
          { id: 'MacBook Pro Speakers', name: 'MacBook Pro Speakers', default: true },
          { id: 'USB DAC', name: 'USB DAC', default: false },
        ],
      }),
    ),
    setSettings: vi.fn((settings: DesktopAudioSettings) => {
      state.settings = settings;
      return Promise.resolve(settings);
    }),
    connect: vi.fn((server: string, token: string) => {
      state.connected = server ? { server, token } : null;
      return Promise.resolve();
    }),
    load: vi.fn(options.load ?? (() => Promise.resolve())),
    preload: vi.fn((_itemId: string | null) => Promise.resolve()),
    play: vi.fn(() => Promise.resolve()),
    pause: vi.fn(() => Promise.resolve()),
    seek: vi.fn((_positionMs: number) => Promise.resolve()),
    stop: vi.fn(() => Promise.resolve()),
    onEvent: vi.fn((listener: (event: DesktopAudioEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  } satisfies DesktopAudio;
  const emit = (event: DesktopAudioEvent): void => listeners.forEach((l) => l(event));
  return { audio, state, emit, listeners };
}

/** A stand-in for the bridge the Tauri shell puts on the page (apps/desktop/src-tauri/src/bridge.js). */
export function fakeDesktop(
  options: {
    save?: (request: SaveFileRequest) => Promise<SavedFile | null>;
    autostart?: boolean;
    folder?: string | null;
    audio?: DesktopAudio;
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
    ...(options.audio ? { audio: options.audio } : {}),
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
