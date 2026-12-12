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

  it('ignores the idle of a song being replaced, and reports a receiver error', async () => {
    const { control, port, events } = setup();
    port.load('http://h/a', 0);
    await port.play();
    control.hold = true;
    port.load('http://h/b', 0);
    const second = port.play();
    events.length = 0;
    control.emit({ type: 'state', state: 'idle', idleReason: 'interrupted' });
    control.emit({ type: 'state', state: 'idle', idleReason: 'finished' });
    expect(events).toEqual([]);
    control.release();
    await second;
    control.emit({ type: 'state', state: 'idle', idleReason: 'cancelled' });
    control.emit({ type: 'state', state: 'idle', idleReason: 'error' });
    expect(events).toEqual([{ type: 'playing' }, { type: 'error', message: 'cast' }]);
  });

  it('an idle before anything played is not an end', () => {
    const { control, events } = setup();
    control.emit({ type: 'state', state: 'idle', idleReason: 'finished' });
    expect(events).toEqual([]);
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
