import { Player, createStore, defaultPlaybackSettings } from '@renaissance/core';
import type { RemoteChange } from '@renaissance/core/remote-audio';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeAudio, fakeAdapter, session, tracks } from '../../test/fakes';
import { i18n } from '../i18n';
import { toast, toastStore } from '../toast';
import { createCastControl } from './control';
import { loadCastSdk, resetCastSdkForTests } from './sdk';
import type { CastSdk } from './sdk';
import { resetCastForTests, startCasting, stopCasting } from './session';
import type { CastHost } from './session';
import type { CastState } from './state';
import { castSupport, castSupported } from './support';

const castStore = createStore<CastState>({ status: 'off', device: null });
let castHost: CastHost;

/** A stand-in for Google's Cast sender: one TV, every call recorded. */
function fakeSdk(options: { device?: string; refuseLoad?: boolean; holdLoads?: boolean } = {}) {
  const log: string[] = [];
  /** With `holdLoads`, each load waits here for the receiver's answer (an error code or none). */
  const held: ((failure?: string) => void)[] = [];
  const loads: { media: Record<string, unknown>; autoplay?: boolean; currentTime?: number }[] = [];
  const changeHandlers = new Set<(e: { field: string; value: unknown }) => void>();
  let sessionHandler: ((e: { sessionState: string }) => void) | null = null;
  let idleReason: string | null = null;
  let mediaGone = false;
  const castSession = {
    loadMedia: (request: (typeof loads)[number]) => {
      loads.push(request);
      if (options.holdLoads) {
        return new Promise<string | undefined>((resolve) => held.push(resolve));
      }
      return Promise.resolve(options.refuseLoad ? 'LOAD_FAILED' : undefined);
    },
    getMediaSession: () => (mediaGone ? null : { idleReason }),
    getCastDevice: () => ({ friendlyName: options.device ?? 'Living Room TV' }),
  };
  let current: typeof castSession | null = null;
  const remote = {
    currentTime: 0,
    duration: 0,
    isPaused: false,
    playerState: null,
    volumeLevel: 1,
  };
  const fire = (sessionState: string) => sessionHandler?.({ sessionState });
  const context = {
    setOptions: vi.fn(),
    requestSession: vi.fn(() => {
      current = castSession;
      fire('SESSION_STARTED');
      return Promise.resolve();
    }),
    getCurrentSession: () => current,
    endCurrentSession: vi.fn((_stop: boolean) => {
      current = null;
      fire('SESSION_ENDED');
    }),
    addEventListener: (_type: string, handler: (e: { sessionState: string }) => void) => {
      sessionHandler = handler;
    },
  };
  class RemotePlayer {
    constructor() {
      return remote;
    }
  }
  class RemotePlayerController {
    playOrPause() {
      log.push(remote.isPaused ? 'play' : 'pause');
      remote.isPaused = !remote.isPaused;
    }
    seek() {
      log.push(`seek ${remote.currentTime}`);
    }
    setVolumeLevel() {
      log.push(`volume ${remote.volumeLevel}`);
    }
    addEventListener(_t: string, h: (e: { field: string; value: unknown }) => void) {
      changeHandlers.add(h);
    }
    removeEventListener(_t: string, h: (e: { field: string; value: unknown }) => void) {
      changeHandlers.delete(h);
    }
  }
  class MediaInfo {
    metadata?: unknown;
    constructor(
      public contentId: string,
      public contentType: string,
    ) {}
  }
  class LoadRequest {
    autoplay?: boolean;
    currentTime?: number;
    constructor(public media: MediaInfo) {}
  }
  class Image {
    constructor(public url: string) {}
  }
  const sdk = {
    framework: {
      CastContext: { getInstance: () => context },
      RemotePlayer,
      RemotePlayerController,
      CastContextEventType: { SESSION_STATE_CHANGED: 'sessionstatechanged' },
      SessionState: {
        SESSION_STARTED: 'SESSION_STARTED',
        SESSION_RESUMED: 'SESSION_RESUMED',
        SESSION_ENDED: 'SESSION_ENDED',
      },
      RemotePlayerEventType: { ANY_CHANGE: 'anyChanged' },
    },
    chromeCast: {
      AutoJoinPolicy: { ORIGIN_SCOPED: 'origin_scoped' },
      Image,
      media: {
        DEFAULT_MEDIA_RECEIVER_APP_ID: 'CC1AD845',
        StreamType: { BUFFERED: 'BUFFERED' },
        MediaInfo,
        MusicTrackMediaMetadata: class {},
        LoadRequest,
      },
    },
  } as unknown as CastSdk;
  return {
    sdk,
    context,
    log,
    loads,
    held,
    remote,
    fire,
    /** The session drops its media, as the sender does once a song is over. */
    dropMedia() {
      mediaGone = true;
    },
    change(field: string, value: unknown, reason: string | null = null) {
      idleReason = reason;
      for (const h of changeHandlers) h({ field, value });
    },
    get listening() {
      return changeHandlers.size;
    },
  };
}

