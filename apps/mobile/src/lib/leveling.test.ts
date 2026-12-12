import { dbToFactor } from '@renaissance/core';
import type { AudioEvent, AudioPort, Track } from '@renaissance/core';
import { act } from '@testing-library/react-native';

import { album, setLibrary, signIn, signOutForTests, track } from '@/test/fixtures';

import { LevelledAudioPort, LoudnessCache, readHead } from './leveling';
import type { LoudnessSources } from './leveling';
import { getPlayer, resetPlayerForTests } from './player';
import { settingsStore, updateSettings } from './settings';

const rntp = jest.requireMock('react-native-track-player') as {
  state: { calls: unknown[][] };
  resetMock: () => void;
};

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function fakePort() {
  const volumes: number[] = [];
  const listeners: ((event: AudioEvent) => void)[] = [];
  const inner: AudioPort = {
    load: jest.fn(),
    play: jest.fn(() => Promise.resolve()),
    pause: jest.fn(),
    seek: jest.fn(),
    setVolume: (v: number) => volumes.push(v),
    preload: jest.fn(),
    takeOver: jest.fn(() => true),
    position: () => 0,
    duration: () => 0,
    on: (listener) => {
      listeners.push(listener);
      return () => undefined;
    },
    destroy: jest.fn(),
  };
  const emit = (event: AudioEvent) => listeners.forEach((l) => l(event));
  return { inner, volumes, emit };
}

describe('LevelledAudioPort', () => {
  it("multiplies the listener's volume by the song's factor and keeps the listener's volume", () => {
    const { inner, volumes } = fakePort();
    const port = new LevelledAudioPort(inner, (url) => (url === 'quiet' ? 1 : 0.5));
    port.load('loud');
    expect(inner.load).toHaveBeenCalledWith('loud', undefined);
    expect(volumes).toEqual([0.5]);
    port.setVolume(0.8);
    expect(volumes.at(-1)).toBeCloseTo(0.4);
    port.load('quiet');
    expect(volumes.at(-1)).toBeCloseTo(0.8);
  });

  it("applies a factor read later, and drops a late answer for a song that's no longer current", async () => {
    const { inner, volumes } = fakePort();
    const answers = new Map<string, (n: number) => void>();
    const port = new LevelledAudioPort(inner, (url) => ({
      later: new Promise<number>((resolve) => answers.set(url, resolve)),
    }));
    port.load('a');
    port.load('b');
    answers.get('a')!(0.25);
    await flush();
    expect(volumes).toEqual([]);
    answers.get('b')!(0.5);
    await flush();
    expect(volumes).toEqual([0.5]);
    expect(port.gain).toBe(0.5);
  });

  it('reads the next song ahead on preload and levels it when it takes over', () => {
    const { inner, volumes } = fakePort();
    const gainFor = jest.fn((url: string) => (url === 'next' ? 0.3 : 1));
    const port = new LevelledAudioPort(inner, gainFor);
    port.load('first');
    port.preload('next');
    expect(gainFor).toHaveBeenCalledWith('next');
    expect(volumes).toEqual([]);
    expect(port.takeOver('next')).toBe(true);
    expect(volumes).toEqual([0.3]);
  });

  it('uses a factor to hand while the real one is read, then the real one', async () => {
    const { inner, volumes } = fakePort();
    let answer: (n: number) => void = () => undefined;
    const port = new LevelledAudioPort(inner, () => ({
      now: 0.7,
      later: new Promise<number>((resolve) => (answer = resolve)),
    }));
    port.load('a');
    expect(volumes).toEqual([0.7]);
    answer(0.4);
    await flush();
    expect(volumes).toEqual([0.7, 0.4]);
  });

  it('levels the next song the moment RNTP moves onto it, before core takes it over', async () => {
    const { inner, volumes, emit } = fakePort();
    let answer: (n: number) => void = () => undefined;
    const port = new LevelledAudioPort(inner, (url) =>
      url === 'next' ? { later: new Promise<number>((resolve) => (answer = resolve)) } : 1,
    );
    port.load('first');
    port.preload('next');
    answer(0.2);
    await flush();
    expect(volumes).toEqual([]);
    emit({ type: 'ended' });
    expect(volumes).toEqual([0.2]);
  });

  it('re-asks on refresh, and a failing lookup leaves the volume alone', () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { inner, volumes } = fakePort();
    let factor = 1;
    const port = new LevelledAudioPort(inner, () => factor);
    port.load('a');
    factor = 0.6;
    port.refresh();
    expect(volumes).toEqual([0.6]);
    const broken = new LevelledAudioPort(inner, () => {
      throw new Error('no');
    });
    broken.load('a');
    expect(volumes).toEqual([0.6]);
    jest.restoreAllMocks();
  });
});

