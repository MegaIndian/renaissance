/**
 * Bit-perfect output in the desktop app (lazy chunk, ADR 0035). `BitPerfectPort` is the player's
 * audio port while the setting is on: it hands each song to the shell's engine by id and plays the
 * engine's clock back to the player. A song the device or the engine cannot take (a rate the DAC
 * lacks, another app holding the device, a codec outside the list) plays through the normal DOM
 * port instead, and the status says why. The shell's code passes in the player and the switch, so
 * this chunk imports no shell module.
 */
import type { AudioEvent, AudioPort, Session } from '@renaissance/core';

import type {
  DesktopAudio,
  DesktopAudioEvent,
  DesktopAudioFormat,
  DesktopAudioSettings,
} from './desktop-bridge';

/** Codes after which the song plays through normal output instead of failing. */
const FALLBACK = new Set([
  'unsupported-format',
  'rate-unsupported',
  'bits-unsupported',
  'channels-unsupported',
  'device-refused',
  'device-busy',
  'device-missing',
  'unsupported-platform',
  'not-connected',
  'off',
]);

const HARDWARE_VOLUME = 'desktop.output.hardwareVolume';

/** The Jellyfin item id in a stream URL (`/Audio/{id}/stream` or `/universal`, or a proxy's `/{id}`). */
export function itemOf(url: string): string | null {
  let path: string;
  try {
    path = new URL(url, 'http://localhost/').pathname;
  } catch {
    return null;
  }
  const audio = /\/Audio\/([0-9a-f-]{1,64})\//i.exec(path);
  if (audio?.[1]) return audio[1];
  const last = path.split('/').pop() ?? '';
  return /^[0-9a-f]{32}$/i.test(last) ? last : null;
}

/** What the Output setting shows: the format playing, or why this song went to normal output. */
export interface OutputStatus {
  on: boolean;
  format: DesktopAudioFormat | null;
  fallback: string | null;
}

const off: OutputStatus = { on: false, format: null, fallback: null };
let status: OutputStatus = off;
const statusListeners = new Set<() => void>();

export function outputStatus(): OutputStatus {
  return status;
}

export function subscribeOutputStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

function setStatus(next: OutputStatus): void {
  status = next;
  for (const l of statusListeners) l();
}

export class BitPerfectPort implements AudioPort {
  private listeners = new Set<(event: AudioEvent) => void>();
  private native = true;
  private url: string | null = null;
  private item: string | null = null;
  private nextUrl: string | null = null;
  /** The song the engine moved on to without a gap; the player's next start takes it over. */
  private handoff: string | null = null;
  private wantPlaying = false;
  private at = 0;
  private length = 0;
  private readonly stopEngine: () => void;
  private readonly stopFallback: () => void;

  constructor(
    private readonly audio: DesktopAudio,
    private readonly fallback: AudioPort,
    private readonly onStatus: (format: DesktopAudioFormat | null, fallback: string | null) => void,
    private readonly hooks: {
      /** One sound at a time: a catalogue sample stops when a song starts. */
      beforePlay?: () => void;
      /** Whether a song is in the player to carry on with (a device change reloads only then). */
      loaded?: () => boolean;
      /** Why a URL with no Jellyfin id plays through normal output. */
      noId?: () => string;
    } = {},
  ) {
    this.stopEngine = audio.onEvent((event) => this.onEngine(event));
    this.stopFallback = fallback.on((event) => {
      if (!this.native) this.emit(event);
    });
  }

  private emit(event: AudioEvent): void {
    for (const l of this.listeners) l(event);
  }

  private quiet(promise: Promise<unknown>): void {
    void promise.catch(() => undefined);
  }

  load(url: string, position = 0): void {
    this.url = url;
    this.handoff = null;
    this.at = position;
    this.length = 0;
    const item = itemOf(url);
    this.item = item;
    if (!item) return this.fallBack(this.hooks.noId?.() ?? 'unsupported-format');
    if (!this.native) {
      this.fallback.pause();
      this.native = true;
    }
    this.audio
      .load(item, position * 1000)
      .catch((code: unknown) => this.refused(item, String(code)));
  }

  /** The same song again, on a device chosen since (the engine let go of the old one). */
  reload(): void {
    if (!this.url || this.hooks.loaded?.() === false) return;
    const playing = this.wantPlaying;
    this.load(this.url, this.at);
    if (playing) void this.play();
    this.preload(this.nextUrl);
  }

  play(): Promise<void> {
    this.wantPlaying = true;
    this.hooks.beforePlay?.();
    if (!this.native) return this.fallback.play();
    this.quiet(this.audio.play());
    return Promise.resolve();
  }

  pause(): void {
    this.wantPlaying = false;
    if (!this.native) return this.fallback.pause();
    this.quiet(this.audio.pause());
  }

  seek(seconds: number): void {
    if (!this.native) return this.fallback.seek(seconds);
    this.at = seconds;
    this.quiet(this.audio.seek(seconds * 1000));
  }

  /** The app's volume applies to songs on normal output only; bit-perfect leaves the samples alone. */
  setVolume(volume: number): void {
    this.fallback.setVolume(volume);
  }

  preload(url: string | null): void {
    this.nextUrl = url;
    if (!this.native) return this.fallback.preload(url);
    this.quiet(this.audio.preload(url ? itemOf(url) : null));
  }

  takeOver(url: string): boolean {
    if (!this.native || !this.handoff || itemOf(url) !== this.handoff) return false;
    this.url = url;
    this.item = this.handoff;
    this.handoff = null;
    this.at = 0;
    this.length = 0;
    return true;
  }

