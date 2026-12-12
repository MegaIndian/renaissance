import { Player, createStore, defaultPlaybackSettings, replace } from '@renaissance/core';
import type { RemoteChange } from '@renaissance/core/remote-audio';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeAudio, fakeAdapter, session, tracks } from '../../test/fakes';
import { i18n } from '../i18n';
import { toast, toastStore } from '../toast';
import { createCastControl, isLoopback } from './control';
import { loadCastSdk, resetCastSdkForTests } from './sdk';
import type { CastSdk } from './sdk';
import { endCasting, rejoinCasting, resetCastForTests, startCasting, stopCasting } from './session';
import type { CastHost } from './session';
import type { CastState } from './state';
import { castSupport, castSupported } from './support';

const castStore = createStore<CastState>({ status: 'off', device: null });
let castHost: CastHost;
/** What the page kept for the next reload: true while casting. */
let remembered: boolean[] = [];

/** A stand-in for Google's Cast sender: one TV, every call recorded. */
function fakeSdk(
  options: {
    device?: string;
    refuseLoad?: boolean;
    holdLoads?: boolean;
    /** The receiver reports a volume change before `setVolumeLevel` returns, as a stub SDK may. */
    echoVolume?: boolean;
    /** The TV's volume as the session first reports it; null until the receiver says it. */
    tvVolume?: number | null;
  } = {},
) {
  const log: string[] = [];
  /** With `holdLoads`, each load waits here for the receiver's answer (an error code or none). */
  const held: ((failure?: string) => void)[] = [];
  const loads: { media: Record<string, unknown>; autoplay?: boolean; currentTime?: number }[] = [];
  const changeHandlers = new Set<(e: { field: string; value: unknown }) => void>();
  let sessionHandler: ((e: { sessionState: string }) => void) | null = null;
  let idleReason: string | null = null;
  let mediaGone = false;
  /** What the receiver plays, as its media session says (a song an earlier visit sent). */
  let playing: { trackId: string; state: string; time: number } | null = null;
  const castSession = {
    loadMedia: (request: (typeof loads)[number]) => {
      loads.push(request);
      if (options.holdLoads) {
        return new Promise<string | undefined>((resolve) => held.push(resolve));
      }
      return Promise.resolve(options.refuseLoad ? 'LOAD_FAILED' : undefined);
    },
    getMediaSession: () =>
      mediaGone
        ? null
        : {
            idleReason,
            playerState: playing?.state ?? null,
            media: playing ? { customData: { trackId: playing.trackId } } : null,
            getEstimatedTime: () => playing?.time ?? 0,
          },
    getCastDevice: () => ({ friendlyName: options.device ?? 'Living Room TV' }),
    getVolume: () => (options.tvVolume === undefined ? 1 : options.tvVolume),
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
      if (options.echoVolume) {
        for (const h of [...changeHandlers]) h({ field: 'volumeLevel', value: remote.volumeLevel });
      }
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
    /** The receiver already plays this song (sent by an earlier visit of the page). */
    plays(trackId: string, state: string, time: number) {
      playing = { trackId, state, time };
    },
    /** A session to this site is already up, as the SDK's auto-join finds it after a reload. */
    joinExisting() {
      current = castSession;
    },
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
  const { adapter } = fakeAdapter();
  const player = new Player({
    audio,
    adapter,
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
    serverUrl: () => 'http://demo.local',
    remember: (casting) => remembered.push(casting),
  };
  return { audio, player, adapter };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetCastForTests();
  remembered = [];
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
      url: 'http://jellyfin.lan:8096/Audio/1/stream?ApiKey=t',
      contentType: 'audio/flac',
      position: 12,
      duration: 200,
      autoplay: true,
      metadata: { title: 'One', artist: 'A', album: 'LP', images: ['/art/1.jpg'] },
      trackId: '1',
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
        customData: unknown;
      };
    };
    expect(sent.media.contentId).toBe('http://jellyfin.lan:8096/Audio/1/stream?ApiKey=t');
    expect(sent.media.customData).toEqual({ trackId: '1' });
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

  it('refuses a stream the TV cannot fetch: a path on this page or a localhost address', async () => {
    const fake = fakeSdk();
    fake.context.requestSession();
    const control = createCastControl(fake.sdk, fake.context, 'https://music.example.ts.net/');
    const request = {
      contentType: 'audio/flac',
      position: 0,
      duration: null,
      autoplay: true,
      metadata: null,
      trackId: '1',
    };
    for (const url of [
      '/flac/1?ApiKey=t',
      'http://localhost:8096/Audio/1/stream',
      'http://127.0.0.1:8096/Audio/1/stream',
      'http://[::1]:8096/Audio/1/stream',
      'http://[::ffff:127.0.0.1]:8096/Audio/1/stream',
      'ftp://jellyfin.lan/Audio/1/stream',
    ]) {
      await expect(control.load({ ...request, url })).rejects.toThrow('cast-unreachable');
    }
    expect(fake.loads).toEqual([]);
  });

  it('volumes reported back late during a slider drag are echoes too, for a moment', () => {
    const fake = fakeSdk();
    fake.context.requestSession();
    let clock = 0;
    const control = createCastControl(fake.sdk, fake.context, 'http://localhost/', () => clock);
    const volumes: number[] = [];
    control.onVolume((v) => volumes.push(v));
    for (const level of [0.51, 0.55, 0.6]) control.setVolume(level);
    fake.change('volumeLevel', 0.51);
    fake.change('volumeLevel', 0.55);
    fake.change('volumeLevel', 0.6);
    expect(volumes).toEqual([]);
    clock = 3_000;
    fake.change('volumeLevel', 0.51); // long after: the TV's own remote
    expect(volumes).toEqual([0.51]);
  });

  it('knows the addresses a TV reads as itself', () => {
    for (const url of [
      'http://localhost:8096',
      'http://media.localhost',
      'http://127.0.0.1',
      'http://127.8.0.1',
      'http://[::1]',
      'http://[::]',
      'http://0.0.0.0',
      'http://[::ffff:127.0.0.1]:8096',
    ]) {
      expect(isLoopback(url), url).toBe(true);
    }
    for (const url of ['http://192.168.1.5:8096', 'https://jellyfin.example', 'not a url']) {
      expect(isLoopback(url), url).toBe(false);
    }
  });

  it('a volume the receiver reports back at once is not taken as a change from the TV', () => {
    const fake = fakeSdk({ echoVolume: true });
    fake.context.requestSession();
    const control = createCastControl(fake.sdk, fake.context);
    const volumes: number[] = [];
    control.onVolume((v) => volumes.push(v));
    control.setVolume(0.3);
    fake.change('volumeLevel', 0.3); // the same report again, later
    expect(volumes).toEqual([]);
    fake.change('volumeLevel', 0.8); // the TV's own remote
    expect(volumes).toEqual([0.8]);
  });

  it('sends no volume until the TV has said its own, then only changes to it', () => {
    const fake = fakeSdk({ tvVolume: null });
    fake.context.requestSession();
    const control = createCastControl(fake.sdk, fake.context);
    const volumes: number[] = [];
    control.onVolume((v) => volumes.push(v));
    expect(control.volume()).toBeNull();
    control.setVolume(0.99); // the laptop's level, before the TV has said its own
    expect(fake.log).toEqual([]);
    fake.change('volumeLevel', 0.6);
    expect(control.volume()).toBe(0.6);
    expect(volumes).toEqual([0.6]);
    control.setVolume(0.6); // already there
    control.setVolume(0.65);
    expect(fake.log).toEqual(['volume 0.65']);
    expect(control.volume()).toBe(0.65);
  });

  it('takes the TV’s volume from the session when it already knows it', () => {
    const fake = fakeSdk({ tvVolume: 0.4 });
    fake.context.requestSession();
    expect(createCastControl(fake.sdk, fake.context).volume()).toBe(0.4);
  });

  it('says which of this app’s songs the receiver plays and where, or null', () => {
    const fake = fakeSdk();
    fake.context.requestSession();
    const control = createCastControl(fake.sdk, fake.context);
    expect(control.current?.()).toBeNull();
    fake.plays('t2', 'PLAYING', 77);
    expect(control.current?.()).toEqual({ trackId: 't2', position: 77, playing: true });
    fake.plays('t2', 'PAUSED', 80);
    expect(control.current?.()).toEqual({ trackId: 't2', position: 80, playing: false });
    fake.plays('t2', 'IDLE', 0);
    expect(control.current?.()).toBeNull();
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
      trackId: null,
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
    // The TV's own remote changes the volume: the slider follows, and nothing is sent back.
    fake.change('volumeLevel', 0.45);
    expect(player.snapshot.volume).toBe(0.45);
    fake.change('volumeLevel', 0.45);
    expect(fake.log.filter((l) => l.startsWith('volume'))).toEqual(['volume 0.2']);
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

describe('casting after a reload', () => {
  /** The page as a reload leaves it: the queue back, paused at the spot it last saved. */
  function reloaded() {
    const page = newPlayer();
    page.player.restore(replace(page.player.snapshot.queue, tracks.slice(0, 3), 0), 12);
    page.audio.log = [];
    return page;
  }

  it('rejoins the TV by itself and follows the song and spot it plays, playing nothing here', async () => {
    const fake = fakeSdk({ device: 'Den' });
    installSdk(fake);
    const { audio, player } = reloaded();
    fake.joinExisting();
    fake.plays('t2', 'PLAYING', 77);
    await rejoinCasting(castHost);
    expect(castStore.get()).toEqual({ status: 'on', device: 'Den' });
    expect(toastStore.get()?.message).toBe('Still casting to Den');
    expect(player.snapshot).toMatchObject({ status: 'playing', position: 77 });
    expect(player.snapshot.queue.index).toBe(1);
    expect(fake.loads).toEqual([]);
    expect(audio.log.filter((l) => l.startsWith('play') || l.startsWith('load'))).toEqual([]);
    expect(remembered.at(-1)).toBe(true);
    // The app's controls drive the TV's song, and its end moves the queue on there.
    player.pause();
    expect(fake.log).toEqual(['pause']);
    fake.change('currentTime', 90);
    expect(player.snapshot.position).toBe(90);
    fake.change('playerState', 'IDLE', 'FINISHED');
    await flush();
    expect(fake.loads).toHaveLength(1);
    expect(player.snapshot.queue.index).toBe(2);
    stopCasting();
    expect(remembered.at(-1)).toBe(false);
  });

  it('follows the TV once it says what it plays, when the session comes back before its song', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    const { player } = reloaded();
    fake.joinExisting();
    await rejoinCasting(castHost);
    expect(player.snapshot).toMatchObject({ status: 'paused', position: 12 });
    fake.plays('t3', 'PAUSED', 41);
    fake.remote.isPaused = true;
    fake.change('playerState', 'PAUSED');
    expect(player.snapshot).toMatchObject({ status: 'paused', position: 41 });
    expect(player.snapshot.queue.index).toBe(2);
    expect(fake.loads).toEqual([]);
    // Play resumes the TV's song where it is, without sending it again.
    await player.play();
    expect(fake.log).toEqual(['play']);
    expect(fake.loads).toEqual([]);
  });

  it('a TV playing a song this queue does not hold leaves the queue as it is', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    const { player } = reloaded();
    fake.joinExisting();
    fake.plays('elsewhere', 'PLAYING', 5);
    await rejoinCasting(castHost);
    expect(player.snapshot).toMatchObject({ status: 'paused', position: 12 });
    expect(player.snapshot.queue.index).toBe(0);
  });

  it('no session comes back (the TV was turned off): casting is forgotten and nothing plays', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeSdk();
      installSdk(fake);
      const { audio, player } = reloaded();
      const pending = rejoinCasting(castHost);
      // The button stays free while the page waits for the TV.
      expect(castStore.get().status).toBe('off');
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;
      expect(castStore.get().status).toBe('off');
      expect(remembered).toEqual([false]);
      expect(player.snapshot.status).toBe('paused');
      expect(audio.log).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps listening when the TV’s first song is not in the queue, and follows the next one that is', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    const { player } = reloaded();
    fake.joinExisting();
    fake.plays('elsewhere', 'PLAYING', 5);
    await rejoinCasting(castHost);
    expect(player.snapshot.queue.index).toBe(0);
    fake.plays('t3', 'PLAYING', 2);
    fake.change('playerState', 'PLAYING');
    expect(player.snapshot).toMatchObject({ status: 'playing', position: 2 });
    expect(player.snapshot.queue.index).toBe(2);
  });

  it('a song already playing here when the TV is found wins: no rejoin', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    const { player } = newPlayer();
    player.playTracks(tracks.slice(0, 2), 0);
    await flush();
    fake.joinExisting();
    fake.plays('t2', 'PLAYING', 50);
    await rejoinCasting(castHost);
    expect(castStore.get().status).toBe('off');
    expect(player.onDevice).toBe(true);
    expect(player.snapshot).toMatchObject({ status: 'playing' });
    expect(player.snapshot.queue.index).toBe(0);
    expect(remembered).toEqual([false]);
  });

  it('a session the SDK joins after the rejoin gave up is left alone', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeSdk();
      installSdk(fake);
      const { player } = reloaded();
      const pending = rejoinCasting(castHost);
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;
      void player.play();
      fake.joinExisting();
      fake.fire('SESSION_RESUMED');
      expect(castStore.get().status).toBe('off');
      expect(player.onDevice).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pressing Cast while this site’s session is already on a TV sends the song here to it', async () => {
    const fake = fakeSdk({ device: 'Den' });
    installSdk(fake);
    const { player } = newPlayer();
    player.playTracks(tracks.slice(0, 2), 0);
    await flush();
    fake.joinExisting();
    fake.plays('other', 'PLAYING', 9);
    await startCasting(castHost);
    await flush();
    expect(fake.context.requestSession).not.toHaveBeenCalled();
    expect(castStore.get()).toEqual({ status: 'on', device: 'Den' });
    expect(fake.loads).toHaveLength(1);
    expect(player.snapshot.queue.index).toBe(0);
  });

  it('pressing Cast during a rejoin picks a TV instead, and the rejoin stops waiting', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    const { player } = reloaded();
    const pending = rejoinCasting(castHost);
    await startCasting(castHost);
    await pending;
    expect(fake.context.requestSession).toHaveBeenCalledOnce();
    expect(castStore.get().status).toBe('on');
    expect(remembered.at(-1)).toBe(true);
    await player.play();
    expect(fake.loads).toHaveLength(1);
  });

  it('signing out ends casting: the TV stops, nothing plays here, no rejoin next time', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    const { audio, player } = newPlayer();
    player.playTracks(tracks.slice(0, 2), 0);
    await startCasting(castHost);
    await flush();
    audio.log = [];
    endCasting();
    expect(fake.context.endCurrentSession).toHaveBeenCalledWith(true);
    expect(castStore.get().status).toBe('off');
    expect(remembered.at(-1)).toBe(false);
    expect(player.onDevice).toBe(true);
    expect(audio.log.filter((l) => l === 'play' || l.startsWith('load'))).toEqual([]);
  });

  it('a volume the TV reports back while it is set does not loop', async () => {
    const fake = fakeSdk({ echoVolume: true });
    installSdk(fake);
    const { player } = newPlayer();
    player.playTracks(tracks.slice(0, 2), 0);
    await startCasting(castHost);
    await flush();
    player.setVolume(0.33);
    expect(player.snapshot.volume).toBe(0.33);
    expect(fake.log.filter((l) => l.startsWith('volume'))).toEqual(['volume 0.33']);
    fake.change('volumeLevel', 0.7); // the TV's own remote
    expect(player.snapshot.volume).toBe(0.7);
  });

  it('the slider shows the TV’s volume from the start, so the first nudge moves it from there', async () => {
    const fake = fakeSdk({ tvVolume: 0.6 });
    installSdk(fake);
    const { player } = newPlayer();
    player.setVolume(0.99);
    player.playTracks(tracks.slice(0, 2), 0);
    await startCasting(castHost);
    await flush();
    expect(player.snapshot.volume).toBe(0.6);
    expect(fake.log.filter((l) => l.startsWith('volume'))).toEqual([]);
    player.setVolume(0.62);
    expect(fake.log.filter((l) => l.startsWith('volume'))).toEqual(['volume 0.62']);
    stopCasting();
    expect(player.snapshot.volume).toBe(0.99);
  });

  it('a TV that reports its volume late: nothing is sent until it does, then the slider takes it', async () => {
    const fake = fakeSdk({ tvVolume: null });
    installSdk(fake);
    const { player } = newPlayer();
    player.setVolume(0.99);
    player.playTracks(tracks.slice(0, 2), 0);
    await startCasting(castHost);
    await flush();
    player.setVolume(0.95);
    expect(fake.log.filter((l) => l.startsWith('volume'))).toEqual([]);
    fake.change('volumeLevel', 0.6);
    expect(player.snapshot.volume).toBe(0.6);
    player.setVolume(0.62);
    expect(fake.log.filter((l) => l.startsWith('volume'))).toEqual(['volume 0.62']);
  });

  it('casting a paused song says it waits paused on the TV', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    const { player } = newPlayer();
    player.restore(replace(player.snapshot.queue, tracks.slice(0, 2), 0), 12);
    await startCasting(castHost);
    await flush();
    expect(player.snapshot.status).toBe('paused');
    expect(toastStore.get()?.message).toBe('Paused on Living Room TV');
    expect(fake.loads).toEqual([]);
  });

  it('casting with nothing queued says the TV is ready', async () => {
    installSdk(fakeSdk());
    newPlayer();
    await startCasting(castHost);
    await flush();
    expect(toastStore.get()?.message).toBe('Ready on Living Room TV');
  });

  it('a server signed in to as localhost cannot be cast from, and says why', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    newPlayer();
    castHost.serverUrl = () => 'http://localhost:8096';
    await startCasting(castHost);
    expect(toastStore.get()).toMatchObject({
      message:
        "The TV can't reach a server at localhost. Sign in with the server's network address to cast.",
      tone: 'danger',
    });
    expect(document.head.append).not.toHaveBeenCalled();
    expect(castStore.get().status).toBe('off');
  });

  it('casting sends the server’s own stream address, never the page’s FLAC helper', async () => {
    const fake = fakeSdk();
    installSdk(fake);
    const { player, adapter } = newPlayer();
    const streamUrl = vi.spyOn(adapter, 'streamUrl');
    player.playTracks(tracks.slice(0, 2), 0);
    await startCasting(castHost);
    await flush();
    expect(streamUrl.mock.calls.at(-1)?.[5]).toEqual({ remote: true });
  });
});

describe('stopCasting before any cast', () => {
  it('does nothing', () => {
    toastStore.set(null);
    expect(() => endCasting()).not.toThrow();
    expect(() => stopCasting()).not.toThrow();
    expect(toastStore.get()).toBeNull();
  });
});