describe('LoudnessCache', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  const song = track('s1', { albumId: 'al1', normalizationGain: -7 });
  const id3 = (value: string) => {
    const frame = [0, ...'REPLAYGAIN_TRACK_GAIN'].concat([0], [...value]);
    const body = frame.map((c) => (typeof c === 'string' ? c.charCodeAt(0) : c));
    const tag = [...'TXXX'].map((c) => c.charCodeAt(0)).concat([0, 0, 0, body.length, 0, 0], body);
    return Uint8Array.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, tag.length, ...tag, 0, 0, 0, 0]);
  };
  const sources = (over: Partial<LoudnessSources> = {}): LoudnessSources => ({
    readHead: jest.fn(() => Promise.resolve(id3('-4 dB'))),
    maxBytes: () => 1024 * 1024,
    serverGains: jest.fn(() => Promise.resolve({ track: -6, album: -9 })),
    heldGains: () => ({ track: -7, album: undefined }),
    ...over,
  });

  it("merges the file's tags with the server's current song and album gains, and reads a song once", async () => {
    const s = sources();
    const cache = new LoudnessCache(s);
    expect(cache.held(song)).toEqual({ serverTrackGain: -7, serverAlbumGain: undefined });
    const first = cache.get(song);
    expect(cache.get(song)).toBe(first);
    await expect(first).resolves.toEqual({
      trackGain: -4,
      serverTrackGain: -6,
      serverAlbumGain: -9,
    });
    await cache.get(song);
    expect(s.readHead).toHaveBeenCalledTimes(1);
    expect(cache.peek(song)?.trackGain).toBe(-4);
  });

  it('falls back to the gains the phone holds, read afresh, when the server cannot be asked', async () => {
    const library: { album?: number } = {};
    const cache = new LoudnessCache(
      sources({
        serverGains: () => Promise.reject(new Error('offline')),
        heldGains: () => ({ track: -7, album: library.album }),
      }),
    );
    await cache.get(song);
    expect(cache.peek(song)?.serverAlbumGain).toBeUndefined();
    library.album = -9;
    expect(cache.peek(song)?.serverAlbumGain).toBe(-9);
  });

  it("keeps the server's gains when the file cannot be read, and tries the file again next time", async () => {
    const readHeadFn = jest.fn(() => Promise.reject(new Error('offline')));
    const cache = new LoudnessCache(sources({ readHead: readHeadFn }));
    await expect(cache.get(song)).resolves.toEqual({
      serverTrackGain: -6,
      serverAlbumGain: -9,
    });
    expect(cache.peek(song)).toBeUndefined();
    await cache.get(song);
    expect(readHeadFn).toHaveBeenCalledTimes(2);
  });

  it('reads no further than the first bytes on mobile data', async () => {
    const big = new Uint8Array(300_000);
    big.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 8, 0, 0]);
    const readHeadFn = jest.fn((_t: Track, n: number) => Promise.resolve(big.subarray(0, n)));
    const cache = new LoudnessCache(sources({ readHead: readHeadFn, maxBytes: () => 65_536 }));
    await cache.get(song);
    expect(readHeadFn.mock.calls.map((c) => c[1])).toEqual([65_536]);
  });

  it('keeps nothing from a read that was running when the cache was cleared', async () => {
    const finish: ((b: Uint8Array) => void)[] = [];
    const readHeadFn = jest.fn(() => new Promise<Uint8Array>((resolve) => finish.push(resolve)));
    const cache = new LoudnessCache(sources({ readHead: readHeadFn }));
    const old = cache.get(song);
    await flush();
    cache.clear();
    const fresh = cache.get(song);
    expect(fresh).not.toBe(old);
    await flush();
    finish[0]!(id3('-1 dB'));
    await old;
    expect(cache.peek(song)).toBeUndefined();
    expect(cache.get(song)).toBe(fresh);
    finish[1]!(id3('-2 dB'));
    await fresh;
    expect(cache.peek(song)?.trackGain).toBe(-2);
  });
});