type Fake = ReturnType<typeof fakeSdk>;

/** Puts a fake SDK where Google's script would, and answers the script's load. */
function installSdk(fake: Fake): void {
  const win = window as unknown as {
    cast?: unknown;
    chrome?: unknown;
    __onGCastApiAvailable?: (ok: boolean) => void;
  };
  win.cast = { framework: fake.sdk.framework };
  win.chrome = { cast: fake.sdk.chromeCast };
  vi.spyOn(document.head, 'append').mockImplementation(() => {
    queueMicrotask(() => win.__onGCastApiAvailable?.(true));
  });
}

/** The page as the cast code sees it: core's player over a fake device output. */
function newPlayer() {
  const audio = new FakeAudio();
  const player = new Player({
    audio,
    adapter: fakeAdapter().adapter,
    session: () => session,
    reporter: null,
  });
  castHost = {
    player,
    state: castStore,
    artworkUrl: (track) => `/art/${track.id}.jpg`,
    settings: () => defaultPlaybackSettings,
    t: (key, options = {}) => i18n.t(key, options),
    toast,
    debug: () => undefined,
  };
  return { audio, player };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetCastForTests();
  castStore.set({ status: 'off', device: null });
  resetCastSdkForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  const win = window as unknown as Record<string, unknown>;
  delete win.cast;
  delete win.chrome;
  delete win.__onGCastApiAvailable;
});

describe('castSupport', () => {
  const chrome = { chrome: {}, isSecureContext: true };
  it('is yes in Chrome and Edge on a secure page, and says why not elsewhere', () => {
    const desktop =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
    expect(castSupport(desktop, chrome)).toBe('yes');
    expect(castSupport(`${desktop} Edg/140.0`, chrome)).toBe('yes');
    expect(castSupport(desktop, { chrome: {}, isSecureContext: false })).toBe('insecure');
    expect(castSupport(desktop, { isSecureContext: true })).toBe('browser');
    expect(castSupport('Mozilla/5.0 (iPhone) CriOS/140.0 Mobile', chrome)).toBe('browser');
    expect(castSupport('Mozilla/5.0 Firefox/140.0', chrome)).toBe('browser');
    expect(castSupport('Mozilla/5.0 Safari/605.1', chrome)).toBe('browser');
    expect(castSupported()).toBe(false); // jsdom
  });
});

