import { defaultPlaybackSettings, Player } from '@renaissance/core';
import type { AudioEvent, AudioPort, ServerAdapter, Session, Track } from '@renaissance/core';

import { FakeCastSdk, FakeSession } from '@/test/fake-cast';

import {
  castStore,
  initCast,
  resetCastForTests,
  SEARCH_MS,
  startCasting,
  stopCasting,
} from './session';
import type { CastHost } from './session';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The phone's own output (RNTP in the app). */
class PhoneAudio implements AudioPort {
  log: string[] = [];
  private listeners = new Set<(e: AudioEvent) => void>();
  load(url: string, position = 0) {
    this.log.push(`load ${new URL(url).pathname}@${position}`);
  }
  play() {
    this.log.push('play');
    this.emit({ type: 'playing' });
    return Promise.resolve();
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
  preload() {}
  takeOver() {
    return false;
  }
  position() {
    return 0;
  }
  duration() {
    return 0;
  }
  on(listener: (e: AudioEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(e: AudioEvent) {
    for (const l of this.listeners) l(e);
  }
  tick(position: number) {
    this.emit({ type: 'time', position, duration: 200 });
  }
  destroy() {}
}

const track = (id: string, extra: Partial<Track> = {}): Track => ({
  id,
  title: `Song ${id}`,
  artistIds: [],
  artistName: 'Band',
  albumTitle: 'LP',
  duration: 200,
  isFavorite: false,
  playCount: 0,
  genres: [],
  codec: 'flac',
  container: 'flac',
  imageId: `img${id}`,
  ...extra,
});

const tracks = [track('1'), track('2'), track('3', { codec: 'alac', container: 'm4a' })];

function setup() {
  const phone = new PhoneAudio();
  const session = { userId: 'u', token: 'k' } as unknown as Session;
  const adapter = {
    streamUrl: (_s: unknown, t: Track, _q: unknown, ps?: string, direct?: boolean) =>
      `http://jf:8096/Audio/${t.id}/universal?ApiKey=k&Container=mp3,m4a%7Calac&ps=${ps ?? ''}&direct=${direct ? 1 : 0}`,
    reportPlayback: () => Promise.resolve(),
  } as unknown as ServerAdapter;
  const player = new Player({
    audio: phone,
    adapter,
    session: () => session,
    settings: () => ({ ...defaultPlaybackSettings, directPlayCodecs: ['mp3', 'flac', 'alac'] }),
    reporter: null,
  });
  const toasts: string[] = [];
  const host: CastHost = {
    player,
    artworkUrl: (t, w) => `http://jf:8096/Items/${t.imageId}/Images/Primary?maxWidth=${w}`,
    settings: () => ({ ...defaultPlaybackSettings, directPlayCodecs: ['mp3', 'flac', 'alac'] }),
    t: (key, options) => (options?.device ? `${key}:${String(options.device)}` : key),
    toast: (message) => toasts.push(message),
    debug: () => undefined,
  };
  const sdk = new FakeCastSdk();
  initCast(host, sdk);
  return { phone, player, host, sdk, toasts };
}

describe('casting from the phone (F51)', () => {
  afterEach(() => resetCastForTests());

  it('the button opens the picker after starting the search, and says when no TV was found', async () => {
    jest.useFakeTimers();
    try {
      const { sdk } = setup();
      await startCasting();
      sdk.stateChanged.fire('noDevicesAvailable');
      expect(sdk.discovery).toBe(1);
      expect(sdk.dialogs).toBe(1);
      // The SDK says "none" until it has looked: nothing is said yet.
      expect(castStore.get()).toMatchObject({ status: 'off', noDevices: true, searched: false });
      await jest.advanceTimersByTimeAsync(SEARCH_MS);
      expect(castStore.get()).toMatchObject({ noDevices: true, searched: true });
      sdk.stateChanged.fire('notConnected');
      expect(castStore.get().noDevices).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('pressed while a TV is being joined, the button gives up on it', () => {
    const { sdk } = setup();
    sdk.starting.fire();
    expect(castStore.get().status).toBe('connecting');
    stopCasting();
    expect(castStore.get().status).toBe('off');
    expect(sdk.ended).toEqual([true]);
  });

  it('moves a playing song to the TV from the same second, with its metadata and art', async () => {
    const { phone, player, sdk, toasts } = setup();
    player.playTracks(tracks, 0);
    phone.tick(42);
    phone.log = [];
    const tv = sdk.pick();
    expect(castStore.get().status).toBe('on');
    await flush();
    expect(player.onDevice).toBe(false);
    expect(phone.log).toEqual(['pause']);
    expect(tv.client.loads).toHaveLength(1);
    const load = tv.client.loads[0]!;
    expect(load.startTime).toBe(42);
    expect(load.autoplay).toBe(true);
    expect(load.mediaInfo?.contentUrl).toMatch(/^http:\/\/jf:8096\/Audio\/1\/universal\?ApiKey=k/);
    // The TV's containers, not the phone's (no ALAC).
    expect(load.mediaInfo?.contentUrl).toContain(
      'Container=mp3%2Caac%2Cm4a%7Caac%2Cflac%2Cogg%7Copus%2Cogg%7Cvorbis%2Cwebm%7Copus%2Cwav&',
    );
    expect(load.mediaInfo?.contentType).toBe('audio/flac');
    expect(load.mediaInfo?.metadata).toEqual({
      type: 'musicTrack',
      title: 'Song 1',
      artist: 'Band',
      albumTitle: 'LP',
      images: [{ url: 'http://jf:8096/Items/img1/Images/Primary?maxWidth=512' }],
    });
    expect(castStore.get()).toMatchObject({ status: 'on', device: 'Living Room TV' });
    expect(toasts).toEqual(['cast.playingOn:Living Room TV']);
    // The app's volume shows the TV's.
    expect(player.snapshot.volume).toBe(0.4);
  });

  it('the app’s controls drive the TV, and the queue continues there song after song', async () => {
    const { player, sdk } = setup();
    player.playTracks(tracks, 0);
    const tv = sdk.pick();
    await flush();
    tv.client.state('playing');
    player.pause();
    player.seek(100);
    await player.play();
    player.setVolume(0.8);
    expect(tv.client.log).toEqual(['pause', 'seek 100', 'play']);
    expect(tv.volumes).toEqual([0.8]);
    // The receiver finishes the song: the next one goes to the TV.
    tv.client.state('idle', 'finished');
    await flush();
    expect(player.snapshot.queue.index).toBe(1);
    expect(tv.client.loads).toHaveLength(2);
    expect(tv.client.loads[1]?.mediaInfo?.contentUrl).toContain('/Audio/2/');
    expect(tv.client.loads[1]?.startTime).toBe(0);
    // Next and Previous from the app load on the TV too; ALAC is not a cast codec.
    player.next();
    await flush();
    expect(tv.client.loads[2]?.mediaInfo?.contentUrl).toContain('/Audio/3/');
    expect(tv.client.loads[2]?.mediaInfo?.contentUrl).toContain('direct=0');
    expect(tv.client.loads[2]?.mediaInfo?.contentType).toBe('audio/mpeg');
    player.previous();
    await flush();
    expect(tv.client.loads[3]?.mediaInfo?.contentUrl).toContain('/Audio/2/');
  });

  it('stop hands back to the phone at the same second, still playing', async () => {
    const { phone, player, sdk, toasts } = setup();
    player.setVolume(0.9);
    player.playTracks(tracks, 0);
    const tv = sdk.pick();
    await flush();
    tv.client.state('playing');
    tv.client.progress.fire(73, 200);
    phone.log = [];
    stopCasting();
    expect(player.onDevice).toBe(true);
    expect(phone.log[0]).toBe('load /Audio/1/universal@73');
    expect(phone.log).toContain('play');
    expect(phone.log).toContain('volume 0.9');
    expect(player.snapshot.status).toBe('playing');
    expect(sdk.ended).toEqual([true]);
    expect(castStore.get()).toMatchObject({ status: 'off', device: null });
    expect(toasts.at(-1)).toBe('cast.backHere');
    // Its own end event says nothing more.
    expect(toasts.filter((t) => t === 'cast.ended')).toEqual([]);
    expect(tv.client.listening).toBe(0);
  });

  it('a session the TV ends leaves the song paused on the phone at that second', async () => {
    const { phone, player, sdk, toasts } = setup();
    player.playTracks(tracks, 0);
    const tv = sdk.pick();
    await flush();
    tv.client.state('playing');
    tv.client.progress.fire(120, 200);
    phone.log = [];
    sdk.dropFromTv();
    expect(player.onDevice).toBe(true);
    expect(player.snapshot.status).toBe('paused');
    expect(player.snapshot.position).toBe(120);
    expect(phone.log).not.toContain('play');
    expect(toasts.at(-1)).toBe('cast.ended');
    await player.play();
    expect(phone.log).toContain('load /Audio/1/universal@120');
  });

  it('after the app stopped casting, the TV ending a later session is still told', async () => {
    const { player, sdk, toasts } = setup();
    player.playTracks(tracks, 0);
    sdk.pick();
    await flush();
    stopCasting();
    sdk.pick();
    await flush();
    sdk.dropFromTv();
    expect(toasts.at(-1)).toBe('cast.ended');
  });

  it('a paused song goes to the TV only when Play is pressed', async () => {
    const { phone, player, sdk } = setup();
    player.playTracks(tracks, 0);
    phone.tick(10);
    player.pause();
    const tv = sdk.pick();
    await flush();
    expect(tv.client.loads).toEqual([]);
    await player.play();
    expect(tv.client.loads[0]?.startTime).toBe(10);
  });

  it('a TV that will not start says so and leaves casting off', () => {
    const { sdk, toasts } = setup();
    sdk.starting.fire();
    expect(castStore.get().status).toBe('connecting');
    sdk.failed.fire(null, 'timeout');
    expect(castStore.get().status).toBe('off');
    expect(toasts).toEqual(['cast.failed']);
  });

  it('joins a session the SDK resumes (the app reopened mid-cast) without playing twice', async () => {
    const { player, sdk } = setup();
    player.playTracks(tracks, 0);
    player.pause();
    const tv = new FakeSession();
    tv.name = null;
    sdk.resumed.fire(tv);
    sdk.started.fire(tv);
    await flush();
    expect(player.onDevice).toBe(false);
    expect(castStore.get()).toMatchObject({ status: 'on', device: 'cast.aTv' });
    expect(tv.client.loads).toEqual([]);
    expect(tv.client.listening).toBe(2);
  });

  it('joins a session already running when the first cast button shows', async () => {
    resetCastForTests();
    const { host } = setup();
    resetCastForTests();
    const sdk = new FakeCastSdk();
    sdk.current = new FakeSession();
    initCast(host, sdk);
    await flush();
    expect(host.player.onDevice).toBe(false);
  });
});