  position(): number {
    return this.native ? this.at : this.fallback.position();
  }

  duration(): number {
    return this.native ? this.length : this.fallback.duration();
  }

  on(listener: (event: AudioEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  destroy(): void {
    this.stopEngine();
    this.stopFallback();
    this.quiet(this.audio.stop());
    this.listeners.clear();
  }

  private refused(item: string | null, code: string): void {
    if (!this.native || (item !== null && item !== this.item)) return;
    if (FALLBACK.has(code)) return this.fallBack(code);
    this.emit({ type: 'error', message: code });
  }

  /** This song plays through normal output; the device goes back to the system first. */
  private fallBack(code: string): void {
    this.native = false;
    this.quiet(this.audio.stop());
    this.onStatus(null, code);
    if (!this.url) return;
    this.fallback.load(this.url, this.at);
    if (this.wantPlaying) {
      this.fallback.play().catch((error: unknown) => {
        this.emit({ type: 'error', message: error instanceof Error ? error.message : 'play' });
      });
    }
    this.fallback.preload(this.nextUrl);
  }

  private onEngine(event: DesktopAudioEvent): void {
    if (!this.native) return;
    switch (event.type) {
      case 'state':
        if (event.state !== 'idle') this.emit({ type: event.state });
        return;
      case 'time':
        // A song the player has moved on from (its last ticks were on their way) is not this one.
        if (event.item !== this.item) return;
        this.at = event.positionMs / 1000;
        if (event.durationMs !== null) this.length = event.durationMs / 1000;
        this.emit({ type: 'time', position: this.at, duration: this.length });
        return;
      case 'format':
        if (event.item === this.item || event.item === this.handoff) {
          const { type: _type, ...format } = event;
          this.onStatus(format, null);
        }
        return;
      case 'ended':
        if (event.item !== this.item) return;
        this.handoff = event.next;
        this.emit({ type: 'ended' });
        return;
      case 'error':
        this.refused(event.item, event.code);
        return;
    }
  }
}

/** What the shell's code hands this chunk. */
export interface OutputHost {
  /** Puts `port` under the player (`null`: the DOM port); answers the DOM port. */
  setOutput(port: AudioPort | null): AudioPort;
  /** The volume slider's note while the device's own volume is the only one; `null` frees it. */
  hardwareVolume: { set(value: string | null): void };
  /** Whether a song is in the player to carry on with. */
  loaded(): boolean;
  /** Stops a catalogue sample (one sound at a time). */
  stopPreview(): void;
  session(): Session | null;
  onSession(listener: () => void): () => void;
}

class Output {
  private port: BitPerfectPort | null = null;

  constructor(
    private readonly audio: DesktopAudio,
    private readonly host: OutputHost,
  ) {}

  /** The engine gets the server and token only while bit-perfect is on; a Subsonic server never. */
  connect(): Promise<void> {
    const session = this.host.session();
    if (!this.port || !session || session.server.kind !== 'jellyfin') {
      return this.audio.connect('', '');
    }
    return this.audio.connect(session.server.url, session.token);
  }

  async apply(settings: DesktopAudioSettings): Promise<void> {
    if (settings.mode === 'normal') {
      const port = this.port;
      this.port = null;
      setStatus(off);
      this.host.hardwareVolume.set(null);
      if (port) {
        this.host.setOutput(null);
        port.destroy();
      }
      await this.connect();
      return;
    }
    if (this.port) {
      // Another device: the engine let go of the old one; the song carries on on the new one.
      this.port.reload();
      return;
    }
    const dom = this.host.setOutput(null);
    const port = new BitPerfectPort(
      this.audio,
      dom,
      (format, fallback) => {
        setStatus({ on: true, format, fallback });
        this.host.hardwareVolume.set(fallback === null ? HARDWARE_VOLUME : null);
      },
      {
        beforePlay: () => this.host.stopPreview(),
        loaded: () => this.host.loaded(),
        noId: () =>
          this.host.session()?.server.kind === 'jellyfin' ? 'unsupported-format' : 'not-connected',
      },
    );
    this.port = port;
    await this.connect().catch(() => undefined);
    setStatus({ on: true, format: null, fallback: null });
    this.host.hardwareVolume.set(HARDWARE_VOLUME);
    this.host.setOutput(port);
  }
}

let output: Output | null = null;

/** Reads the setting and, when it is bit-perfect, puts the engine under the player. */
export async function startOutput(audio: DesktopAudio, host: OutputHost): Promise<() => void> {
  const options = await audio.settings();
  if (!options.supported) return () => undefined;
  const current = new Output(audio, host);
  output = current;
  const stopSession = host.onSession(() => void current.connect().catch(() => undefined));
  if (options.settings.mode === 'bitPerfect') await current.apply(options.settings);
  return () => {
    stopSession();
    void current.apply({ mode: 'normal', device: null });
    if (output === current) output = null;
  };
}

/** Settings changed the mode or device: keep it in the shell, then switch what plays. */
export async function applyOutputSettings(
  audio: DesktopAudio,
  settings: DesktopAudioSettings,
): Promise<DesktopAudioSettings> {
  const kept = await audio.setSettings(settings);
  await output?.apply(kept);
  return kept;
}

/** "24-bit / 96 kHz" for a lossless song, "96 kHz" for a lossy one (it has no bit depth). */
export function formatParts(format: DesktopAudioFormat): { bits: number | null; khz: string } {
  const khz = String(Math.round(format.device.rate / 100) / 10);
  return { bits: format.source.bits, khz };
}