describe('loadCastSdk', () => {
  it('adds Google’s script once and resolves with the framework', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    const first = loadCastSdk();
    expect(loadCastSdk()).toBe(first);
    const sdk = await first;
    expect(sdk.framework).toBe(fake.sdk.framework);
    expect(document.head.append).toHaveBeenCalledOnce();
    const script = vi.mocked(document.head.append).mock.calls[0]?.[0] as HTMLScriptElement;
    expect(script.src).toContain('gstatic.com/cv/js/sender/v1/cast_sender.js');
  });

  it('rejects when casting is unavailable or the script fails, and may be tried again', async () => {
    const win = window as unknown as { __onGCastApiAvailable?: (ok: boolean) => void };
    vi.spyOn(document.head, 'append').mockImplementation(() => {
      queueMicrotask(() => win.__onGCastApiAvailable?.(false));
    });
    await expect(loadCastSdk()).rejects.toThrow('cast-unavailable');
    vi.mocked(document.head.append).mockImplementation((node) => {
      queueMicrotask(() => (node as HTMLScriptElement).onerror?.(new Event('error')));
    });
    await expect(loadCastSdk()).rejects.toThrow('cast-sdk-load');
  });
});

describe('createCastControl', () => {
  it('loads songs with absolute urls and metadata, and drives the remote player', async () => {
    const fake = fakeSdk();
    const castSession = fake.context;
    castSession.requestSession();
    const control = createCastControl(fake.sdk, fake.context, 'https://app.example/now-playing');
    const changes: RemoteChange[] = [];
    control.on((c) => changes.push(c));
    await control.load({
      url: '/flac/1?ApiKey=t',
      contentType: 'audio/flac',
      position: 12,
      duration: 200,
      autoplay: true,
      metadata: { title: 'One', artist: 'A', album: 'LP', images: ['/art/1.jpg'] },
    });
    const sent = fake.loads[0] as unknown as {
      autoplay: boolean;
      currentTime: number;
      media: {
        contentId: string;
        contentType: string;
        streamType: string;
        duration: number;
        metadata: { title: string; artist: string; albumName: string; images: { url: string }[] };
      };
    };
    expect(sent.media.contentId).toBe('https://app.example/flac/1?ApiKey=t');
    expect(sent.media.contentType).toBe('audio/flac');
    expect(sent.media.streamType).toBe('BUFFERED');
    expect(sent.media.metadata).toMatchObject({ title: 'One', artist: 'A', albumName: 'LP' });
    expect(sent.media.metadata.images[0]?.url).toBe('https://app.example/art/1.jpg');
    expect(sent).toMatchObject({ autoplay: true, currentTime: 12 });

    control.pause();
    control.pause(); // already paused: no toggle
    control.play();
    control.play();
    control.seek(30);
    control.setVolume(0.3);
    expect(fake.log).toEqual(['pause', 'play', 'seek 30', 'volume 0.3']);

    fake.change('currentTime', 5);
    fake.change('duration', 200);
    fake.change('playerState', 'BUFFERING');
    fake.change('playerState', 'IDLE', 'FINISHED');
    fake.change('playerState', 'IDLE', 'SOMETHING');
    fake.change('playerState', 'WEIRD');
    fake.change('isMuted', true);
    expect(changes).toEqual([
      { type: 'time', position: 5 },
      { type: 'duration', duration: 200 },
      { type: 'state', state: 'buffering', idleReason: null },
      { type: 'state', state: 'idle', idleReason: 'finished' },
      { type: 'state', state: 'idle', idleReason: null },
    ]);
    control.dispose();
    expect(fake.listening).toBe(0);
  });

  it('reads the idle reason from the song’s media session after the session drops it, and reports the volume', () => {
    const fake = fakeSdk();
    fake.context.requestSession();
    const control = createCastControl(fake.sdk, fake.context);
    const changes: RemoteChange[] = [];
    const volumes: number[] = [];
    control.on((c) => changes.push(c));
    const stop = control.onVolume((v) => volumes.push(v));
    fake.change('playerState', 'PLAYING', 'FINISHED');
    fake.dropMedia();
    fake.change('playerState', 'IDLE');
    expect(changes.at(-1)).toEqual({ type: 'state', state: 'idle', idleReason: 'finished' });
    fake.change('volumeLevel', 0.7);
    stop();
    fake.change('volumeLevel', 0.2);
    expect(volumes).toEqual([0.7]);
    control.onVolume((v) => volumes.push(v));
    control.dispose();
    fake.change('volumeLevel', 0.1);
    expect(volumes).toEqual([0.7]);
  });

  it('a load with no session, or one the receiver refuses, rejects', async () => {
    const fake = fakeSdk({ refuseLoad: true });
    const control = createCastControl(fake.sdk, fake.context);
    const request = {
      url: 'http://h/a',
      contentType: 'audio/mpeg',
      position: 0,
      duration: null,
      autoplay: true,
      metadata: null,
    };
    await expect(control.load(request)).rejects.toThrow('cast-no-session');
    fake.context.requestSession();
    await expect(control.load(request)).rejects.toThrow('LOAD_FAILED');
  });
});

