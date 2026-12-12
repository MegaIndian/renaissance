import type { AudioEvent } from '@renaissance/core';
import TrackPlayer from 'react-native-track-player';

import { RntpAudioPort, setupPlayer } from './audio';
import { extensionFor, id3Length } from './prefetch';
import type { Prefetcher } from './prefetch';

// The in-memory RNTP from jest.setup.js.
const rntp = jest.requireMock('react-native-track-player') as {
  Event: {
    PlaybackState: string;
    PlaybackError: string;
    PlaybackQueueEnded: string;
    PlaybackActiveTrackChanged: string;
    PlaybackProgressUpdated: string;
  };
  State: { Playing: string; Paused: string; Buffering: string; None: string };
  emit: (event: string, payload?: unknown) => void;
  state: { queue: { url: string }[]; active: number | undefined; calls: unknown[][] };
  resetMock: () => void;
};

/** Let the port's chain of RNTP calls drain. */
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function port() {
  const events: AudioEvent[] = [];
  const audio = new RntpAudioPort(
    (url) => ({ title: `title of ${url}` }),
    () => Promise.resolve(),
  );
  audio.on((e) => events.push(e));
  return { audio, events };
}

describe('RntpAudioPort', () => {
  beforeEach(() => rntp.resetMock());

  it('sets the player up once, and lives with a player a reload left behind', async () => {
    (TrackPlayer.setupPlayer as jest.Mock).mockRejectedValueOnce(
      new Error('The player has already been initialized via setupPlayer.'),
    );
    await setupPlayer();
    await setupPlayer();
    expect(TrackPlayer.setupPlayer).toHaveBeenCalledTimes(1);
    expect(TrackPlayer.updateOptions).toHaveBeenCalledWith(
      expect.objectContaining({ progressUpdateEventInterval: 1 }),
    );
  });

  it('loads one stream with its title, seeks to the start position, plays, pauses, sets volume', async () => {
    const { audio } = port();
    audio.load('u1', 30);
    await audio.play();
    audio.pause();
    audio.seek(12);
    audio.setVolume(0.5);
    await flush();
    expect(rntp.state.calls).toEqual([
      ['reset'],
      ['add', 'u1'],
      ['seek', 30],
      ['play'],
      ['pause'],
      ['seek', 12],
      ['volume', 0.5],
    ]);
    expect(TrackPlayer.add).toHaveBeenCalledWith({ id: 'u1', url: 'u1', title: 'title of u1' });
    expect(audio.position()).toBe(12);
  });

  it('preloads the next stream behind the current one and replaces it when the next changes', async () => {
    const { audio } = port();
    audio.preload('ignored before a load');
    audio.load('u1');
    audio.preload('u2');
    audio.preload('u2');
    audio.preload('u3');
    audio.preload(null);
    await flush();
    expect(rntp.state.calls).toEqual([
      ['reset'],
      ['add', 'u1'],
      ['removeUpcoming'],
      ['add', 'u2'],
      ['removeUpcoming'],
      ['add', 'u3'],
      ['removeUpcoming'],
    ]);
  });

  it("RNTP moving onto the preloaded stream by itself is the song's end; takeOver adopts it", async () => {
    const { audio, events } = port();
    audio.load('u1');
    audio.preload('u2');
    await flush();
    rntp.state.active = 1;
    rntp.emit(rntp.Event.PlaybackActiveTrackChanged, {
      lastTrack: { url: 'u1' },
      track: { url: 'u2' },
      lastPosition: 100,
    });
    expect(events).toEqual([{ type: 'ended' }]);
    expect(audio.takeOver('u2')).toBe(true);
    await flush();
    // No skip: RNTP is already on it; the finished item is dropped.
    expect(rntp.state.calls.slice(-1)).toEqual([['remove', [0]]]);
    expect(rntp.state.queue.map((t) => t.url)).toEqual(['u2']);
  });

  it('Next with the next song buffered skips onto it; anything else is not adopted', async () => {
    const { audio } = port();
    expect(audio.takeOver('u2')).toBe(false);
    audio.load('u1');
    audio.preload('u2');
    expect(audio.takeOver('u3')).toBe(false);
    expect(audio.takeOver('u2')).toBe(true);
    await flush();
    expect(rntp.state.calls.slice(-2)).toEqual([['skipToNext'], ['remove', [0]]]);
  });

  it('maps progress, state and errors to core events; a queue end counts only at the end of the song', async () => {
    const { audio, events } = port();
    audio.load('u1');
    await flush();
    rntp.emit(rntp.Event.PlaybackQueueEnded, {});
    expect(events).toEqual([]);
    rntp.emit(rntp.Event.PlaybackProgressUpdated, { position: 99, duration: 100 });
    rntp.emit(rntp.Event.PlaybackState, { state: rntp.State.Playing });
    rntp.emit(rntp.Event.PlaybackState, { state: rntp.State.Buffering });
    rntp.emit(rntp.Event.PlaybackState, { state: rntp.State.Paused });
    rntp.emit(rntp.Event.PlaybackState, { state: rntp.State.None });
    rntp.emit(rntp.Event.PlaybackQueueEnded, {});
    rntp.emit(rntp.Event.PlaybackError, { code: 'x', message: '' });
    expect(events).toEqual([
      { type: 'time', position: 99, duration: 100 },
      { type: 'playing' },
      { type: 'waiting' },
      { type: 'paused' },
      { type: 'ended' },
      { type: 'error', message: 'x' },
    ]);
    expect(audio.duration()).toBe(100);
  });

  it('a stream without a duration ends at the length the song is known to have', async () => {
    const events: AudioEvent[] = [];
    const audio = new RntpAudioPort(
      () => ({ duration: 60 }),
      () => Promise.resolve(),
    );
    audio.on((e) => events.push(e));
    audio.load('u1');
    await flush();
    rntp.emit(rntp.Event.PlaybackProgressUpdated, { position: 59, duration: 0 });
    rntp.emit(rntp.Event.PlaybackQueueEnded, {});
    expect(events.at(-1)).toEqual({ type: 'ended' });
  });

  it('a change of track it did not preload is not reported as an ending', async () => {
    const { audio, events } = port();
    audio.load('u1');
    audio.preload('u2');
    await flush();
    rntp.emit(rntp.Event.PlaybackActiveTrackChanged, {
      lastTrack: { url: 'other' },
      track: { url: 'u2' },
    });
    rntp.emit(rntp.Event.PlaybackActiveTrackChanged, {
      lastTrack: { url: 'u1' },
      track: { url: 'u9' },
    });
    expect(events).toEqual([]);
  });

  it('destroy stops listening and resets the player', async () => {
    const { audio, events } = port();
    audio.load('u1');
    audio.destroy();
    await flush();
    rntp.emit(rntp.Event.PlaybackState, { state: rntp.State.Playing });
    expect(events).toEqual([]);
    expect(rntp.state.calls.at(-1)).toEqual(['reset']);
  });

  it('a failed RNTP call does not stop the calls after it', async () => {
    const { audio } = port();
    (TrackPlayer.pause as jest.Mock).mockRejectedValueOnce(new Error('nope'));
    audio.load('u1');
    audio.pause();
    await audio.play();
    expect(rntp.state.calls.at(-1)).toEqual(['play']);
  });

  describe('fetching the next song ahead', () => {
    /** A prefetcher whose downloads the test finishes by hand. */
    function fake() {
      const pending = new Map<
        string,
        { resolve: (uri: string) => void; reject: (e: Error) => void }
      >();
      const cancelled: string[] = [];
      const discarded: string[] = [];
      const prefetcher: Prefetcher = {
        fetch: (url) => ({
          done: new Promise<string>((resolve, reject) => pending.set(url, { resolve, reject })),
          cancel: () => cancelled.push(url),
        }),
        discard: (uri) => discarded.push(uri),
      };
      const events: AudioEvent[] = [];
      const audio = new RntpAudioPort(
        () => ({ duration: 100 }),
        () => Promise.resolve(),
        prefetcher,
      );
      audio.on((e) => events.push(e));
      return { audio, events, pending, cancelled, discarded };
    }

    it('starts the download as soon as the next song is known and swaps the queued item for the file', async () => {
      const { audio, pending } = fake();
      audio.load('u1');
      audio.preload('u2');
      await flush();
      // Requested at the start of the current song, not at its end.
      expect([...pending.keys()]).toEqual(['u2']);
      pending.get('u2')!.resolve('file:///cache/u2.flac');
      await flush();
      expect(rntp.state.queue).toEqual([
        expect.objectContaining({ id: 'u1', url: 'u1' }),
        expect.objectContaining({ id: 'u2', url: 'file:///cache/u2.flac' }),
      ]);
    });

    it('moving onto the fetched file is still the end of the song, matched by its stream id', async () => {
      const { audio, events, pending } = fake();
      audio.load('u1');
      audio.preload('u2');
      pending.get('u2')!.resolve('file:///cache/u2.flac');
      await flush();
      rntp.state.active = 1;
      rntp.emit(rntp.Event.PlaybackActiveTrackChanged, {
        lastTrack: { id: 'u1', url: 'u1' },
        track: { id: 'u2', url: 'file:///cache/u2.flac' },
      });
      expect(events).toEqual([{ type: 'ended' }]);
      expect(audio.takeOver('u2')).toBe(true);
    });

    it('a next song that changes cancels its download, and a late file is thrown away', async () => {
      const { audio, pending, cancelled, discarded } = fake();
      audio.load('u1');
      audio.preload('u2');
      audio.preload('u3');
      expect(cancelled).toEqual(['u2']);
      pending.get('u2')!.resolve('file:///cache/u2.flac');
      await flush();
      expect(discarded).toEqual(['file:///cache/u2.flac']);
      expect(rntp.state.queue.map((t) => t.url)).toEqual(['u1', 'u3']);
    });

    it('a file fetched too close to the end is not swapped in', async () => {
      const { audio, pending, discarded } = fake();
      audio.load('u1');
      audio.preload('u2');
      await flush();
      rntp.emit(rntp.Event.PlaybackProgressUpdated, { position: 99, duration: 100 });
      pending.get('u2')!.resolve('file:///cache/u2.flac');
      await flush();
      expect(discarded).toEqual(['file:///cache/u2.flac']);
      expect(rntp.state.queue.map((t) => t.url)).toEqual(['u1', 'u2']);
    });

    it('a failed download leaves the streamed item queued', async () => {
      const { audio, pending } = fake();
      audio.load('u1');
      audio.preload('u2');
      pending.get('u2')!.reject(new Error('offline'));
      await flush();
      expect(rntp.state.queue.map((t) => t.url)).toEqual(['u1', 'u2']);
    });

    it('the file of a song that is neither playing nor next is deleted', async () => {
      const { audio, pending, discarded } = fake();
      audio.load('u1');
      audio.preload('u2');
      pending.get('u2')!.resolve('file:///cache/u2.flac');
      await flush();
      expect(audio.takeOver('u2')).toBe(true);
      audio.preload('u3');
      expect(discarded).toEqual([]);
      audio.load('u9');
      // Deleted only once RNTP has been reset off that file.
      expect(discarded).toEqual([]);
      await flush();
      expect(discarded).toEqual(['file:///cache/u2.flac']);
      expect(rntp.state.calls.at(-1)).toEqual(['add', 'u9']);
    });

    it('a prefetcher that throws at once (no room in the cache) leaves the next song streaming', async () => {
      const audio = new RntpAudioPort(
        () => undefined,
        () => Promise.resolve(),
        {
          fetch: () => {
            throw new Error('disk full');
          },
          discard: () => undefined,
        },
      );
      audio.load('u1');
      expect(() => audio.preload('u2')).not.toThrow();
      await flush();
      expect(rntp.state.queue.map((t) => t.url)).toEqual(['u1', 'u2']);
    });
  });

  it('names the container a fetched file starts with', () => {
    const bytes = (text: string, ...extra: number[]) =>
      Uint8Array.from([...text].map((c) => c.charCodeAt(0)).concat(extra));
    expect(extensionFor(bytes('fLaC'))).toBe('flac');
    expect(extensionFor(bytes('OggS'))).toBe('ogg');
    expect(extensionFor(bytes('RIFF\0\0\0\0WAVE'))).toBe('wav');
    expect(extensionFor(bytes('\0\0\0\x20ftypM4A '))).toBe('m4a');
    expect(extensionFor(Uint8Array.from([0xff, 0xfb, 0x90]))).toBe('mp3');
    // ADTS AAC: the same sync bits, layer 00.
    expect(extensionFor(Uint8Array.from([0xff, 0xf1, 0x50]))).toBe('aac');
    expect(extensionFor(Uint8Array.from([0xff, 0xf9, 0x50]))).toBe('aac');
    expect(extensionFor(bytes('<html>'))).toBeNull();
    expect(extensionFor(bytes('ID3'))).toBeNull();
  });

  it('measures an ID3 tag so the container after it is the one named', () => {
    // Size 0x00 0x00 0x02 0x01 synchsafe = 257, plus the 10-byte header.
    expect(id3Length(Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 2, 1]))).toBe(267);
    // With a footer flag.
    expect(id3Length(Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0x10, 0, 0, 0, 5]))).toBe(25);
    expect(id3Length(Uint8Array.from([0x66, 0x4c, 0x61, 0x43, 0, 0, 0, 0, 0, 0]))).toBe(0);
  });
});
