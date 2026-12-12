import { describe, expect, it } from 'vitest';

import {
  LOST_AFTER_MISSES,
  RemoteControl,
  TICKS_PER_SECOND,
  applyCommand,
  commandRequest,
  confirms,
  handBackPlan,
  parseRemoteSessions,
  positionAt,
  sendWindow,
  sessionsRequest,
  steady,
} from '../src/remote-sessions';
import type { RemoteRequest, RemoteSession } from '../src/remote-sessions';

const tv = {
  Id: 's-tv',
  DeviceId: 'd-tv',
  DeviceName: 'Living room TV',
  Client: 'Jellyfin Android TV',
  SupportsRemoteControl: true,
  PlayableMediaTypes: ['Audio', 'Video'],
  SupportedCommands: ['SetVolume', 'Mute'],
  NowPlayingItem: {
    Id: 't2',
    Name: 'Second',
    Artists: ['A', 'B'],
    Album: 'Alb',
    AlbumId: 'al1',
    AlbumPrimaryImageTag: 'tag',
    RunTimeTicks: 200 * TICKS_PER_SECOND,
  },
  PlayState: { PositionTicks: 30 * TICKS_PER_SECOND, IsPaused: false, VolumeLevel: 40 },
};

const phone = {
  Id: 's-phone',
  DeviceId: 'd-phone',
  DeviceName: 'Asha’s phone',
  Client: 'Jellyfin Mobile',
  SupportsRemoteControl: true,
  PlayableMediaTypes: [],
};

describe('parseRemoteSessions', () => {
  it('keeps controllable audio sessions, sorted by name, without this app', () => {
    const own = { ...phone, Id: 's-me', DeviceId: 'me', DeviceName: 'Chrome on Mac' };
    const noRemote = { ...phone, Id: 's-x', DeviceName: 'Kodi', SupportsRemoteControl: false };
    const videoOnly = { ...phone, Id: 's-v', DeviceName: 'Box', PlayableMediaTypes: ['Video'] };
    const broken = { DeviceName: 'no id' };
    const sessions = parseRemoteSessions([tv, own, noRemote, videoOnly, broken, phone, tv], {
      ownDeviceId: 'me',
    });
    expect(sessions.map((s) => s.deviceName)).toEqual(['Asha’s phone', 'Living room TV']);
  });

  it('reads the song, position, pause and volume', () => {
    const [s] = parseRemoteSessions([tv], { ownDeviceId: 'me' });
    expect(s).toMatchObject({
      id: 's-tv',
      client: 'Jellyfin Android TV',
      position: 30,
      paused: false,
      volume: 0.4,
      commands: ['SetVolume', 'Mute'],
      nowPlaying: { id: 't2', title: 'Second', artist: 'A, B', duration: 200, imageId: 'al1' },
    });
  });

  it('an idle app reads as paused with nothing playing; a song with its own art uses it', () => {
    const [idle] = parseRemoteSessions([phone], { ownDeviceId: 'me' });
    expect(idle).toMatchObject({ nowPlaying: null, paused: true, volume: null, position: 0 });
    const own = {
      ...tv,
      NowPlayingItem: { Id: 't9', ImageTags: { Primary: 'x' }, AlbumArtist: 'Z' },
    };
    const [s] = parseRemoteSessions([own], { ownDeviceId: 'me' });
    expect(s?.nowPlaying).toMatchObject({ imageId: 't9', artist: 'Z', duration: 0, title: '' });
  });

  it('falls back to the client name and ignores a non-list answer', () => {
    const [s] = parseRemoteSessions([{ ...phone, DeviceName: null }], { ownDeviceId: 'me' });
    expect(s?.deviceName).toBe('Jellyfin Mobile');
    expect(parseRemoteSessions({ Items: [] }, { ownDeviceId: 'me' })).toEqual([]);
  });

  it('asks for the sessions this user may control', () => {
    expect(sessionsRequest('u1')).toEqual({
      method: 'GET',
      path: '/Sessions',
      params: { controllableByUserId: 'u1', activeWithinSeconds: '960' },
    });
  });
});

