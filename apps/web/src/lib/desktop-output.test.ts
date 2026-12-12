import type { AudioEvent, AudioPort, Session } from '@renaissance/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeAudio } from '../test/desktop';
import {
  BitPerfectPort,
  applyOutputSettings,
  formatParts,
  itemOf,
  outputStatus,
  startOutput,
} from './desktop-output';
import type { DesktopAudioFormat } from './desktop-bridge';

const ID = '0123456789abcdef0123456789abcdef';
const NEXT = 'fedcba9876543210fedcba9876543210';
const url = (id: string, kind = 'stream'): string =>
  `http://jf.local:8096/Audio/${id}/${kind}?static=true&ApiKey=secret`;

/** The DOM port's stand-in: records calls, `emit` plays the media element's side. */
function fakePort() {
  const listeners = new Set<(event: AudioEvent) => void>();
  const port = {
    load: vi.fn(),
    play: vi.fn(() => Promise.resolve()),
    pause: vi.fn(),
    seek: vi.fn(),
    setVolume: vi.fn(),
    preload: vi.fn(),
    takeOver: vi.fn(() => false),
    position: vi.fn(() => 12),
    duration: vi.fn(() => 200),
    on: (l: (event: AudioEvent) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    destroy: vi.fn(),
  } satisfies AudioPort;
  return { port, emit: (e: AudioEvent) => listeners.forEach((l) => l(e)) };
}

const format: DesktopAudioFormat = {
  item: ID,
  codec: 'flac',
  source: { rate: 96_000, bits: 24, channels: 2 },
  device: { rate: 96_000, bits: 24, float: false, channels: 2 },
  deviceName: 'USB DAC',
};

function rig(hooks: ConstructorParameters<typeof BitPerfectPort>[3] = {}) {
  const engine = fakeAudio();
  const dom = fakePort();
  const statuses: Array<{ format: DesktopAudioFormat | null; fallback: string | null }> = [];
  const port = new BitPerfectPort(
    engine.audio,
    dom.port,
    (f, fallback) => statuses.push({ format: f, fallback }),
    hooks,
  );
  const events: AudioEvent[] = [];
  port.on((e) => events.push(e));
  return { engine, dom, port, events, statuses };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('the song id in a stream URL', () => {
  it('reads Jellyfin stream, universal and proxy URLs, and nothing else', () => {
    expect(itemOf(url(ID))).toBe(ID);
    expect(itemOf(url(ID, 'universal'))).toBe(ID);
    expect(itemOf(`https://hub.local/flac/${ID}?ApiKey=x`)).toBe(ID);
    expect(itemOf('/flac/' + ID)).toBe(ID);
    expect(itemOf('https://example.com/song.mp3')).toBeNull();
    expect(itemOf('http://x/Audio/../../etc/stream')).toBeNull();
  });
});

describe('BitPerfectPort', () => {
  it('names the song by id and plays the engine clock back to the player', () => {
    const { engine, port, events, statuses } = rig();
    port.load(url(ID), 42.5);
    expect(engine.audio.load).toHaveBeenCalledWith(ID, 42_500);
    // The token in the URL never goes to the engine.
    expect(JSON.stringify(engine.audio.load.mock.calls)).not.toContain('secret');
    void port.play();
    expect(engine.audio.play).toHaveBeenCalled();
    engine.emit({ type: 'format', ...format });
    engine.emit({ type: 'state', state: 'playing' });
    engine.emit({ type: 'time', item: ID, positionMs: 43_000, durationMs: 180_000 });
    expect(events).toEqual([{ type: 'playing' }, { type: 'time', position: 43, duration: 180 }]);
    expect(port.position()).toBe(43);
    expect(port.duration()).toBe(180);
    expect(statuses).toEqual([{ format, fallback: null }]);
    port.seek(60);
    expect(engine.audio.seek).toHaveBeenCalledWith(60_000);
    port.pause();
    expect(engine.audio.pause).toHaveBeenCalled();
  });

  it('takes over the song the engine moved on to without a gap', () => {
    const { engine, port, events } = rig();
    port.load(url(ID));
    port.preload(url(NEXT));
    expect(engine.audio.preload).toHaveBeenCalledWith(NEXT);
    engine.emit({ type: 'ended', item: ID, next: NEXT });
    expect(events).toEqual([{ type: 'ended' }]);
    expect(port.takeOver(url(NEXT))).toBe(true);
    expect(engine.audio.load).toHaveBeenCalledTimes(1);
  });

  it('a song at another rate ends first; the player then loads it (the device re-locks)', () => {
    const { engine, port } = rig();
    port.load(url(ID));
    port.preload(url(NEXT));
    engine.emit({ type: 'ended', item: ID, next: null });
    expect(port.takeOver(url(NEXT))).toBe(false);
    port.load(url(NEXT));
    expect(engine.audio.load).toHaveBeenLastCalledWith(NEXT, 0);
  });

  it('plays a song the device refuses through normal output and says why', async () => {
    const { engine, dom, port, statuses } = rig();
    engine.audio.load.mockImplementationOnce(() => Promise.reject('rate-unsupported'));
    port.load(url(ID), 5);
    void port.play();
    await flush();
    expect(engine.audio.stop).toHaveBeenCalled();
    expect(dom.port.load).toHaveBeenCalledWith(url(ID), 5);
    expect(dom.port.play).toHaveBeenCalled();
    expect(statuses.at(-1)).toEqual({ format: null, fallback: 'rate-unsupported' });
    // Normal output now: its events and controls are the player's.
    expect(port.position()).toBe(12);
    port.pause();
    expect(dom.port.pause).toHaveBeenCalled();
  });

  it('falls back when the engine reports the device busy mid-load, and back to the engine for the next song', () => {
    const { engine, dom, port, events } = rig();
    port.load(url(ID));
    engine.emit({ type: 'error', item: ID, code: 'device-busy' });
    expect(dom.port.load).toHaveBeenCalledWith(url(ID), 0);
    dom.emit({ type: 'playing' });
    expect(events).toEqual([{ type: 'playing' }]);
    // Engine events after the fallback are not the player's.
    engine.emit({ type: 'state', state: 'paused' });
    expect(events).toEqual([{ type: 'playing' }]);
    expect(port.takeOver(url(NEXT))).toBe(false);
    port.load(url(NEXT));
    expect(dom.port.pause).toHaveBeenCalled();
    expect(engine.audio.load).toHaveBeenLastCalledWith(NEXT, 0);
  });

  it('a song with no id (a URL the engine cannot read) goes to normal output', () => {
    const { engine, dom, port } = rig();
    port.load('https://example.com/song.mp3');
    expect(engine.audio.load).not.toHaveBeenCalled();
    expect(dom.port.load).toHaveBeenCalled();
  });

  it('a network failure is the player error it would be anyway', () => {
    const { engine, dom, port, events } = rig();
    port.load(url(ID));
    engine.emit({ type: 'error', item: ID, code: 'network' });
    expect(events).toEqual([{ type: 'error', message: 'network' }]);
    expect(dom.port.load).not.toHaveBeenCalled();
    // An old song's error is ignored.
    engine.emit({ type: 'error', item: NEXT, code: 'network' });
    expect(events).toHaveLength(1);
  });

  it('ignores the last ticks and the end of a song the player has moved on from', () => {
    const { engine, port, events } = rig();
    port.load(url(ID));
    port.load(url(NEXT));
    engine.emit({ type: 'time', item: ID, positionMs: 124_000, durationMs: 125_000 });
    engine.emit({ type: 'ended', item: ID, next: null });
    expect(events).toEqual([]);
    engine.emit({ type: 'time', item: NEXT, positionMs: 0, durationMs: 90_000 });
    expect(events).toEqual([{ type: 'time', position: 0, duration: 90 }]);
  });

  it('stops a catalogue sample when a song starts', () => {
    const beforePlay = vi.fn();
    const { port } = rig({ beforePlay });
    port.load(url(ID));
    void port.play();
    expect(beforePlay).toHaveBeenCalled();
  });

  it('a device change reloads the song only when one is in the player', () => {
    let loaded = false;
    const { engine, port } = rig({ loaded: () => loaded });
    port.load(url(ID));
    port.reload();
    expect(engine.audio.load).toHaveBeenCalledTimes(1);
    loaded = true;
    port.reload();
    expect(engine.audio.load).toHaveBeenCalledTimes(2);
  });

  it('says a Subsonic song goes to normal output because bit-perfect reads Jellyfin only', () => {
    const { port, statuses } = rig({ noId: () => 'not-connected' });
    port.load('https://navidrome.local/rest/stream?id=7');
    expect(statuses.at(-1)).toEqual({ format: null, fallback: 'not-connected' });
  });

  it('leaves the samples alone: the app volume only reaches normal output', () => {
    const { dom, port } = rig();
    port.setVolume(0.3);
    expect(dom.port.setVolume).toHaveBeenCalledWith(0.3);
  });

  it('destroy stops the engine and stops listening', () => {
    const { engine, port, events } = rig();
    port.destroy();
    expect(engine.audio.stop).toHaveBeenCalled();
    engine.emit({ type: 'state', state: 'playing' });
    expect(events).toEqual([]);
  });
});

describe('the output setting', () => {
  const session = (kind: 'jellyfin' | 'subsonic' = 'jellyfin') =>
    ({
      server: { id: 's', kind, name: 'Home', url: 'http://jf.local:8096' },
      userId: 'u',
      userName: 'me',
      token: 'tok',
    }) as Session;

  function host(current: Session | null = session()) {
    const dom = fakePort();
    const sessionListeners = new Set<() => void>();
    let now = current;
    const used: Array<AudioPort | null> = [];
    const h = {
      setOutput: vi.fn((port: AudioPort | null) => {
        used.push(port);
        return dom.port;
      }),
      hardwareVolume: { set: vi.fn() },
      loaded: () => true,
      stopPreview: vi.fn(),
      session: () => now,
      onSession: (l: () => void) => {
        sessionListeners.add(l);
        return () => sessionListeners.delete(l);
      },
    };
    const signIn = (next: Session | null): void => {
      now = next;
      sessionListeners.forEach((l) => l());
    };
    return { h, used, signIn };
  }

  let stop = (): void => undefined;
  afterEach(() => stop());

  it('normal at start: the DOM port stays and the engine never gets the token', async () => {
    const engine = fakeAudio();
    const { h, used } = host();
    stop = await startOutput(engine.audio, h);
    expect(used).toEqual([]);
    expect(engine.state.connected).toBeNull();
    expect(outputStatus().on).toBe(false);
  });

  it('bit-perfect at start: the engine plays under the player with the server and token', async () => {
    const engine = fakeAudio({ settings: { mode: 'bitPerfect', device: null } });
    const { h, used, signIn } = host();
    stop = await startOutput(engine.audio, h);
    expect(used.at(-1)).toBeInstanceOf(BitPerfectPort);
    expect(engine.state.connected).toEqual({ server: 'http://jf.local:8096', token: 'tok' });
    expect(h.hardwareVolume.set).toHaveBeenLastCalledWith('desktop.output.hardwareVolume');
    expect(outputStatus()).toEqual({ on: true, format: null, fallback: null });
    // Sign-out forgets the token; a Subsonic server never gets it.
    signIn(null);
    await flush();
    expect(engine.state.connected).toBeNull();
    signIn(session('subsonic'));
    await flush();
    expect(engine.state.connected).toBeNull();
  });

  it('switching to normal hands the song back to the DOM port and forgets the token', async () => {
    const engine = fakeAudio();
    const { h, used } = host();
    stop = await startOutput(engine.audio, h);
    await applyOutputSettings(engine.audio, { mode: 'bitPerfect', device: 'USB DAC' });
    expect(engine.audio.setSettings).toHaveBeenCalledWith({
      mode: 'bitPerfect',
      device: 'USB DAC',
    });
    expect(used.at(-1)).toBeInstanceOf(BitPerfectPort);
    await applyOutputSettings(engine.audio, { mode: 'normal', device: 'USB DAC' });
    expect(used.at(-1)).toBeNull();
    expect(engine.audio.stop).toHaveBeenCalled();
    expect(engine.state.connected).toBeNull();
    expect(h.hardwareVolume.set).toHaveBeenLastCalledWith(null);
    expect(outputStatus().on).toBe(false);
  });

  it('a system without the engine keeps normal output', async () => {
    const engine = fakeAudio({ supported: false, settings: { mode: 'bitPerfect', device: null } });
    const { h, used } = host();
    stop = await startOutput(engine.audio, h);
    expect(used).toEqual([]);
  });
});

describe('the format line', () => {
  it('shows bits and kHz for lossless songs and kHz alone for lossy ones', () => {
    expect(formatParts(format)).toEqual({ bits: 24, khz: '96' });
    expect(
      formatParts({
        ...format,
        codec: 'mp3',
        source: { rate: 44_100, bits: null, channels: 2 },
        device: { ...format.device, rate: 44_100 },
      }),
    ).toEqual({ bits: null, khz: '44.1' });
    expect(formatParts({ ...format, device: { ...format.device, rate: 176_400 } }).khz).toBe(
      '176.4',
    );
  });
});
