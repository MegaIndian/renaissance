import { attachRemoteControls, remoteHandlers } from './remote';
import type { RemoteTarget } from './remote';
import { PlaybackService } from './service';

// The in-memory RNTP from jest.setup.js.
const rntp = jest.requireMock('react-native-track-player') as {
  Event: Record<string, string>;
  emit: (event: string, payload?: unknown) => void;
  listenerCount: (event: string) => number;
  resetMock: () => void;
};

jest.mock('./player', () => ({ getPlayer: jest.fn() }));
const { getPlayer } = jest.requireMock('./player') as { getPlayer: jest.Mock };

/** A Player stand-in: the calls recorded, and a status the test sets. */
function target(status = 'playing') {
  const calls: unknown[][] = [];
  const t: RemoteTarget & { calls: unknown[][]; status: string } = {
    calls,
    status,
    get snapshot() {
      return { status: t.status };
    },
    play: jest.fn(() => {
      calls.push(['play']);
      t.status = 'playing';
      return Promise.resolve();
    }),
    pause: jest.fn(() => {
      calls.push(['pause']);
      if (t.status === 'playing' || t.status === 'loading') t.status = 'paused';
    }),
    next: jest.fn(() => calls.push(['next'])),
    previous: jest.fn(() => calls.push(['previous'])),
    seek: jest.fn((s: number) => calls.push(['seek', s])),
  };
  return t;
}

/** One handler of the mapping, called directly. */
function handler(handlers: ReturnType<typeof remoteHandlers>, event: string) {
  return handlers[event as keyof typeof handlers] as unknown as (payload?: unknown) => void;
}

describe('remote controls', () => {
  beforeEach(() => rntp.resetMock());

  it('lock screen, notification and headphone buttons drive the player like its own buttons', () => {
    const t = target('paused');
    const off = attachRemoteControls(t);
    rntp.emit(rntp.Event.RemotePlay!);
    rntp.emit(rntp.Event.RemotePause!);
    // A double press on a headset is Next, a triple press is Previous: the OS sends these two.
    rntp.emit(rntp.Event.RemoteNext!);
    rntp.emit(rntp.Event.RemotePrevious!);
    rntp.emit(rntp.Event.RemoteSeek!, { position: 42.5 });
    rntp.emit(rntp.Event.RemoteSeek!, { position: Number.NaN });
    rntp.emit(rntp.Event.RemoteStop!);
    expect(t.calls).toEqual([
      ['play'],
      ['pause'],
      ['next'],
      ['previous'],
      ['seek', 42.5],
      ['pause'],
    ]);
    off();
    rntp.emit(rntp.Event.RemoteNext!);
    expect(t.calls).toHaveLength(6);
  });

  it('a call pauses the song and the end of the call resumes it', () => {
    const t = target('playing');
    const duck = handler(remoteHandlers(t), rntp.Event.RemoteDuck!);
    duck({ paused: true, permanent: false });
    expect(t.status).toBe('paused');
    duck({ paused: false, permanent: false });
    expect(t.calls).toEqual([['pause'], ['play']]);
    expect(t.status).toBe('playing');
  });

  it('a song paused by hand stays paused after an interruption', () => {
    const t = target('paused');
    const duck = handler(remoteHandlers(t), rntp.Event.RemoteDuck!);
    duck({ paused: true, permanent: false });
    duck({ paused: false, permanent: false });
    expect(t.calls).toEqual([['pause']]);
  });

  it('an interruption that ends without the right to resume (another app took the audio) stays paused', () => {
    const t = target('playing');
    const duck = handler(remoteHandlers(t), rntp.Event.RemoteDuck!);
    duck({ paused: true, permanent: false });
    duck({ paused: true, permanent: true });
    duck({ paused: false, permanent: false });
    expect(t.calls).toEqual([['pause'], ['pause']]);
    expect(t.status).toBe('paused');
  });

  it('pressing play or pause on the lock screen during an interruption is the last word', () => {
    const t = target('playing');
    const handlers = remoteHandlers(t);
    const duck = handler(handlers, rntp.Event.RemoteDuck!);
    const pause = handler(handlers, rntp.Event.RemotePause!);
    duck({ paused: true, permanent: false });
    pause();
    duck({ paused: false, permanent: false });
    expect(t.calls).toEqual([['pause'], ['pause']]);
  });

  it('the playback service attaches the app player once, however often RNTP starts it', async () => {
    const t = target('paused');
    getPlayer.mockReturnValue(t);
    await PlaybackService();
    await PlaybackService();
    expect(rntp.listenerCount(rntp.Event.RemoteNext!)).toBe(1);
    rntp.emit(rntp.Event.RemoteNext!);
    expect(t.calls).toEqual([['next']]);
  });
});