describe('casting session', () => {
  it('moves a playing song to the TV, keeps the queue going there, and hands back on stop', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    const { audio, player } = newPlayer();
    player.setVolume(0.6);
    player.playTracks(tracks.slice(0, 3), 0);
    await flush();
    audio.emit({ type: 'time', position: 40, duration: 120 });
    audio.log = [];

    await startCasting(castHost);
    await flush();
    expect(fake.context.setOptions).toHaveBeenCalledWith({
      receiverApplicationId: 'CC1AD845',
      autoJoinPolicy: 'origin_scoped',
    });
    expect(castStore.get()).toEqual({ status: 'on', device: 'Living Room TV' });
    expect(toastStore.get()?.message).toBe('Playing on Living Room TV');
    expect(audio.log).toEqual(['pause', 'preload none']);
    expect(fake.loads).toHaveLength(1);
    expect(fake.loads[0]).toMatchObject({ autoplay: true, currentTime: 40 });
    expect(player.snapshot.status).toBe('playing');

    // The app's controls drive the TV.
    player.pause();
    player.seek(50);
    player.setVolume(0.2);
    expect(fake.log).toEqual(['pause', 'seek 50', 'volume 0.2']);
    // The TV's own remote changes the volume: the slider follows, and its echo sends nothing.
    fake.change('volumeLevel', 0.45);
    expect(player.snapshot.volume).toBe(0.45);
    expect(fake.log.at(-1)).toBe('volume 0.45');
    fake.change('volumeLevel', 0.45);
    expect(fake.log.filter((l) => l === 'volume 0.45')).toHaveLength(1);
    void player.play();
    fake.change('playerState', 'PLAYING');
    // The song ends on the TV: the next one goes there.
    fake.change('playerState', 'IDLE', 'FINISHED');
    await flush();
    expect(fake.loads).toHaveLength(2);
    expect(player.snapshot.queue.index).toBe(1);
    player.next();
    await flush();
    expect(fake.loads).toHaveLength(3);
    fake.change('currentTime', 33);

    audio.log = [];
    stopCasting();
    expect(fake.context.endCurrentSession).toHaveBeenCalledWith(true);
    expect(castStore.get()).toEqual({ status: 'off', device: null });
    expect(toastStore.get()?.message).toBe('Playing on this device again');
    expect(audio.log[0]).toMatch(/^load \/Audio\/.+\/universal@33$/);
    expect(player.snapshot.volume).toBe(0.6);
    expect(fake.listening).toBe(0);
  });

  it('a session that ends on its own leaves the song paused here', async () => {
    const fake = fakeSdk({ device: '' });
    installSdk(fake);
    const { audio, player } = newPlayer();
    player.playTracks(tracks.slice(0, 2), 0);
    await startCasting(castHost);
    await flush();
    expect(castStore.get().device).toBe('the TV');
    audio.log = [];
    fake.context.endCurrentSession(false);
    expect(player.snapshot.status).toBe('paused');
    expect(audio.log).toEqual([]);
    expect(toastStore.get()?.message).toBe('Casting stopped; the song is paused here');
    expect(castStore.get().status).toBe('off');
  });

  it('Next twice before the TV has the first song does not mark either as failed', async () => {
    const fake = fakeSdk({ holdLoads: true });
    installSdk(fake);
    const { player } = newPlayer();
    player.playTracks(tracks.slice(0, 3), 0);
    await startCasting(castHost);
    fake.held.shift()?.();
    await flush();
    player.next();
    player.next();
    await flush();
    expect(fake.loads).toHaveLength(3);
    // The receiver drops the first Next's song for the second's.
    fake.held.shift()?.('LOAD_CANCELLED');
    await flush();
    expect(player.snapshot.status).not.toBe('error');
    fake.held.shift()?.();
    await flush();
    expect(player.snapshot).toMatchObject({ status: 'playing', error: null });
    expect(player.snapshot.queue.index).toBe(2);
  });

  it('joining a TV already playing after a reload leaves the paused song here alone', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    const { player } = newPlayer();
    // The page came back with its queue paused; the TV still plays what an earlier visit sent.
    player.playTracks(tracks.slice(0, 2), 0);
    await flush();
    player.pause();
    player.seek(30);
    fake.context.requestSession.mockImplementationOnce(() => {
      (fake.context as { getCurrentSession: () => unknown }).getCurrentSession = () => ({
        loadMedia: (request: (typeof fake.loads)[number]) => {
          fake.loads.push(request);
          return Promise.resolve();
        },
        getMediaSession: () => ({ idleReason: 'FINISHED' }),
        getCastDevice: () => ({ friendlyName: 'Den' }),
      });
      fake.fire('SESSION_RESUMED');
      return Promise.resolve();
    });
    await startCasting(castHost);
    expect(castStore.get()).toEqual({ status: 'on', device: 'Den' });
    fake.change('playerState', 'PLAYING');
    fake.change('currentTime', 99);
    fake.change('playerState', 'IDLE', 'FINISHED');
    await flush();
    expect(player.snapshot).toMatchObject({ status: 'paused', position: 30 });
    expect(player.snapshot.queue.index).toBe(0);
    expect(fake.loads).toEqual([]);
    // Play sends this page's song to the TV from where it was.
    await player.play();
    expect(fake.loads).toHaveLength(1);
    expect(fake.loads[0]).toMatchObject({ currentTime: 30 });
  });

  it('closing the picker says nothing; a failure says so; a second press while busy waits', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    newPlayer();
    toastStore.set(null);
    fake.context.requestSession.mockImplementationOnce(() => Promise.reject('cancel'));
    await startCasting(castHost);
    expect(toastStore.get()).toBeNull();
    expect(castStore.get().status).toBe('off');

    fake.context.requestSession.mockImplementationOnce(() =>
      Promise.reject('receiver_unavailable'),
    );
    const pending = startCasting(castHost);
    expect(castStore.get().status).toBe('connecting');
    await startCasting(castHost); // ignored
    await pending;
    expect(toastStore.get()).toMatchObject({
      message: 'Could not cast to that TV',
      tone: 'danger',
    });
    expect(castStore.get().status).toBe('off');
  });

  it('connects when the picker resolves before the session event', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    newPlayer();
    fake.context.requestSession.mockImplementationOnce(() => {
      // A session already there: the SDK resumes it without a fresh event here.
      (fake.context as { getCurrentSession: () => unknown }).getCurrentSession = () => ({
        loadMedia: () => Promise.resolve(),
        getMediaSession: () => null,
        getCastDevice: () => ({ friendlyName: 'Den' }),
      });
      return Promise.resolve();
    });
    await startCasting(castHost);
    expect(castStore.get()).toEqual({ status: 'on', device: 'Den' });
    fake.fire('SESSION_RESUMED'); // already connected: nothing doubles
    expect(castStore.get().device).toBe('Den');
  });
});

describe('stopCasting before any cast', () => {
  it('does nothing', () => {
    toastStore.set(null);
    expect(() => stopCasting()).not.toThrow();
    expect(toastStore.get()).toBeNull();
  });
});
