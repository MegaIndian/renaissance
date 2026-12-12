/**
 * The desktop shell's bridge (apps/desktop, ADR 0024). The Tauri app puts `window.renaissanceDesktop`
 * on the page before any script runs; a browser never has it. This file is the only desktop code in
 * the shell bundle: the detection and the types. Everything that uses the bridge is in lazy chunks
 * (`desktop.ts`, `desktop-download.ts`, `components/DesktopSettings.tsx`).
 */

/** A word from the tray or a media key. */
export type DesktopCommand = 'toggle' | 'play' | 'pause' | 'next' | 'previous';

/**
 * A file to save into the download folder the user chose. The page never names a path: `fileName`
 * and each `subfolder` entry are names the shell cleans to one path segment each (at most 4
 * subfolders). The extension comes from the server's own file name when it sends one. The later
 * downloads feature (#68) can save a whole album with `subfolder: [artist, album]`.
 */
export interface SaveFileRequest {
  url: string;
  fileName: string;
  subfolder?: string[];
  /** Ask for the folder even when one is remembered. */
  chooseFolder?: boolean;
}

export interface SavedFile {
  path: string;
  name: string;
}

export interface DesktopNowPlaying {
  title: string | null;
  artist: string | null;
  playing: boolean;
}

/** The tray menu's words, in the page's language. */
export interface DesktopLabels {
  play: string;
  pause: string;
  next: string;
  previous: string;
  show: string;
  hide: string;
  quit: string;
  nothingPlaying: string;
}

/** The song as decoded, and the device format it went out at (bit-perfect output, ADR 0035). */
export interface DesktopAudioFormat {
  item: string;
  codec: 'flac' | 'alac' | 'pcm' | 'mp3' | 'aac';
  source: { rate: number; bits: number | null; channels: number };
  device: { rate: number; bits: number; float: boolean; channels: number };
  deviceName: string;
}

/** What the shell's engine tells the page. */
export type DesktopAudioEvent =
  | { type: 'state'; state: 'playing' | 'paused' | 'waiting' | 'idle' }
  | { type: 'time'; item: string; positionMs: number; durationMs: number | null }
  | ({ type: 'format' } & DesktopAudioFormat)
  /** `item` ended; `next`: the preloaded song already playing on without a gap. */
  | { type: 'ended'; item: string; next: string | null }
  | { type: 'error'; item: string | null; code: string };

export interface DesktopAudioDevice {
  id: string;
  name: string;
  default: boolean;
}

export interface DesktopAudioSettings {
  mode: 'normal' | 'bitPerfect';
  /** `null`: the system's output device. */
  device: string | null;
}

/**
 * Bit-perfect output (ADR 0035): the shell decodes and plays the song itself on the device, alone
 * and at the song's own rate. The page gives the server and token once; songs are named by id.
 */
export interface DesktopAudio {
  settings(): Promise<{
    supported: boolean;
    settings: DesktopAudioSettings;
    devices: DesktopAudioDevice[];
  }>;
  setSettings(settings: DesktopAudioSettings): Promise<DesktopAudioSettings>;
  /** An empty server forgets the sign-in. */
  connect(server: string, token: string): Promise<void>;
  load(itemId: string, positionMs: number): Promise<void>;
  preload(itemId: string | null): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: (event: DesktopAudioEvent) => void): () => void;
}

export interface RenaissanceDesktop {
  readonly version: 1;
  readonly platform: string;
  /** `null`: the user closed the folder dialog. Rejects with a short code (`network`, `http-404`, `write-failed`). */
  saveFile(request: SaveFileRequest): Promise<SavedFile | null>;
  downloadFolder(): Promise<string | null>;
  chooseDownloadFolder(): Promise<string | null>;
  /** Only a file this run saved. */
  deleteSavedFile(path: string): Promise<void>;
  getAutostart(): Promise<boolean>;
  /** Resolves with what the system now has. */
  setAutostart(enabled: boolean): Promise<boolean>;
  setNowPlaying(nowPlaying: DesktopNowPlaying): Promise<void>;
  setLabels(labels: DesktopLabels): Promise<void>;
  onCommand(listener: (command: DesktopCommand) => void): () => void;
  /** Absent in a shell from before bit-perfect output. */
  readonly audio?: DesktopAudio;
}

declare global {
  interface Window {
    renaissanceDesktop?: RenaissanceDesktop;
  }
}

/** The bridge when the page runs in the desktop app, else `null`. */
export function desktopBridge(): RenaissanceDesktop | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.renaissanceDesktop;
  return bridge?.version === 1 && typeof bridge.saveFile === 'function' ? bridge : null;
}