describe('commands', () => {
  it('maps each control to its Sessions call', () => {
    expect(
      commandRequest('s 1', {
        type: 'playNow',
        itemIds: ['a', 'b'],
        startIndex: 1,
        position: 12.5,
      }),
    ).toEqual({
      method: 'POST',
      path: '/Sessions/s%201/Playing',
      params: {
        PlayCommand: 'PlayNow',
        ItemIds: 'a,b',
        StartIndex: '1',
        StartPositionTicks: String(125_000_000),
      },
    });
    const paths = (['pause', 'unpause', 'next', 'previous', 'stop'] as const).map(
      (type) => commandRequest('s', { type }).path,
    );
    expect(paths).toEqual([
      '/Sessions/s/Playing/Pause',
      '/Sessions/s/Playing/Unpause',
      '/Sessions/s/Playing/NextTrack',
      '/Sessions/s/Playing/PreviousTrack',
      '/Sessions/s/Playing/Stop',
    ]);
    expect(commandRequest('s', { type: 'seek', position: -3 }).params).toEqual({
      SeekPositionTicks: '0',
    });
    expect(commandRequest('s', { type: 'volume', volume: 1.4 })).toEqual({
      method: 'POST',
      path: '/Sessions/s/Command',
      body: { Name: 'SetVolume', Arguments: { Volume: '100' } },
    });
  });

  it('sends a long queue as a window around the current song', () => {
    const ids = Array.from({ length: 300 }, (_, i) => `t${i}`);
    expect(sendWindow(ids.slice(0, 5), 2)).toEqual({
      ids: ['t0', 't1', 't2', 't3', 't4'],
      startIndex: 2,
      offset: 0,
    });
    const mid = sendWindow(ids, 150);
    expect(mid.ids).toHaveLength(100);
    expect(mid.ids[mid.startIndex]).toBe('t150');
    expect(mid.startIndex).toBe(10);
    const end = sendWindow(ids, 299);
    expect(end.ids[end.startIndex]).toBe('t299');
    expect(end.ids.at(-1)).toBe('t299');
    expect(sendWindow(ids, 3).startIndex).toBe(3);
  });

  it('applies a control to the shown state', () => {
    const [s] = parseRemoteSessions([tv], { ownDeviceId: 'me' }) as [RemoteSession];
    expect(applyCommand(s, { type: 'pause' }).paused).toBe(true);
    expect(applyCommand({ ...s, paused: true }, { type: 'unpause' }).paused).toBe(false);
    expect(applyCommand(s, { type: 'seek', position: 90 }).position).toBe(90);
    expect(applyCommand(s, { type: 'volume', volume: 0.75 }).volume).toBe(0.75);
    expect(applyCommand(s, { type: 'next' })).toBe(s);
  });
});

describe('state sync', () => {
  const [s] = parseRemoteSessions([tv], { ownDeviceId: 'me' }) as [RemoteSession];

  it('moves the position with the clock while playing, never past the end', () => {
    expect(positionAt(s, 1000, 6000)).toBe(35);
    expect(positionAt({ ...s, paused: true }, 1000, 6000)).toBe(30);
    expect(positionAt(s, 0, 1_000_000)).toBe(200);
    expect(positionAt({ ...s, nowPlaying: null }, 0, 9000)).toBe(30);
  });
});

describe('steady', () => {
  const [s] = parseRemoteSessions([tv], { ownDeviceId: 'me' }) as [RemoteSession];

  it('keeps counting through a report a little behind, takes one far behind or another song', () => {
    expect(steady(s, 0, s, 5000).position).toBe(35);
    expect(steady(s, 0, { ...s, position: 33 }, 5000).position).toBe(35);
    expect(steady(s, 0, { ...s, position: 10 }, 5000).position).toBe(10);
    expect(steady(s, 0, { ...s, position: 50 }, 5000).position).toBe(50);
    expect(steady(s, 0, { ...s, paused: true }, 5000).position).toBe(30);
    const other = { ...s, nowPlaying: { ...s.nowPlaying!, id: 'x' } };
    expect(steady(s, 0, other, 5000).position).toBe(30);
    expect(steady(null, 0, s, 5000)).toBe(s);
  });
});

