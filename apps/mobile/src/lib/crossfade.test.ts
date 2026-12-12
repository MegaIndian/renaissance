import type { AudioEvent, AudioPort, CrossfadeSettings, Track } from '@renaissance/core';

import { CrossfadeAudioPort, staticStream } from './crossfade';
import type { TailPlayer } from './crossfade';

/** An AudioPort that records calls and lets the test fire its events. */
class FakePort implements AudioPort {
  calls: unknown[][] = [];
  volume = 1;
  private listener: ((e: AudioEvent) => void) | null = null;
  preloaded: string | null = null;
  current: string | null = null;
  load(url: string, position?: number) {
    this.current = url;
    this.calls.push(['load', url, position]);
  }
  play() {
    this.calls.push(['play']);
    return Promise.resolve();
  }
  pause() {
    this.calls.push(['pause']);
  }
  seek(s: number) {
    this.calls.push(['seek', s]);
  }
  setVolume(v: number) {
    this.volume = v;
  }
  preload(url: string | null) {
    this.preloaded = url;
    this.calls.push(['preload', url]);
  }
  takeOver(url: string) {
    this.calls.push(['takeOver', url]);
    if (!this.current || this.preloaded !== url) return false;
    this.current = url;
    this.preloaded = null;
    return true;
  }
  position() {
    return 0;
  }
  duration() {
    return 0;
  }
  on(listener: (e: AudioEvent) => void) {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }
  destroy() {
    this.calls.push(['destroy']);
  }
  fire(event: AudioEvent) {
    this.listener?.(event);
  }
  moves() {
    return this.calls.filter(([name]) => name !== 'play' && name !== 'preload');
  }
}

function fakeTail(ready = true) {
  const tail = {
    prepare: jest.fn(() => Promise.resolve(ready)),
    start: jest.fn(() => Promise.resolve(true)),
    stop: jest.fn(),
  };
  return tail satisfies TailPlayer;
}

const track = (id: string, over: Partial<Track> = {}): Track => ({
  id,
  title: id,
  artistIds: [],
  artistName: 'x',
  duration: 200,
  genres: [],
  isFavorite: false,
  playCount: 0,
  ...over,
});

function setup(
  options: {
    settings?: Partial<CrossfadeSettings>;
    tail?: ReturnType<typeof fakeTail> | null;
    tracks?: Record<string, Track>;
  } = {},
) {
  const inner = new FakePort();
  // A null tail (no second player) still gets a stand-in for the assertions; the port sees null.
  const real = options.tail === undefined ? fakeTail() : options.tail;
  const tail = real ?? fakeTail();
  const tracks: Record<string, Track> = options.tracks ?? {
    'a?static=true': track('a', { albumId: 'x', trackNumber: 1 }),
    'b?static=true': track('b', { albumId: 'y', trackNumber: 1 }),
    'c?static=true': track('c', { albumId: 'y', trackNumber: 2 }),
  };
  const settings: CrossfadeSettings = {
    crossfadeSeconds: 6,
    crossfadeKeepAlbums: true,
    ...options.settings,
  };
  const port = new CrossfadeAudioPort(inner, {
    lookup: (url) => tracks[url],
    settings: () => settings,
    tail: real,
    overlaps: staticStream,
  });
  const events: AudioEvent[] = [];
  port.on((e) => {
    events.push(e);
    // Core's Player: on ended, move onto the preloaded song.
    if (e.type === 'ended' && inner.preloaded) {
      const next = inner.preloaded;
      if (!port.takeOver(next)) port.load(next);
      void port.play();
    }
  });
  return { inner, tail, port, events, settings };
}

/** Start `url` playing with `next` preloaded behind it. */
function playing(s: ReturnType<typeof setup>, url: string, next: string | null) {
  s.port.load(url);
  void s.port.play();
  s.port.preload(next);
  s.inner.fire({ type: 'playing' });
}

