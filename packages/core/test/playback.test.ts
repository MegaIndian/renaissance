import { describe, expect, it, vi } from 'vitest';

import { secondsToTicks } from '../src/adapters/jellyfin';
import { PlaybackReporter } from '../src/play-reporting';
import { defaultSpeedMemory } from '../src/playback-speed';
import type { SpeedMemory } from '../src/playback-speed';
import { Player } from '../src/playback';
import type { AudioEvent, AudioPort, PlayerDeps } from '../src/playback';
import type { Track } from '../src/models';
import type { PlaybackReport, ServerAdapter, StreamQuality } from '../src/server-adapter';
import { session, track } from './fixtures';

/** A fake media layer: two slots, instant events, every call recorded. */
class FakeAudio implements AudioPort {
  log: string[] = [];
  current: string | null = null;
  spare: string | null = null;
  pos = 0;
  dur = 180;
  private listeners = new Set<(e: AudioEvent) => void>();
  rejectPlay = false;
  /** The next load fails the way a refused stream does: an `error` event after `load` returned. */
  failNextLoad = false;
  load(url: string, position = 0) {
    this.current = url;
    this.pos = position;
    this.log.push(`load ${new URL(url).pathname}@${position}`);
    if (this.failNextLoad) {
      this.failNextLoad = false;
      queueMicrotask(() => this.emit({ type: 'error', message: 'refused' }));
    }
  }
  play() {
    this.log.push('play');
    if (this.rejectPlay) return Promise.reject(new Error('NotAllowedError'));
    this.emit({ type: 'playing' });
    return Promise.resolve();
  }
  pause() {
    this.log.push('pause');
    this.emit({ type: 'paused' });
  }
  seek(s: number) {
    this.pos = s;
    this.log.push(`seek ${s}`);
  }
  setVolume(v: number) {
    this.log.push(`volume ${v}`);
  }
  rate = 1;
  setPlaybackRate(r: number) {
    this.rate = r;
  }
  preload(url: string | null) {
    this.spare = url;
    this.log.push(`preload ${url ? new URL(url).pathname : 'none'}`);
  }
  takeOver(url: string) {
    if (this.spare !== url) return false;
    this.current = url;
    this.spare = null;
    this.pos = 0;
    this.log.push(`takeover ${new URL(url).pathname}`);
    return true;
  }
  position() {
    return this.pos;
  }
  duration() {
    return this.dur;
  }
  on(listener: (e: AudioEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  destroy() {
    this.log.push('destroy');
  }
  emit(e: AudioEvent) {
    for (const l of this.listeners) l(e);
  }
  tick(position: number) {
    this.pos = position;
    this.emit({ type: 'time', position, duration: this.dur });
  }
}

function setup(
  options: {
    reports?: PlaybackReport[];
    network?: 'wifi' | 'cellular';
    speed?: PlayerDeps['speed'];
  } = {},
) {
  const audio = new FakeAudio();
  const reports = options.reports ?? [];
  let now = 0;
  const adapter = {
    streamUrl: (_s: unknown, t: Track, quality: StreamQuality, ps?: string) =>
      `http://h/Audio/${t.id}/universal?q=${quality === 'original' ? 'o' : quality.maxBitrate}&ps=${ps ?? ''}`,
    reportPlayback: (_s: unknown, r: PlaybackReport) => {
      reports.push(r);
      return Promise.resolve();
    },
  } as unknown as ServerAdapter;
  const reporter = new PlaybackReporter({
    send: (r) => adapter.reportPlayback(session, r),
    now: () => now,
    newId: () => `ps${reports.length}`,
  });
  const player = new Player({
    audio,
    adapter,
    session: () => session,
    network: () => options.network ?? 'wifi',
    random: () => 0.5,
    reporter,
    ...(options.speed ? { speed: options.speed } : {}),
  });
  return { audio, player, reports, advance: (ms: number) => (now += ms) };
}

const tracks = ['1', '2', '3'].map((id) => track(id, { codec: 'mp3', bitrate: 320_000 }));

/** Reports go out one behind another (func AF); the tests wait for the chain to drain. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('Player', () => {
  it('plays a list from the chosen track, preloads the next, and reports started', () => {
    const { audio, player, reports } = setup();
    player.playTracks(tracks, 1);
    expect(player.snapshot.status).toBe('playing');
    expect(player.snapshot.queue.index).toBe(1);
    expect(player.snapshot.method).toBe('direct');
    expect(audio.log).toEqual(['load /Audio/2/universal@0', 'play', 'preload /Audio/3/universal']);
    expect(reports).toEqual([
      { trackId: '2', position: 0, state: 'started', method: 'direct', playSessionId: 'ps0' },
    ]);
  });

  it('hands over gaplessly at the end: the preloaded slot takes over and the old track is stopped', async () => {
    const { audio, player, reports } = setup();
    player.playTracks(tracks, 0);
    audio.tick(179);
    audio.emit({ type: 'ended' });
    expect(player.snapshot.queue.index).toBe(1);
    expect(audio.log.slice(-3)).toEqual([
      'takeover /Audio/2/universal',
      'play',
      'preload /Audio/3/universal',
    ]);
    await flush();
    expect(reports.map((r) => `${r.state} ${r.trackId} ${r.position}`)).toEqual([
      'started 1 0',
      'stopped 1 179',
      'started 2 0',
    ]);
  });

  it('stops at the end of the queue with repeat off and restarts from the top when Play is pressed', async () => {
    const { audio, player, reports } = setup();
    player.playTracks([tracks[2] as (typeof tracks)[number]]);
    expect(audio.log.at(-1)).toBe('preload none');
    audio.tick(180);
    audio.emit({ type: 'ended' });
    expect(player.snapshot.status).toBe('ended');
    await flush();
    expect(reports.at(-1)).toMatchObject({ state: 'stopped', position: 180 });
    await player.play();
    expect(player.snapshot.status).toBe('playing');
    expect(player.snapshot.position).toBe(0);
  });

  it('repeat all wraps; repeat one replays the same track at the end but Next still moves on', () => {
    const { audio, player } = setup();
    player.playTracks(tracks, 2);
    player.setRepeat('all');
    expect(audio.log.at(-1)).toBe('preload /Audio/1/universal');
    audio.emit({ type: 'ended' });
    expect(player.snapshot.queue.index).toBe(0);
    player.setRepeat('one');
    expect(audio.spare).toBeNull();
    audio.emit({ type: 'ended' });
    expect(player.snapshot.queue.index).toBe(0);
    expect(audio.log.at(-3)).toBe('load /Audio/1/universal@0');
    player.next();
    expect(player.snapshot.queue.index).toBe(1);
    player.cycleRepeat();
    expect(player.snapshot.queue.repeat).toBe('off');
  });

  it('pause, resume, seek and volume go to the port and send a progress report at once', async () => {
    const { audio, player, reports, advance } = setup();
    player.playTracks(tracks);
    audio.tick(5);
    expect(reports).toHaveLength(1);
    advance(10_000);
    audio.tick(15);
    await flush();
    expect(reports.at(-1)).toMatchObject({ state: 'progress', position: 15, paused: false });
    player.pause();
    expect(player.snapshot.status).toBe('paused');
    await flush();
    expect(reports.at(-1)).toMatchObject({ state: 'progress', paused: true });
    player.seek(60);
    expect(audio.log.at(-1)).toBe('seek 60');
    expect(player.snapshot.position).toBe(60);
    player.toggle();
    await Promise.resolve();
    expect(player.snapshot.status).toBe('playing');
    player.setVolume(2);
    expect(player.snapshot.volume).toBe(1);
    player.setVolume(0.3);
    expect(audio.log.at(-1)).toBe('volume 0.3');
  });

  it('previous restarts after three seconds, goes back before that', () => {
    const { audio, player } = setup();
    player.playTracks(tracks, 1);
    audio.tick(10);
    player.previous();
    expect(player.snapshot.queue.index).toBe(1);
    expect(audio.log.at(-1)).toBe('seek 0');
    audio.tick(1);
    player.previous();
    expect(player.snapshot.queue.index).toBe(0);
    player.previous();
    expect(player.snapshot.queue.index).toBe(0);
  });

  it('play next, add to end, jump, remove and move keep the preload in step', () => {
    const { audio, player } = setup();
    player.playTracks(tracks, 0);
    player.playNext([track('9', { codec: 'mp3' })]);
    expect(player.snapshot.queue.items.map((t) => t.id)).toEqual(['1', '9', '2', '3']);
    expect(audio.log.at(-1)).toBe('preload /Audio/9/universal');
    player.addToEnd([track('10', { codec: 'mp3' })]);
    expect(player.snapshot.queue.items.at(-1)?.id).toBe('10');
    player.move(1, 3);
    expect(player.snapshot.queue.items.map((t) => t.id)).toEqual(['1', '2', '3', '9', '10']);
    expect(audio.log.at(-1)).toBe('preload /Audio/2/universal');
    player.jumpTo(3);
    expect(player.snapshot.queue.index).toBe(3);
    expect(audio.log.at(-2)).toBe('play');
    player.removeAt(0);
    expect(player.snapshot.queue.index).toBe(2);
    player.removeAt(2);
    expect(player.snapshot.queue.items.map((t) => t.id)).toEqual(['2', '3', '10']);
    expect(player.snapshot.queue.index).toBe(2);
    expect(audio.log.at(-3)).toBe('takeover /Audio/10/universal');
    player.clear();
    expect(player.snapshot.status).toBe('idle');
    expect(player.snapshot.queue.items).toEqual([]);
  });

  it('empty-queue adds start playback', () => {
    const { audio, player } = setup();
    player.addToEnd([tracks[0] as (typeof tracks)[number]]);
    expect(player.snapshot.status).toBe('playing');
    expect(audio.log).toContain('play');
    const second = setup();
    second.player.playNext([tracks[1] as (typeof tracks)[number]]);
    expect(second.player.snapshot.queue.index).toBe(0);
  });

  it('restore loads nothing and reports nothing; the first Play loads the stream and reports started there', async () => {
    const first = setup();
    first.player.playTracks(tracks, 0);
    const saved = first.player.snapshot.queue;
    const { audio, player, reports } = setup();
    player.restore(saved, 42);
    expect(player.snapshot.status).toBe('paused');
    expect(player.snapshot.position).toBe(42);
    expect(player.snapshot.duration).toBe(180);
    expect(player.snapshot.method).toBe('direct');
    expect(audio.log.filter((l) => l.startsWith('load') || l.startsWith('preload /'))).toEqual([]);
    expect(reports).toEqual([]);
    await player.play();
    expect(audio.log).toContain('load /Audio/1/universal@42');
    expect(reports).toEqual([
      { trackId: '1', position: 42, state: 'started', method: 'direct', playSessionId: 'ps0' },
    ]);
    expect(player.snapshot.status).toBe('playing');
    // An empty saved queue only replaces the queue.
    const empty = setup();
    empty.player.restore(empty.player.snapshot.queue, 0);
    expect(empty.reports).toEqual([]);
  });

  it('the preloaded stream carries the play session id the hand-over then reports', async () => {
    const { audio, player, reports } = setup();
    player.playTracks(tracks, 0);
    const preloadedUrl = audio.spare ?? '';
    const preloadedId = new URL(preloadedUrl).searchParams.get('ps');
    expect(preloadedId).toBeTruthy();
    audio.emit({ type: 'ended' });
    await flush();
    expect(reports.at(-1)).toMatchObject({
      trackId: '2',
      state: 'started',
      playSessionId: preloadedId,
    });
    // The current stream was never built without an id either.
    expect(new URL(audio.current ?? '').searchParams.get('ps')).toBe(preloadedId);
  });

  it('shuffle on and off through the engine', () => {
    const { player } = setup();
    player.playTracks(tracks, 0);
    player.setShuffle(true, true);
    expect(player.snapshot.queue.shuffle).toBe(true);
    expect(player.snapshot.queue.albumAware).toBe(true);
    player.setShuffle(false);
    expect(player.snapshot.queue.items.map((t) => t.id)).toEqual(['1', '2', '3']);
  });

  it('transcodes on cellular when the bitrate is above the cap and tells the server so', () => {
    const { player, reports } = setup({ network: 'cellular' });
    player.playTracks([track('f', { codec: 'flac', bitrate: 900_000 })]);
    expect(player.snapshot.method).toBe('transcode');
    expect(reports[0]).toMatchObject({ method: 'transcode' });
  });

  it('a refused play and a media error become an error status; signed out is reported', () => {
    const { audio, player } = setup();
    audio.rejectPlay = true;
    player.playTracks(tracks);
    return Promise.resolve().then(() => {
      expect(player.snapshot.status).toBe('error');
      expect(player.snapshot.error).toBe('NotAllowedError');
      audio.emit({ type: 'error', message: 'decode' });
      expect(player.snapshot.error).toBe('decode');
      const signedOut = new Player({
        audio: new FakeAudio(),
        adapter: {} as ServerAdapter,
        session: () => null,
        reporter: null,
      });
      signedOut.playTracks(tracks);
      expect(signedOut.snapshot.error).toBe('signed-out');
      signedOut.destroy();
    });
  });

  it('waiting and paused events from the media layer update the status; destroy stops the track', async () => {
    const { audio, player, reports } = setup();
    player.playTracks(tracks);
    audio.emit({ type: 'waiting' });
    expect(player.snapshot.status).toBe('loading');
    audio.emit({ type: 'playing' });
    audio.emit({ type: 'paused' });
    expect(player.snapshot.status).toBe('paused');
    player.destroy();
    await flush();
    expect(reports.at(-1)?.state).toBe('stopped');
    expect(audio.log.at(-1)).toBe('destroy');
  });

  it('next at the end with repeat off ends playback instead of doing nothing', () => {
    const { player } = setup();
    player.playTracks(tracks, 2);
    player.next();
    expect(player.snapshot.status).toBe('ended');
  });
  it('a refused stream is loaded again on Play, and Next never adopts a spare buffered beside the failure (func AB)', async () => {
    const { audio, player } = setup();
    audio.failNextLoad = true;
    player.playTracks(tracks, 0);
    await flush();
    expect(player.snapshot.status).toBe('error');
    expect(player.snapshot.error).toBe('refused');
    // The failure clears the preload: the next track is not kept in a slot that shared the outage.
    expect(audio.spare).toBeNull();
    expect(audio.log.at(-1)).toBe('preload none');
    // Play loads the same stream again instead of calling play() on the broken element.
    await player.play();
    expect(audio.log.filter((l) => l.startsWith('load /Audio/1/')).length).toBe(2);
    expect(player.snapshot.status).toBe('playing');
    expect(player.snapshot.error).toBeNull();
    expect(audio.spare).toContain('/Audio/2/');
    // A failure mid-track drops the spare buffered beside it, so Next loads the following track
    // fresh instead of taking that slot over.
    audio.emit({ type: 'error', message: 'refused' });
    expect(player.snapshot.status).toBe('error');
    expect(audio.spare).toBeNull();
    player.next();
    expect(audio.log.filter((l) => l.startsWith('takeover')).length).toBe(0);
    expect(audio.log.slice(-3)).toEqual([
      'load /Audio/2/universal@0',
      'play',
      'preload /Audio/3/universal',
    ]);
    expect(player.snapshot.status).toBe('playing');
  });
});

describe('PlaybackReporter', () => {
  it('sends started, throttled progress, forced progress and stopped; swallows send errors', async () => {
    const sent: PlaybackReport[] = [];
    const onError = vi.fn();
    let now = 0;
    let fail = false;
    const reporter = new PlaybackReporter({
      send: (r) => {
        if (fail) return Promise.reject(new Error('down'));
        sent.push(r);
        return Promise.resolve();
      },
      now: () => now,
      newId: () => 'id',
      onError,
    });
    expect(reporter.playSessionId).toBeUndefined();
    reporter.progress(1);
    reporter.stopped(1);
    expect(sent).toEqual([]);
    reporter.started(track('a'), 'direct');
    expect(reporter.activeTrackId).toBe('a');
    reporter.progress(2);
    now = 9_999;
    reporter.progress(3);
    now = 10_000;
    reporter.progress(4);
    reporter.progress(5, true, true);
    await flush();
    expect(sent.map((r) => `${r.state}:${r.position}`)).toEqual([
      'started:0',
      'progress:4',
      'progress:5',
    ]);
    reporter.started(track('b'), 'transcode', 0, 7);
    await flush();
    expect(sent.at(-2)).toMatchObject({ state: 'stopped', trackId: 'a', position: 7 });
    expect(sent.at(-1)).toMatchObject({ state: 'started', trackId: 'b', method: 'transcode' });
    fail = true;
    reporter.stopped(9);
    await flush();
    expect(onError).toHaveBeenCalledOnce();
    const defaults = new PlaybackReporter({ send: () => Promise.resolve() });
    expect(defaults.started(track('c'), 'direct')).toMatch(/^[\w-]{8,}$/);
  });

  it('sends one report after another: the Started waits for the Stopped before it (func AF)', async () => {
    const sent: string[] = [];
    let release: (() => void) | undefined;
    const onError = vi.fn();
    const reporter = new PlaybackReporter({
      send: (r) => {
        sent.push(`${r.state}:${r.trackId}`);
        if (r.state === 'stopped' && r.trackId === '1') {
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        if (r.trackId === '2' && r.state === 'started') return Promise.reject(new Error('down'));
        return Promise.resolve();
      },
      newId: () => 'ps',
      onError,
    });
    reporter.started(track('1'), 'direct');
    reporter.started(track('2'), 'direct', 0, 30);
    await flush();
    expect(sent).toEqual(['started:1', 'stopped:1']);
    release?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual(['started:1', 'stopped:1', 'started:2']);
    // A failed report is handed to onError and the chain goes on.
    reporter.stopped(40);
    await new Promise((r) => setTimeout(r, 0));
    expect(onError).toHaveBeenCalledOnce();
    expect(sent.at(-1)).toBe('stopped:2');
  });
});

describe('Player speed (F29)', () => {
  const talk = ['p1', 'p2'].map((id) => track(id, { genres: ['Podcast'], duration: 3600 }));
  const songs = ['m1', 'm2'].map((id) => track(id, { genres: ['Rock'] }));

  function withMemory(start: SpeedMemory = defaultSpeedMemory) {
    let memory = start;
    const speed = {
      memory: () => memory,
      remember: (next: SpeedMemory) => {
        memory = next;
      },
    };
    return { speed, memory: () => memory };
  }

  it('plays talk at the remembered talk speed and music at 1×', () => {
    const mem = withMemory({ talkSpeed: 1.5, musicSpeed: null });
    const { audio, player } = setup({ speed: mem.speed });
    player.playTracks(talk, 0);
    expect(player.snapshot).toMatchObject({ rate: 1.5, contentKind: 'talk' });
    expect(audio.rate).toBe(1.5);
    player.playTracks(songs, 0);
    expect(player.snapshot).toMatchObject({ rate: 1, contentKind: 'music' });
    expect(audio.rate).toBe(1);
  });

  it('a talk speed survives next and previous within talk content', () => {
    const mem = withMemory();
    const { audio, player } = setup({ speed: mem.speed });
    player.playTracks(talk, 0);
    player.setRate(1.25);
    expect(mem.memory().talkSpeed).toBe(1.25);
    player.next();
    expect(player.snapshot.rate).toBe(1.25);
    expect(audio.rate).toBe(1.25);
    player.previous();
    expect(player.snapshot.queue.index).toBe(0);
    expect(player.snapshot.rate).toBe(1.25);
    // The gapless hand-over at the end of an episode keeps it too.
    audio.emit({ type: 'ended' });
    expect(player.snapshot.rate).toBe(1.25);
  });

  it('a music speed lasts for one song unless pinned', () => {
    const mem = withMemory();
    const { audio, player } = setup({ speed: mem.speed });
    player.playTracks(songs, 0);
    player.setRate(1.5);
    expect(audio.rate).toBe(1.5);
    expect(mem.memory()).toEqual(defaultSpeedMemory);
    player.next();
    expect(player.snapshot.rate).toBe(1);
    player.setRate(0.9, true);
    expect(mem.memory().musicSpeed).toBe(0.9);
    player.previous();
    expect(player.snapshot.rate).toBe(0.9);
    player.setRate(1, false);
    expect(mem.memory().musicSpeed).toBeNull();
    player.next();
    expect(player.snapshot.rate).toBe(1);
  });

  it('music between two talk items does not take the talk speed, and talk gets it back', () => {
    const mem = withMemory({ talkSpeed: 1.75, musicSpeed: null });
    const { player } = setup({ speed: mem.speed });
    player.playTracks([talk[0] as Track, songs[0] as Track, talk[1] as Track], 0);
    expect(player.snapshot.rate).toBe(1.75);
    player.next();
    expect(player.snapshot.rate).toBe(1);
    player.next();
    expect(player.snapshot.rate).toBe(1.75);
  });

  it('a restored queue puts the speed on the audio before the first play', () => {
    const mem = withMemory({ talkSpeed: 2, musicSpeed: null });
    const { audio, player } = setup({ speed: mem.speed });
    player.restore(
      {
        ...player.snapshot.queue,
        items: talk,
        order: talk,
        keys: [0, 1],
        orderKeys: [0, 1],
        index: 0,
        nextKey: 2,
      },
      30,
    );
    expect(player.snapshot).toMatchObject({ rate: 2, contentKind: 'talk', status: 'paused' });
    expect(audio.rate).toBe(2);
  });

  it('without a speed memory everything plays at 1×', () => {
    const { audio, player } = setup();
    player.playTracks(talk, 0);
    expect(player.snapshot.rate).toBe(1);
    expect(audio.rate).toBe(1);
  });

  it('reports content time to Jellyfin at 1.5×: 10 s of wall time is 15 s, 150,000,000 ticks', async () => {
    const reports: PlaybackReport[] = [];
    const mem = withMemory({ talkSpeed: 1.5, musicSpeed: null });
    const { audio, player, advance } = setup({ reports, speed: mem.speed });
    player.playTracks(talk, 0);
    // The media element reports its place in the file; at 1.5× it moves 1.5 s per wall second.
    for (let wall = 1; wall <= 10; wall += 1) {
      advance(1000);
      audio.tick(wall * 1.5);
    }
    player.pause();
    await flush();
    const progress = reports.filter((r) => r.state === 'progress');
    expect(progress.map((r) => r.position)).toEqual([15, 15]);
    expect(secondsToTicks(progress[0]?.position ?? 0)).toBe(150_000_000);
    player.next();
    await flush();
    const stopped = reports.find((r) => r.state === 'stopped');
    expect(stopped?.position).toBe(15);
  });
});

describe('Player speed on the same item (F29)', () => {
  const songs = ['m1', 'm2'].map((id) => track(id, { genres: ['Rock'] }));
  const talk = ['p1'].map((id) => track(id, { genres: ['Podcast'] }));

  it('an unpinned music speed lasts through repeat one and a retry after an error', async () => {
    let memory = { talkSpeed: 1, musicSpeed: null } as SpeedMemory;
    const speed = { memory: () => memory, remember: (m: SpeedMemory) => (memory = m) };
    const { audio, player } = setup({ speed });
    player.playTracks(songs, 0);
    player.setRepeat('one');
    player.setRate(1.5);
    audio.emit({ type: 'ended' });
    expect(player.snapshot).toMatchObject({ rate: 1.5, queue: { index: 0 } });
    audio.emit({ type: 'error', message: 'refused' });
    await player.play();
    expect(player.snapshot.rate).toBe(1.5);
    expect(audio.rate).toBe(1.5);
    // A new list is a new item, even when its first key has the same number.
    player.playTracks(talk, 0);
    expect(player.snapshot).toMatchObject({ rate: 1, contentKind: 'talk' });
  });

  it('a start that fails signed out still names the new item and its speed', () => {
    let signedIn = true;
    const audio = new FakeAudio();
    const player = new Player({
      audio,
      adapter: { streamUrl: () => 'http://h/a', reportPlayback: () => Promise.resolve() } as never,
      session: () => (signedIn ? session : null),
      reporter: null,
      speed: { memory: () => ({ talkSpeed: 1.75, musicSpeed: null }), remember: () => undefined },
    });
    player.playTracks(talk, 0);
    expect(player.snapshot.rate).toBe(1.75);
    signedIn = false;
    player.playTracks(songs, 0);
    expect(player.snapshot).toMatchObject({ status: 'error', contentKind: 'music', rate: 1 });
  });
});