describe('confirms', () => {
  const [s] = parseRemoteSessions([tv], { ownDeviceId: 'me' }) as [RemoteSession];

  it('checks the song, pause, volume and a moving position', () => {
    expect(confirms({ at: 0, itemId: 't2' }, s, 0)).toBe(true);
    expect(confirms({ at: 0, itemId: 'x' }, s, 0)).toBe(false);
    expect(confirms({ at: 0, paused: true }, s, 0)).toBe(false);
    expect(confirms({ at: 0, volume: 0.41 }, s, 0)).toBe(true);
    expect(confirms({ at: 0, volume: 0.5 }, s, 0)).toBe(false);
    expect(confirms({ at: 0, volume: 0.5 }, { ...s, volume: null }, 0)).toBe(false);
    expect(confirms({ at: 0, paused: false, position: 25 }, s, 3000)).toBe(true);
    expect(confirms({ at: 0, paused: false, position: 100 }, s, 0)).toBe(false);
    expect(confirms({ at: 0, paused: true, position: 20 }, s, 9000)).toBe(false);
  });
});

describe('hand-back', () => {
  const [s] = parseRemoteSessions([tv], { ownDeviceId: 'me' }) as [RemoteSession];

  it('finds the song in the queue, nearest where it was sent from', () => {
    expect(handBackPlan(s, 31, ['t1', 't2', 't3', 't2'], 0)).toEqual({
      kind: 'queue',
      index: 1,
      position: 31,
    });
    expect(handBackPlan(s, 31, ['t1', 't2', 't3', 't2'], 3).kind === 'queue').toBe(true);
    expect(handBackPlan(s, 31, ['t1', 't2', 't3', 't2'], 3)).toMatchObject({ index: 3 });
  });

  it('a song the queue does not hold comes back on its own; nothing playing is nothing', () => {
    expect(handBackPlan(s, 5, ['x'], 0)).toEqual({ kind: 'item', itemId: 't2', position: 5 });
    expect(handBackPlan(null, 5, ['x'], 0)).toEqual({ kind: 'none' });
  });
});

/** A fake server: one session list it returns, every call recorded. */
function harness(list: unknown[] = [tv, phone]) {
  const calls: RemoteRequest[] = [];
  const server = { list, fail: false };
  let now = 1000;
  const timers: { run: () => void; ms: number }[] = [];
  const control = new RemoteControl({
    userId: 'u1',
    ownDeviceId: 'me',
    now: () => now,
    setTimer: (run, ms) => {
      const t = { run, ms };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      const i = timers.indexOf(t as (typeof timers)[number]);
      if (i !== -1) timers.splice(i, 1);
    },
    transport: (request) => {
      calls.push(request);
      if (server.fail) return Promise.reject(new Error('down'));
      return Promise.resolve(request.method === 'GET' ? server.list : undefined);
    },
  });
  return {
    control,
    calls,
    server,
    timers,
    tick: (ms: number) => (now += ms),
    async fire() {
      const t = timers.shift();
      t?.run();
      await new Promise((r) => setTimeout(r, 0));
      return t?.ms;
    },
  };
}

