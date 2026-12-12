import type { Track } from '@renaissance/core';

import type {
  CarEvents,
  CarState,
  NativeCarList,
  RenaissanceCarPlayModule,
} from '../../modules/renaissance-carplay';
import { setLibrary, signIn, signOutForTests, track } from '@/test/fixtures';

import { startCarPlay, stopCarPlayForTests } from './carplay';
import { getPlayer, resetPlayerForTests } from './player';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the config plugin is CommonJS
const { patchSceneDelegate } = require('../../modules/renaissance-carplay/app.plugin.js') as {
  patchSceneDelegate: (source: string) => string;
};

type Listener = (payload?: unknown) => void;

/** The native module in memory: what JavaScript sent the car, and `fire` for the car's events. */
function fakeCar(state: Partial<CarState> = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const sent = {
    tabs: [] as NativeCarList[][],
    pushed: [] as NativeCarList[],
    updated: [] as NativeCarList[],
    nowPlaying: 0,
    finished: [] as string[],
    upNextTitle: '',
    /** Every list sent, oldest first. */
    log: [] as NativeCarList[],
  };
  const native: RenaissanceCarPlayModule = {
    state: () =>
      Promise.resolve({
        connected: false,
        maxItems: 12,
        maxSections: 1,
        maxTabs: 4,
        depth: 0,
        ...state,
      }),
    setTabs: (tabs) => {
      sent.tabs.push(tabs);
      sent.log.push(...tabs);
      return Promise.resolve();
    },
    pushList: (list) => {
      sent.pushed.push(list);
      sent.log.push(list);
      return Promise.resolve();
    },
    updateList: (list) => {
      sent.updated.push(list);
      sent.log.push(list);
      return Promise.resolve();
    },
    popToRoot: () => Promise.resolve(),
    showNowPlaying: () => {
      sent.nowPlaying += 1;
      return Promise.resolve();
    },
    configureNowPlaying: (title) => {
      sent.upNextTitle = title;
      return Promise.resolve();
    },
    finishSelect: (listId, rowId) => {
      sent.finished.push(`${listId} ${rowId}`);
      return Promise.resolve();
    },
    addListener: <E extends keyof CarEvents>(event: E, listener: CarEvents[E]) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)?.add(listener as Listener);
      return { remove: () => listeners.get(event)?.delete(listener as Listener) };
    },
  };
  const fire = (event: keyof CarEvents, payload?: unknown) =>
    listeners.get(event)?.forEach((l) => l(payload));
  const connect = () =>
    fire('onConnect', {
      connected: true,
      maxItems: 12,
      maxSections: 1,
      maxTabs: 4,
      depth: 1,
      ...state,
    });
  /** A tap, then the promise chain it starts. */
  const select = async (listId: string, rowId: string) => {
    fire('onSelect', { listId, rowId });
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const latest = (id: string) => [...sent.log].reverse().find((l) => l.id === id);
  return { native, sent, fire, connect, select, latest };
}

const songs = (n: number): Track[] =>
  Array.from({ length: n }, (_, i) =>
    track(`t${i}`, {
      title: `Song ${i}`,
      trackNumber: i + 1,
      imageId: i === 0 ? 'img0' : undefined,
    }),
  );