describe('readHead', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('asks for a byte range and keeps only the head when the server sends the whole file', async () => {
    const fetchMock = jest.fn(() =>
      Promise.resolve(new Response(new Uint8Array(10), { status: 200 })),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    const head = await readHead('http://x/file', 4);
    expect(head.length).toBe(4);
    expect(fetchMock).toHaveBeenCalledWith('http://x/file', { headers: { Range: 'bytes=0-3' } });
    global.fetch = jest.fn(() =>
      Promise.resolve(new Response('', { status: 403 })),
    ) as unknown as typeof fetch;
    await expect(readHead('http://x/file', 4)).rejects.toThrow('HTTP 403');
  });
});

describe('leveling in the app player', () => {
  const realFetch = global.fetch;
  const songs: Track[] = [
    track('1', { albumId: album.id, trackNumber: 1, normalizationGain: -6 }),
    track('2', { albumId: album.id, trackNumber: 2, normalizationGain: -2 }),
  ];

  beforeEach(() => {
    rntp.resetMock();
    resetPlayerForTests();
    // The files carry no tags here, so Jellyfin's gains stand in.
    global.fetch = jest.fn(() =>
      Promise.resolve(new Response(new Uint8Array(16), { status: 206 })),
    ) as unknown as typeof fetch;
    signIn();
    setLibrary(songs, [{ ...album, normalizationGain: -10 }]);
  });

  afterEach(() => {
    global.fetch = realFetch;
    updateSettings({ leveling: 'off', levelingPreamp: 0 });
    resetPlayerForTests();
    signOutForTests();
  });

  const volumes = () =>
    rntp.state.calls.filter((c) => c[0] === 'volume').map((c) => c[1] as number);

  it('sets no volume while leveling is off', async () => {
    expect(settingsStore.get().leveling).toBe('off');
    await act(async () => getPlayer().playTracks(songs, 0));
    await flush();
    expect(volumes()).toEqual([]);
  });

  it("levels by the song's gain in track mode, the album's in album mode, and follows the preamp", async () => {
    updateSettings({ leveling: 'track' });
    await act(async () => getPlayer().playTracks(songs, 0));
    await flush();
    expect(volumes().at(-1)).toBeCloseTo(dbToFactor(-6));
    await act(async () => updateSettings({ leveling: 'album' }));
    await flush();
    expect(volumes().at(-1)).toBeCloseTo(dbToFactor(-10));
    await act(async () => updateSettings({ levelingPreamp: 3 }));
    await flush();
    expect(volumes().at(-1)).toBeCloseTo(dbToFactor(-7));
    await act(async () => updateSettings({ leveling: 'off' }));
    await flush();
    expect(volumes().at(-1)).toBe(1);
  });

  it('falls back to the song gain in album mode once the queue is shuffled', async () => {
    updateSettings({ leveling: 'album' });
    await act(async () => getPlayer().playTracks(songs, 0));
    await flush();
    expect(volumes().at(-1)).toBeCloseTo(dbToFactor(-10));
    await act(async () => getPlayer().setShuffle(true));
    await flush();
    const current = getPlayer().snapshot.queue.items[getPlayer().snapshot.queue.index]!;
    expect(volumes().at(-1)).toBeCloseTo(dbToFactor(current.normalizationGain!));
  });

  it("keeps the listener's own volume under the factor", async () => {
    updateSettings({ leveling: 'track' });
    await act(async () => getPlayer().playTracks(songs, 1));
    await flush();
    await act(async () => getPlayer().setVolume(0.5));
    await flush();
    expect(volumes().at(-1)).toBeCloseTo(0.5 * dbToFactor(-2));
    expect(getPlayer().snapshot.volume).toBe(0.5);
  });
});