const tick = (s: ReturnType<typeof setup>, position: number, duration = 200) =>
  s.inner.fire({ type: 'time', position, duration });

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('CrossfadeAudioPort', () => {
  beforeEach(() => jest.useFakeTimers({ now: 0 }));
  afterEach(() => jest.useRealTimers());

  it('overlaps two songs: the tail fades the old one out while the next one fades in', async () => {
    const s = setup();
    playing(s, 'a?static=true', 'b?static=true');
    tick(s, 180);
    expect(s.tail.prepare).not.toHaveBeenCalled();
    tick(s, 189);
    // Six seconds of fade on a 200 s song: the tail buffers the stream at 194 s.
    expect(s.tail.prepare).toHaveBeenCalledWith('a?static=true', 194);
    await settle();
    tick(s, 193);
    jest.advanceTimersByTime(1000);
    await settle();
    expect(s.tail.start).toHaveBeenCalledWith(194, 1, 6);
    expect(s.events.filter((e) => e.type === 'ended')).toHaveLength(1);
    expect(s.inner.moves().at(-1)).toEqual(['takeOver', 'b?static=true']);
    // RNTP starts the next song silent and brings it up over the same six seconds.
    jest.advanceTimersByTime(50);
    expect(s.inner.volume).toBeLessThan(0.05);
    jest.advanceTimersByTime(2950);
    expect(s.inner.volume).toBeCloseTo(Math.SQRT1_2, 1);
    jest.advanceTimersByTime(3100);
    expect(s.inner.volume).toBe(1);
  });

  it('multiplies the volume handed down (leveling, the app volume) and never fights it', async () => {
    const s = setup();
    s.port.setVolume(0.5);
    playing(s, 'a?static=true', 'b?static=true');
    tick(s, 190);
    await settle();
    tick(s, 193.5);
    jest.advanceTimersByTime(500);
    await settle();
    expect(s.tail.start).toHaveBeenCalledWith(194, 0.5, 6);
    jest.advanceTimersByTime(3000);
    expect(s.inner.volume).toBeCloseTo(0.5 * Math.SQRT1_2, 1);
    // Leveling sets the next song's gain halfway through: the fade carries on from there.
    s.port.setVolume(0.8);
    jest.advanceTimersByTime(3100);
    expect(s.inner.volume).toBe(0.8);
  });

  it('keeps the next track of the same album gapless', async () => {
    const s = setup();
    playing(s, 'b?static=true', 'c?static=true');
    tick(s, 190);
    tick(s, 199);
    jest.advanceTimersByTime(2000);
    await settle();
    expect(s.tail.prepare).not.toHaveBeenCalled();
    expect(s.tail.start).not.toHaveBeenCalled();
    expect(s.events.some((e) => e.type === 'ended')).toBe(false);
    expect(s.inner.volume).toBe(1);
    // RNTP moves on by itself; core's takeOver after that is not a skip, so there is no dip.
    s.inner.fire({ type: 'ended' });
    expect(s.inner.moves().at(-1)).toEqual(['takeOver', 'c?static=true']);
    jest.advanceTimersByTime(200);
    expect(s.inner.volume).toBe(1);
  });

  it('crossfades within an album when Keep albums gapless is off', async () => {
    const s = setup({ settings: { crossfadeKeepAlbums: false } });
    playing(s, 'b?static=true', 'c?static=true');
    tick(s, 190);
    expect(s.tail.prepare).toHaveBeenCalledWith('b?static=true', 194);
  });

  it('does nothing on the last song, or with crossfade off', async () => {
    const last = setup();
    playing(last, 'a?static=true', null);
    tick(last, 190);
    tick(last, 199);
    jest.advanceTimersByTime(2000);
    expect(last.tail.prepare).not.toHaveBeenCalled();

    const off = setup({ settings: { crossfadeSeconds: 0 } });
    playing(off, 'a?static=true', 'b?static=true');
    tick(off, 190);
    tick(off, 199);
    jest.advanceTimersByTime(2000);
    expect(off.tail.prepare).not.toHaveBeenCalled();
    off.port.takeOver('b?static=true');
    expect(off.inner.moves().at(-1)).toEqual(['takeOver', 'b?static=true']);
    expect(off.inner.volume).toBe(1);
  });

  it('dips 150 ms around a skip by hand instead of crossfading, holding the move until then', () => {
    const s = setup();
    playing(s, 'a?static=true', 'b?static=true');
    tick(s, 30);
    expect(s.port.takeOver('b?static=true')).toBe(true);
    void s.port.play();
    s.port.preload('c?static=true');
    expect(s.inner.moves().at(-1)).toEqual(['load', 'a?static=true', undefined]);
    // The old song's ticks during the dip do not reach core.
    const before = s.events.length;
    tick(s, 30.1);
    expect(s.events).toHaveLength(before);
    jest.advanceTimersByTime(100);
    expect(s.inner.volume).toBeGreaterThan(0);
    expect(s.inner.volume).toBeLessThan(1);
    jest.advanceTimersByTime(50);
    expect(s.inner.moves().at(-1)).toEqual(['takeOver', 'b?static=true']);
    expect(s.inner.calls.at(-1)).toEqual(['preload', 'c?static=true']);
    expect(s.inner.volume).toBe(0);
    jest.advanceTimersByTime(200);
    expect(s.inner.volume).toBe(1);
    expect(s.tail.start).not.toHaveBeenCalled();
  });

  it('skips at once when paused or with crossfade off', () => {
    const paused = setup();
    playing(paused, 'a?static=true', 'b?static=true');
    paused.inner.fire({ type: 'paused' });
    paused.port.takeOver('b?static=true');
    expect(paused.inner.moves().at(-1)).toEqual(['takeOver', 'b?static=true']);

    const off = setup({ settings: { crossfadeSeconds: 0 } });
    playing(off, 'a?static=true', 'b?static=true');
    off.port.load('c?static=true');
    expect(off.inner.moves().at(-1)).toEqual(['load', 'c?static=true', undefined]);
  });

  it('stops a crossfade where it is on pause or seek, and the song comes back to full', async () => {
    const s = setup();
    playing(s, 'a?static=true', 'b?static=true');
    tick(s, 190);
    await settle();
    tick(s, 193.5);
    jest.advanceTimersByTime(500);
    await settle();
    jest.advanceTimersByTime(1000);
    expect(s.inner.volume).toBeLessThan(1);
    s.port.pause();
    expect(s.tail.stop).toHaveBeenCalled();
    expect(s.inner.volume).toBe(1);

    const seeking = setup();
    playing(seeking, 'a?static=true', 'b?static=true');
    tick(seeking, 190);
    await settle();
    seeking.port.seek(20);
    expect(seeking.tail.stop).toHaveBeenCalled();
    jest.advanceTimersByTime(5000);
    await settle();
    expect(seeking.tail.start).not.toHaveBeenCalled();
  });

  it('fades out and in without overlap when there is no second player', async () => {
    const s = setup({ tail: null });
    playing(s, 'a?static=true', 'b?static=true');
    tick(s, 190);
    tick(s, 193);
    jest.advanceTimersByTime(1000);
    await settle();
    expect(s.events.some((e) => e.type === 'ended')).toBe(false);
    jest.advanceTimersByTime(3000);
    expect(s.inner.volume).toBeCloseTo(Math.SQRT1_2, 1);
    jest.advanceTimersByTime(3100);
    expect(s.inner.volume).toBe(0);
    // RNTP moves on by itself at the end; the next song comes in over half the fade.
    s.inner.fire({ type: 'ended' });
    expect(s.inner.moves().at(-1)).toEqual(['takeOver', 'b?static=true']);
    jest.advanceTimersByTime(3100);
    expect(s.inner.volume).toBe(1);
  });

  it('dips from where a fade left the song when skipped during it, never back to full first', async () => {
    const s = setup({ tail: null, settings: { crossfadeSeconds: 10 } });
    playing(s, 'a?static=true', 'b?static=true');
    tick(s, 185);
    tick(s, 189);
    jest.advanceTimersByTime(1000);
    await settle();
    jest.advanceTimersByTime(8000);
    const reached = s.inner.volume;
    expect(reached).toBeLessThan(0.5);
    s.port.takeOver('b?static=true');
    // The old song goes from where it was down to silence, then the new one comes up.
    expect(s.inner.volume).toBeCloseTo(reached);
    jest.advanceTimersByTime(50);
    expect(s.inner.volume).toBe(0);
    expect(s.inner.moves().at(-1)).toEqual(['takeOver', 'b?static=true']);
    jest.advanceTimersByTime(300);
    expect(s.inner.volume).toBe(1);
  });

  it('keeps fading out through the Ready RNTP passes on its way to the next song', async () => {
    const s = setup({ tail: null });
    playing(s, 'a?static=true', 'b?static=true');
    tick(s, 190);
    tick(s, 193.5);
    jest.advanceTimersByTime(6600);
    await settle();
    s.inner.fire({ type: 'paused' });
    expect(s.inner.volume).toBe(0);
    s.inner.fire({ type: 'ended' });
    s.inner.fire({ type: 'playing' });
    jest.advanceTimersByTime(50);
    expect(s.inner.volume).toBeLessThan(0.1);
    jest.advanceTimersByTime(3100);
    expect(s.inner.volume).toBe(1);
  });

  it('drops a fade not yet started when the stream stalls, and sets it again after', async () => {
    const s = setup();
    playing(s, 'a?static=true', 'b?static=true');
    tick(s, 190);
    await settle();
    tick(s, 193);
    s.inner.fire({ type: 'waiting' });
    expect(s.tail.stop).toHaveBeenCalled();
    jest.advanceTimersByTime(3000);
    await settle();
    expect(s.tail.start).not.toHaveBeenCalled();
    tick(s, 193.2);
    await settle();
    expect(s.tail.prepare).toHaveBeenCalledTimes(2);
  });

  it('falls back to a fade without overlap for a converted stream or a tail that is not ready', async () => {
    const tracks = {
      'a?universal': track('a'),
      'b?static=true': track('b'),
    };
    const converted = setup({ tracks });
    playing(converted, 'a?universal', 'b?static=true');
    tick(converted, 190);
    expect(converted.tail.prepare).not.toHaveBeenCalled();

    const late = setup({ tail: fakeTail(false) });
    playing(late, 'a?static=true', 'b?static=true');
    tick(late, 190);
    await settle();
    tick(late, 193.5);
    jest.advanceTimersByTime(500);
    await settle();
    expect(late.tail.start).not.toHaveBeenCalled();
    jest.advanceTimersByTime(3000);
    expect(late.inner.volume).toBeLessThan(1);
  });

  it('drops the armed tail when the next song changes, and passes errors on', async () => {
    const s = setup();
    playing(s, 'a?static=true', 'b?static=true');
    tick(s, 190);
    await settle();
    s.port.preload('c?static=true');
    expect(s.tail.stop).toHaveBeenCalled();
    s.inner.fire({ type: 'error', message: 'media' });
    expect(s.events.at(-1)).toEqual({ type: 'error', message: 'media' });
    s.port.destroy();
    expect(s.inner.calls.at(-1)).toEqual(['destroy']);
  });
});