describe('CarPlay', () => {
  afterEach(() => {
    stopCarPlayForTests();
    resetPlayerForTests();
    signOutForTests();
  });

  it('shows Library, Recently played and Mixes once a car connects, and asks to sign in when signed out', () => {
    const car = fakeCar();
    startCarPlay(car.native);
    expect(car.sent.tabs).toHaveLength(0);
    car.connect();
    const tabs = car.sent.tabs[0] ?? [];
    expect(tabs.map((t) => [t.id, t.title, t.symbol])).toEqual([
      ['tab:library', 'Library', 'music.note.house'],
      ['tab:recent', 'Recently played', 'clock'],
      ['tab:mixes', 'Mixes', 'dot.radiowaves.left.and.right'],
    ]);
    expect(tabs[0]?.rows).toEqual([]);
    expect(tabs[0]?.emptyTitle).toBe('Sign in on your phone');
    expect(car.sent.upNextTitle).toBe('Up next');
  });

  it('a car already connected when the app starts gets its tabs', async () => {
    const car = fakeCar({ connected: true });
    startCarPlay(car.native);
    await Promise.resolve();
    await Promise.resolve();
    expect(car.sent.tabs).toHaveLength(1);
  });

  it('browses albums to an album and plays its songs through the phone’s player', async () => {
    const tracks = songs(3);
    signIn({
      library: () => ({
        recentlyPlayed: () => Promise.resolve([]),
        albumTracks: () => Promise.resolve(tracks),
      }),
    } as never);
    setLibrary(tracks);
    const car = fakeCar();
    startCarPlay(car.native);
    car.connect();
    expect(car.latest('tab:library')?.rows.map((r) => r.id)).toEqual([
      'artists',
      'albums',
      'playlists',
    ]);

    await car.select('tab:library', 'albums');
    expect(car.latest('albums')?.rows).toEqual([
      {
        id: 'album:al1',
        text: 'Royalty Free',
        detail: 'Kevin · 2010',
        symbol: 'square.stack',
        disclosure: true,
      },
    ]);
    expect(car.sent.finished).toContain('tab:library albums');

    await car.select('albums', 'album:al1');
    const album = car.latest('album:al1');
    expect(album?.title).toBe('Royalty Free');
    expect(album?.rows[0]).toMatchObject({ id: 'track:0:t0', text: 'Song 0', detail: 'Kevin' });
    expect(album?.rows[0]?.imageUrl).toContain('img0');

    await car.select('album:al1', 'track:1:t1');
    const snapshot = getPlayer().snapshot;
    expect(snapshot.queue.items.map((t) => t.id)).toEqual(['t0', 't1', 't2']);
    expect(snapshot.queue.index).toBe(1);
    expect(car.sent.nowPlaying).toBe(1);
    // The list marks the song now playing.
    expect(car.latest('album:al1')?.rows[1]?.playing).toBe(true);
  });

  it('pages a long list with More and Previous rows inside the car’s limit', async () => {
    const tracks = songs(25);
    signIn({
      library: () => ({
        recentlyPlayed: () => Promise.resolve([]),
        albumTracks: () => Promise.resolve(tracks),
      }),
    } as never);
    setLibrary(tracks);
    const car = fakeCar();
    startCarPlay(car.native);
    car.connect();
    await car.select('albums', 'album:al1');
    // "albums" was never pushed, so that tap is ignored; open it the way a driver would.
    await car.select('tab:library', 'albums');
    await car.select('albums', 'album:al1');
    const first = car.latest('album:al1');
    expect(first?.rows).toHaveLength(11);
    expect(first?.rows.at(-1)).toMatchObject({
      id: 'page:10',
      text: 'More',
      detail: '11 to 20 of 25',
    });

    await car.select('album:al1', 'page:10');
    const second = car.latest('album:al1');
    expect(second?.rows).toHaveLength(12);
    expect(second?.rows[0]).toMatchObject({
      id: 'page:0',
      text: 'Previous',
      detail: '1 to 10 of 25',
    });
    expect(second?.rows[1]?.id).toBe('track:10:t10');

    // A song on the second page plays the whole album from that song.
    await car.select('album:al1', 'track:12:t12');
    expect(getPlayer().snapshot.queue.items).toHaveLength(25);
    expect(getPlayer().snapshot.queue.index).toBe(12);
  });

  it('plays a mix from the server for an artist, and Shuffle all from the cache', async () => {
    const tracks = songs(3).map((t) => ({ ...t, lastPlayed: '2026-12-01T00:00:00.000Z' }));
    const mix = [track('m1'), track('m2')];
    const instantMix = jest.fn(() => Promise.resolve(mix));
    signIn({
      library: () => ({ recentlyPlayed: () => Promise.resolve([]), instantMix }),
    } as never);
    setLibrary(tracks);
    const car = fakeCar();
    startCarPlay(car.native);
    car.connect();
    expect(car.latest('tab:mixes')?.rows.map((r) => [r.id, r.text])).toEqual([
      ['shuffleAll', 'Shuffle all'],
      ['mix:ar1', 'Kevin mix'],
    ]);
    await car.select('tab:mixes', 'mix:ar1');
    expect(instantMix).toHaveBeenCalledWith('ar1', 50);
    expect(getPlayer().snapshot.queue.items.map((t) => t.id)).toEqual(['m1', 'm2']);

    await car.select('tab:mixes', 'shuffleAll');
    expect(getPlayer().snapshot.queue.items).toHaveLength(3);
    expect(car.sent.nowPlaying).toBe(2);
  });

  it('recently played comes from the server and refreshes when the song changes', async () => {
    const tracks = songs(2);
    const recentlyPlayed = jest.fn(() => Promise.resolve([tracks[1] as Track]));
    signIn({ library: () => ({ recentlyPlayed }) } as never);
    setLibrary(tracks);
    const car = fakeCar();
    startCarPlay(car.native);
    car.connect();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(car.latest('tab:recent')?.rows.map((r) => r.text)).toEqual(['Song 1']);
    getPlayer().playTracks(tracks, 0);
    expect(recentlyPlayed).toHaveBeenCalledTimes(2);
  });

  it('Up next lists the queue after the song playing, and a tap jumps there', async () => {
    const tracks = songs(4);
    signIn({ library: () => ({ recentlyPlayed: () => Promise.resolve([]) }) } as never);
    setLibrary(tracks);
    const car = fakeCar();
    startCarPlay(car.native);
    car.connect();
    getPlayer().playTracks(tracks, 1);
    car.fire('onUpNext');
    expect(car.latest('upNext')?.rows.map((r) => r.id)).toEqual(['track:0:t2', 'track:1:t3']);
    await car.select('upNext', 'track:1:t3');
    expect(getPlayer().snapshot.queue.index).toBe(3);
  });

  it('Up next follows a queue edit on the phone, and a stale row still plays its own song', async () => {
    const tracks = songs(4);
    signIn({ library: () => ({ recentlyPlayed: () => Promise.resolve([]) }) } as never);
    setLibrary(tracks);
    const car = fakeCar();
    startCarPlay(car.native);
    car.connect();
    getPlayer().playTracks(tracks, 0);
    car.fire('onUpNext');
    expect(car.latest('upNext')?.rows.map((r) => r.id)).toEqual([
      'track:0:t1',
      'track:1:t2',
      'track:2:t3',
    ]);
    // On the phone, t3 moves up to play next; the car redraws without a song change.
    getPlayer().move(3, 1);
    expect(car.latest('upNext')?.rows.map((r) => r.id)).toEqual([
      'track:0:t3',
      'track:1:t1',
      'track:2:t2',
    ]);
    // A tap on the row drawn before the edit plays t3, not whatever sits at its old place.
    await car.select('upNext', 'track:2:t3');
    expect(getPlayer().snapshot.queue.items[getPlayer().snapshot.queue.index]?.id).toBe('t3');
  });

  it('another account on the phone takes the car back to its tabs', async () => {
    const tracks = songs(2);
    signIn({
      library: () => ({
        recentlyPlayed: () => Promise.resolve([]),
        albumTracks: () => Promise.resolve(tracks),
      }),
    } as never);
    setLibrary(tracks);
    const car = fakeCar();
    const popToRoot = jest.spyOn(car.native, 'popToRoot');
    startCarPlay(car.native);
    car.connect();
    await car.select('tab:library', 'albums');
    await car.select('albums', 'album:al1');
    signOutForTests();
    expect(popToRoot).toHaveBeenCalledTimes(1);
    expect(car.latest('tab:library')?.emptyTitle).toBe('Sign in on your phone');
    await car.select('album:al1', 'track:0:t0');
    expect(getPlayer().snapshot.queue.items).toHaveLength(0);
  });

  it('drops a recently played answer that comes back after a newer request', async () => {
    const tracks = songs(3);
    const answers: ((value: Track[]) => void)[] = [];
    const recentlyPlayed = jest.fn(() => new Promise<Track[]>((resolve) => answers.push(resolve)));
    signIn({ library: () => ({ recentlyPlayed }) } as never);
    setLibrary(tracks);
    const car = fakeCar();
    startCarPlay(car.native);
    car.connect();
    getPlayer().playTracks(tracks, 0);
    expect(answers).toHaveLength(2);
    answers[1]?.([tracks[2] as Track]);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    answers[0]?.([tracks[0] as Track, tracks[1] as Track]);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(car.latest('tab:recent')?.rows.map((r) => r.text)).toEqual(['Song 2']);
  });

  it('a list the driver backed out of no longer answers taps', async () => {
    const tracks = songs(1);
    signIn({ library: () => ({ recentlyPlayed: () => Promise.resolve([]) }) } as never);
    setLibrary(tracks);
    const car = fakeCar();
    startCarPlay(car.native);
    car.connect();
    await car.select('tab:library', 'artists');
    car.fire('onPop', { listId: 'artists' });
    const before = car.sent.pushed.length;
    await car.select('artists', 'artist:ar1');
    expect(car.sent.pushed).toHaveLength(before);
    expect(car.sent.finished).toContain('artists artist:ar1');
  });
});

describe('CarPlay config plugin', () => {
  const template = `internal import Expo

@objc(SceneDelegate)
class SceneDelegate: ExpoAppSceneDelegate {
  // Extension point for config plugins.
}
`;

  it('adds the car scene and the cold-start hand-off once', () => {
    const once = patchSceneDelegate(template);
    expect(once).toContain('internal import RenaissanceCarPlay');
    expect(once).toContain(
      'class CarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate',
    );
    expect(once).toContain('CarPlayReactWindow.adopt(in: windowScene)');
    expect(patchSceneDelegate(once)).toBe(once);
  });

  it('refuses a scene delegate it does not know', () => {
    expect(() => patchSceneDelegate('class Other {}')).toThrow(/SceneDelegate.swift/);
  });
});
