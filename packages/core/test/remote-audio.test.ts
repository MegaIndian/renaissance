import { describe, expect, it, vi } from 'vitest';

import type { AudioEvent } from '../src/playback';
import { defaultPlaybackSettings } from '../src/playback-policy';
import { RemoteAudioPort, castContentType, castPlaybackSettings } from '../src/remote-audio';
import type { RemoteChange, RemoteControl, RemoteLoadRequest } from '../src/remote-audio';
import { track } from './fixtures';

class FakeControl implements RemoteControl {
  loads: RemoteLoadRequest[] = [];
  log: string[] = [];
  refuse = false;
  private listeners = new Set<(change: RemoteChange) => void>();
  private resolveLoad: (() => void) | null = null;
  hold = false;
  load(request: RemoteLoadRequest) {
    this.loads.push(request);
    if (this.refuse) return Promise.reject(new Error('LOAD_FAILED'));
    if (this.hold)
      return new Promise<void>((resolve) => {
        this.resolveLoad = resolve;
      });
    return Promise.resolve();
  }
  release() {
    this.resolveLoad?.();
  }
  play() {
    this.log.push('play');
  }
  pause() {
    this.log.push('pause');
  }
  seek(s: number) {
    this.log.push(`seek ${s}`);
  }
  setVolume(v: number) {
    this.log.push(`volume ${v}`);
  }
  on(listener: (change: RemoteChange) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(change: RemoteChange) {
    for (const l of this.listeners) l(change);
  }
  get listening() {
    return this.listeners.size;
  }
}

function setup() {
  const control = new FakeControl();
  const port = new RemoteAudioPort(control, {
    describe: (t) => ({ title: t.title, artist: t.artistName, album: 'LP', images: ['art'] }),
  });
  const events: AudioEvent[] = [];
  port.on((e) => events.push(e));
  return { control, port, events };
}

const song = track('1', { codec: 'flac', container: 'flac', duration: 200 });

describe('RemoteAudioPort', () => {
  it('sends the song with its metadata, type and position on play', async () => {
    const { control, port, events } = setup();
    port.load('http://h/a.flac', 12, { track: song, method: 'direct' });
    expect(control.loads).toEqual([]);
    expect(port.duration()).toBe(200);
    expect(port.position()).toBe(12);
    await port.play();
    expect(control.loads).toEqual([
      {
        url: 'http://h/a.flac',
        contentType: 'audio/flac',
        position: 12,
        duration: 200,
        autoplay: true,
        metadata: { title: 'Track 1', artist: 'Artist', album: 'LP', images: ['art'] },
        trackId: '1',
      },
    ]);
    expect(events).toEqual([{ type: 'playing' }]);
    // A second play resumes; pause and seek go to the receiver.
    await port.play();
    port.pause();
    port.seek(30);
    port.setVolume(0.4);
    expect(control.log).toEqual(['play', 'pause', 'seek 30', 'volume 0.4']);
    expect(port.position()).toBe(30);
  });

  it('a seek or pause before the song is sent changes what is sent', async () => {
    const { control, port } = setup();
    port.load('http://h/a', 0);
    port.seek(44);
    port.pause();
    await port.play();
    expect(control.log).toEqual([]);
    expect(control.loads[0]).toMatchObject({
      position: 44,
      metadata: null,
      contentType: 'audio/mpeg',
      duration: null,
    });
  });

  it('turns receiver states into player events, and finished into ended once', async () => {
    const { control, port, events } = setup();
    port.load('http://h/a', 0, { track: song, method: 'direct' });
    await port.play();
    events.length = 0;
    control.emit({ type: 'duration', duration: 201 });
    control.emit({ type: 'time', position: 5 });
    control.emit({ type: 'duration', duration: 0 });
    control.emit({ type: 'state', state: 'buffering' });
    control.emit({ type: 'state', state: 'paused' });
    control.emit({ type: 'state', state: 'playing' });
    control.emit({ type: 'state', state: 'idle', idleReason: 'finished' });
    control.emit({ type: 'state', state: 'idle', idleReason: 'finished' });
    expect(events).toEqual([
      { type: 'time', position: 0, duration: 201 },
      { type: 'time', position: 5, duration: 201 },
      { type: 'time', position: 5, duration: 201 },
      { type: 'waiting' },
      { type: 'paused' },
      { type: 'playing' },
      { type: 'ended' },
    ]);
  });

  it('ignores the old song’s reports while the next loads, and reports a receiver error', async () => {
    const { control, port, events } = setup();
    port.load('http://h/a', 0, { track: song, method: 'direct' });
    await port.play();
    control.emit({ type: 'time', position: 150 });
    control.hold = true;
    port.load('http://h/b', 0);
    const second = port.play();
    events.length = 0;
    control.emit({ type: 'time', position: 151 });
    control.emit({ type: 'duration', duration: 400 });
    control.emit({ type: 'state', state: 'idle', idleReason: 'interrupted' });
    control.emit({ type: 'state', state: 'idle', idleReason: 'finished' });
    expect(events).toEqual([]);
    control.release();
    await second;
    expect(port.position()).toBe(0);
    control.emit({ type: 'state', state: 'idle', idleReason: 'error' });
    control.emit({ type: 'state', state: 'idle', idleReason: 'error' });
    expect(events).toEqual([{ type: 'playing' }, { type: 'error', message: 'cast' }]);
  });

  it('a song stopped on the TV pauses, and the next play sends it again from that spot', async () => {
    const { control, port, events } = setup();
    port.load('http://h/a', 0, { track: song, method: 'direct' });
    await port.play();
    control.emit({ type: 'time', position: 60 });
    events.length = 0;
    control.emit({ type: 'state', state: 'idle', idleReason: 'cancelled' });
    expect(events).toEqual([{ type: 'paused' }]);
    port.pause(); // nothing on the receiver to pause
    port.seek(70); // kept for the next send
    expect(control.log).toEqual([]);
    await port.play();
    expect(control.loads).toHaveLength(2);
    expect(control.loads[1]).toMatchObject({ url: 'http://h/a', position: 70 });
    // A later play just resumes.
    await port.play();
    expect(control.log).toEqual(['play']);
  });

  it('with no reason, an idle at the end is the end and one midway is a stop', async () => {
    const { control, port, events } = setup();
    port.load('http://h/a', 0, { track: song, method: 'direct' });
    await port.play();
    control.emit({ type: 'time', position: 199 });
    control.emit({ type: 'state', state: 'idle', idleReason: null });
    expect(events.at(-1)).toEqual({ type: 'ended' });
    port.load('http://h/b', 0, { track: song, method: 'direct' });
    await port.play();
    control.emit({ type: 'time', position: 20 });
    control.emit({ type: 'state', state: 'idle' });
    expect(events.at(-1)).toEqual({ type: 'paused' });
    control.emit({ type: 'state', state: 'playing' }); // resumed on the TV
    port.pause();
    expect(control.log).toEqual(['pause']);
  });

  it('a pause or seek pressed during a load applies to the new song', async () => {
    const { control, port, events } = setup();
    control.hold = true;
    port.load('http://h/a', 0);
    const loaded = port.play();
    port.pause();
    port.seek(15);
    expect(control.log).toEqual([]);
    control.release();
    await loaded;
    expect(control.log).toEqual(['seek 15', 'pause']);
    expect(port.position()).toBe(15);
    expect(events).toEqual([{ type: 'paused' }]);
    // Play during a load cancels a pause pressed before it.
    port.load('http://h/b', 0);
    const again = port.play();
    port.pause();
    await port.play();
    control.release();
    await again;
    expect(events.at(-1)).toEqual({ type: 'playing' });
  });

  it('an idle before anything played is not an end', () => {
    const { control, events } = setup();
    control.emit({ type: 'state', state: 'idle', idleReason: 'finished' });
    expect(events).toEqual([]);
  });

  it('a session joined paused ignores the receiver until a song is sent', async () => {
    const { control, port, events } = setup();
    control.emit({ type: 'state', state: 'playing' });
    control.emit({ type: 'time', position: 99 });
    port.load('http://h/a', 10, { track: song, method: 'direct' });
    control.emit({ type: 'state', state: 'idle', idleReason: 'finished' });
    expect(events).toEqual([]);
    expect(port.position()).toBe(10);
    await port.play();
    control.emit({ type: 'time', position: 11 });
    expect(events.at(-1)).toEqual({ type: 'time', position: 11, duration: 200 });
  });

  it('adopting a song the receiver already plays sends nothing and follows its reports', async () => {
    const { control, port, events } = setup();
    port.adopt('http://h/a.flac', 40, { track: song, method: 'direct' }, true);
    expect(control.loads).toEqual([]);
    expect(events).toEqual([{ type: 'playing' }]);
    expect(port.position()).toBe(40);
    expect(port.duration()).toBe(200);
    control.emit({ type: 'time', position: 41 });
    expect(events.at(-1)).toEqual({ type: 'time', position: 41, duration: 200 });
    port.pause();
    await port.play();
    expect(control.log).toEqual(['pause', 'play']);
    control.emit({ type: 'state', state: 'idle', idleReason: 'finished' });
    expect(events.at(-1)).toEqual({ type: 'ended' });
    // Stopped on the TV after an adopt: the next play sends the song again from its spot.
    port.adopt('http://h/a.flac', 50, { track: song, method: 'direct' }, false);
    expect(events.at(-1)).toEqual({ type: 'paused' });
    control.emit({ type: 'state', state: 'idle', idleReason: 'interrupted' });
    await port.play();
    expect(control.loads).toHaveLength(1);
    expect(control.loads[0]).toMatchObject({ url: 'http://h/a.flac', position: 50, trackId: '1' });
  });

  it('a load replaced by a newer one settles quietly (a fast Next, Next)', async () => {
    const settle: { resolve: () => void; reject: (e: Error) => void }[] = [];
    const control = new FakeControl();
    control.load = (request) => {
      control.loads.push(request);
      return new Promise<void>((resolve, reject) => settle.push({ resolve, reject }));
    };
    const port = new RemoteAudioPort(control);
    const events: AudioEvent[] = [];
    port.on((e) => events.push(e));
    port.load('http://h/a');
    const first = port.play();
    port.load('http://h/b');
    const second = port.play();
    settle[0]?.reject(new Error('LOAD_CANCELLED'));
    await expect(first).resolves.toBeUndefined();
    // The old song's reports still wait for the newer load.
    control.emit({ type: 'state', state: 'idle', idleReason: 'interrupted' });
    expect(events).toEqual([]);
    settle[1]?.resolve();
    await second;
    expect(events).toEqual([{ type: 'playing' }]);
  });

  it('a refused load rejects play', async () => {
    const { control, port } = setup();
    control.refuse = true;
    port.load('http://h/a', 0);
    await expect(port.play()).rejects.toThrow('LOAD_FAILED');
    const bare = new RemoteAudioPort({
      ...control,
      load: () => Promise.reject('string'),
      on: () => () => undefined,
    } as unknown as RemoteControl);
    bare.load('http://h/a');
    await expect(bare.play()).rejects.toThrow('cast');
  });

  it('holds no spare and stops listening on destroy', () => {
    const { control, port } = setup();
    const listener = vi.fn();
    port.on(listener);
    port.preload();
    expect(port.takeOver()).toBe(false);
    port.destroy();
    expect(control.listening).toBe(0);
    control.emit({ type: 'state', state: 'playing' });
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('cast helpers', () => {
  it('narrows direct play to what the receiver plays', () => {
    expect(castPlaybackSettings(defaultPlaybackSettings).directPlayCodecs).toEqual([
      'flac',
      'mp3',
      'aac',
      'opus',
      'vorbis',
      'm4a',
      'ogg',
    ]);
  });

  it('names the media type from the container, then the codec; a transcode is MP3', () => {
    expect(castContentType(track('1', { container: 'm4a', codec: 'aac' }), 'direct')).toBe(
      'audio/mp4',
    );
    expect(castContentType(track('1', { container: 'mka', codec: 'opus' }), 'direct')).toBe(
      'audio/ogg',
    );
    expect(castContentType(track('1', { codec: 'wav' }), 'direct')).toBe('audio/wav');
    expect(castContentType(track('1', { container: 'xyz' }), 'direct')).toBe('audio/mpeg');
    expect(castContentType(track('1'), 'direct')).toBe('audio/mpeg');
    expect(castContentType(track('1', { codec: 'flac' }), 'transcode')).toBe('audio/mpeg');
    expect(castContentType(undefined, undefined)).toBe('audio/mpeg');
  });
});