describe('RemoteControl', () => {
  it('a listing asked for before a control does not undo it', async () => {
    const h = harness();
    await h.control.refresh();
    const target = h.control.state.sessions.find((s) => s.id === 's-tv') as RemoteSession;
    const answers: ((value: unknown) => void)[] = [];
    const slow = new RemoteControl({
      ...depsOf(h),
      transport: (request) =>
        request.method === 'GET'
          ? new Promise((resolve) => answers.push(resolve))
          : Promise.resolve(undefined),
    });
    const stale = slow.refresh();
    await slow.start(target, ['n1'], 0, 7);
    const second = slow.refresh();
    expect(second).not.toBe(stale);
    answers[0]?.([tv]);
    await stale;
    expect(slow.state.session?.nowPlaying?.id).toBe('n1');
    expect(slow.state.sessions).toHaveLength(1);
    const playing = {
      ...tv,
      NowPlayingItem: { Id: 'n1', Name: 'N one' },
      PlayState: { PositionTicks: 7 * TICKS_PER_SECOND, IsPaused: false },
    };
    answers[1]?.([playing]);
    await second;
    expect(slow.state.session?.nowPlaying?.title).toBe('N one');
  });

  it('lists sessions and shares a listing already out', async () => {
    const h = harness();
    const [a, b] = await Promise.all([h.control.refresh(), h.control.refresh()]);
    expect(a).toBe(b);
    expect(h.calls).toHaveLength(1);
    expect(h.control.state).toMatchObject({ listed: true, mode: 'idle' });
    expect(h.control.state.sessions).toHaveLength(2);
  });

  it('sends the queue, follows the session and polls fast while controlling', async () => {
    const h = harness();
    h.control.watch();
    expect(await h.fire()).toBe(0);
    expect(h.timers.at(-1)?.ms).toBe(30_000);
    const target = h.control.state.sessions.find((s) => s.id === 's-tv') as RemoteSession;
    await h.control.start(target, ['t1', 't2', 't3'], 1, 42);
    expect(h.calls.at(-1)?.params).toMatchObject({ ItemIds: 't1,t2,t3', StartIndex: '1' });
    expect(h.control.state).toMatchObject({ mode: 'remote', target: { id: 's-tv' }, sentFrom: 1 });
    expect(h.control.state.session).toMatchObject({ position: 42, paused: false });
    expect(h.timers.at(-1)?.ms).toBe(2000);
    h.tick(2000);
    expect(h.control.position()).toBe(44);
    // The TV never shows the 42 s start: once the grace is over, its report wins.
    h.tick(6000);
    await h.fire();
    // The poll's answer replaces the guess.
    expect(h.control.position()).toBe(30);
    expect(h.timers.at(-1)?.ms).toBe(2000);
    h.control.dispose();
    expect(h.timers).toHaveLength(0);
  });

  it('a song the target was not already playing shows with its id until the poll', async () => {
    const h = harness();
    await h.control.refresh();
    await h.control.start(h.control.state.sessions[0] as RemoteSession, ['n1'], 0, 0);
    expect(h.control.state.session?.nowPlaying).toMatchObject({ id: 'n1', title: '' });
    const shown = { id: 'n2', title: 'Known', artist: 'X', album: '', duration: 9, imageId: null };
    await h.control.start(h.control.state.sessions[0] as RemoteSession, ['n2'], 0, 0, shown);
    expect(h.control.state.session?.nowPlaying).toEqual(shown);
    await expect(
      h.control.start(h.control.state.sessions[0] as RemoteSession, [], 0, 0),
    ).rejects.toThrow();
  });

  it('applies controls at once and keeps the time played', async () => {
    const h = harness();
    h.control.watch();
    await h.fire();
    const target = h.control.state.sessions.find((s) => s.id === 's-tv') as RemoteSession;
    await h.control.start(target, ['t2'], 0, 10);
    h.tick(5000);
    await h.control.send({ type: 'pause' });
    expect(h.control.state.session).toMatchObject({ paused: true, position: 15 });
    expect(h.calls.at(-1)?.path).toBe('/Sessions/s-tv/Playing/Pause');
    await h.control.send({ type: 'next' });
    expect(h.timers.at(-1)?.ms).toBe(500);
    await expect(
      new RemoteControl({ ...depsOf(h), userId: 'u' }).send({ type: 'next' }),
    ).rejects.toThrow();
  });

  it('holds the effect of a control until a report shows it, or for a few seconds', async () => {
    const h = harness();
    await h.control.refresh();
    const target = h.control.state.sessions.find((s) => s.id === 's-tv') as RemoteSession;
    await h.control.start(target, ['t2'], 0, 30);
    await h.control.refresh(); // t2 playing at 30: confirmed
    await h.control.send({ type: 'pause' });
    h.tick(2000);
    await h.control.refresh(); // still reports playing
    expect(h.control.state.session?.paused).toBe(true);
    h.server.list = [{ ...tv, PlayState: { ...tv.PlayState, IsPaused: true } }];
    await h.control.refresh();
    expect(h.control.state.session?.paused).toBe(true);
    await h.control.send({ type: 'seek', position: 150 });
    h.tick(2000);
    await h.control.refresh(); // reports 30
    expect(h.control.position()).toBe(150);
    h.tick(5000);
    await h.control.refresh(); // the grace is over: the report wins
    expect(h.control.position()).toBe(30);
    await h.control.send({ type: 'volume', volume: 0.9 });
    await h.control.refresh();
    expect(h.control.state.session?.volume).toBe(0.9);
    h.server.list = [{ ...tv, PlayState: { ...tv.PlayState, VolumeLevel: 90 } }];
    await h.control.refresh();
    expect(h.control.state.session?.volume).toBe(0.9);
    await h.control.send({ type: 'next' });
    h.server.list = [tv];
    await h.control.refresh();
    expect(h.control.state.session?.volume).toBe(0.4);
  });

  it('rejoin controls a session again without sending it anything', async () => {
    const h = harness();
    await h.control.refresh();
    const target = h.control.state.sessions.find((s) => s.id === 's-tv') as RemoteSession;
    const before = h.calls.length;
    h.control.rejoin(target);
    expect(h.calls).toHaveLength(before);
    expect(h.control.state).toMatchObject({ mode: 'remote', target: { id: 's-tv' } });
    expect(h.control.state.session?.nowPlaying?.id).toBe('t2');
  });

  it('a target missing from several polls is lost; it comes back when seen again', async () => {
    const h = harness();
    await h.control.refresh();
    const target = h.control.state.sessions.find((s) => s.id === 's-tv') as RemoteSession;
    await h.control.start(target, ['t2'], 0, 0);
    h.server.list = [phone];
    for (let i = 0; i < LOST_AFTER_MISSES - 1; i++) await h.control.refresh();
    expect(h.control.state.mode).toBe('remote');
    await h.control.refresh();
    expect(h.control.state.mode).toBe('lost');
    h.server.list = [tv];
    await h.control.refresh();
    expect(h.control.state.mode).toBe('remote');
  });

  it('release pauses the other app and says where to pick up', async () => {
    const h = harness();
    await h.control.refresh();
    const target = h.control.state.sessions.find((s) => s.id === 's-tv') as RemoteSession;
    await h.control.start(target, ['t1', 't2'], 0, 0);
    h.tick(7000);
    await h.control.refresh(); // now playing t2 at 30 s
    h.tick(3000);
    const plan = await h.control.release(['t1', 't2']);
    expect(plan).toEqual({ kind: 'queue', index: 1, position: 33 });
    expect(h.calls.at(-1)?.path).toBe('/Sessions/s-tv/Playing/Pause');
    expect(h.control.state).toMatchObject({ mode: 'idle', target: null, session: null });
  });

  it('release can leave the other app playing, and survives a failed pause', async () => {
    const h = harness();
    await h.control.refresh();
    const target = h.control.state.sessions.find((s) => s.id === 's-tv') as RemoteSession;
    await h.control.start(target, ['t2'], 0, 0);
    const before = h.calls.length;
    await h.control.release(['t2'], { pauseRemote: false });
    expect(h.calls).toHaveLength(before);
    await h.control.start(target, ['t2'], 0, 0);
    h.server.fail = true;
    await expect(h.control.release(['t2'])).resolves.toMatchObject({ kind: 'queue' });
  });

  it('skips the slow poll while hidden but keeps polling while controlling', async () => {
    let shown = false;
    const h = harness();
    const control = new RemoteControl({ ...depsOf(h), visible: () => shown });
    control.watch();
    const before = h.calls.length;
    await fireOn(h);
    expect(h.calls).toHaveLength(before);
    shown = true;
    await fireOn(h);
    expect(h.calls).toHaveLength(before + 1);
    control.dispose();
  });

  it('a failed poll keeps polling', async () => {
    const h = harness();
    h.server.fail = true;
    h.control.watch();
    await h.fire();
    expect(h.timers.at(-1)?.ms).toBe(30_000);
    await expect(h.control.refresh()).rejects.toThrow('down');
    h.control.watch(); // a second watch is a no-op
    expect(h.timers).toHaveLength(1);
  });
});

/** The deps a harness's control was built with, for a second control on the same fake. */
function depsOf(h: ReturnType<typeof harness>) {
  return {
    userId: 'u1',
    ownDeviceId: 'me',
    now: () => 0,
    setTimer: (run: () => void, ms: number) => {
      const t = { run, ms };
      h.timers.push(t);
      return t;
    },
    clearTimer: (t: unknown) => {
      const i = h.timers.indexOf(t as (typeof h.timers)[number]);
      if (i !== -1) h.timers.splice(i, 1);
    },
    transport: (request: RemoteRequest) => {
      h.calls.push(request);
      return Promise.resolve(request.method === 'GET' ? h.server.list : undefined);
    },
  };
}

async function fireOn(h: ReturnType<typeof harness>) {
  const t = h.timers.shift();
  t?.run();
  await new Promise((r) => setTimeout(r, 0));
}
